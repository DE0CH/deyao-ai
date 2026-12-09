// Hybrid retrieval: BM25 (FTS5) + dense vectors, fused with reciprocal-rank fusion, then a
// cross-encoder rerank of the fused head.
//   keyword leg   precise on names, commands, error strings, ids — and on 中文 substrings
//   semantic leg  paraphrases and cross-language ("train ticket" finds 火车票)
//   rerank        reads query + passage together; fixes the ordering either leg gets wrong
// Vectors live in memory as ONE Int8Array (rows × dims) with a per-row scale: 1 byte per dimension, so ~50k chunks ×
// 1024 dims is 51 MB instead of 205 MB as Float32. The Float32 load (every row's blob in one array, then a copy each)
// reached 761 MB RSS on its first reload at 50k chunks — the limit was 768Mi — and blocked the event loop for tens of
// seconds, failing readiness (2026-10-15). Now the load pages through the rows, yielding between pages (234 MB peak in
// the same test). The int8 scan only picks candidates: the best LEG × OVERSAMPLE are rescored with their exact float
// vectors read from SQLite, so the semantic leg's ranking and scores are exact. A full scan costs about what the
// Float32 one did, so there is still no ANN index to maintain.
const { cjkSpace } = require("./db");
const { embedQuery, rerank, blobToVec, EMBED_MODEL, EMBED_DIMS } = require("./embed");

const LEG = 120;         // candidates per leg
const OVERSAMPLE = 4;    // int8 candidates per exact slot
const RERANK_HEAD = 40;  // fused candidates handed to the reranker
const RRF_K = 60;
const TOOL_PRIOR = 0.97;
const NEAR_DUP = 0.93;   // cosine above which two hits say the same thing (a file written, then read back; a record and the heredoc that wrote it)
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
// not worth marking in a snippet (they still count for ranking, where BM25 discounts them anyway)
const STOP = new Set("a an and are as at be but by did do does for from had has have how i in is it its my of on or our so that the their them then there this to was we were what when where which who why will with you your".split(" "));
const HAS_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// "quoted phrases" must match; loose words rank. Every term becomes an FTS5 phrase of its
// alphanumeric sub-tokens (LOBSTER_TOKEN -> "lobster token", 车票 -> "车 票"), which also keeps
// user input out of FTS5's query syntax.
function parseQuery(q) {
  const phrases = [], words = [];
  const rest = String(q || "").replace(/"([^"]+)"/g, (_, p) => { phrases.push(p); return " "; });
  for (const w of rest.split(/\s+/)) if (w) words.push(w);
  const toFts = (t) => { const toks = cjkSpace(t).toLowerCase().match(/[\p{L}\p{N}]+/gu); return toks ? `"${toks.join(" ")}"` : null; };
  // 中文 is typed without spaces, so one "word" may be a whole sentence (火车票余票查询接口): as a
  // single phrase it would only match verbatim. Loose CJK runs longer than 2 characters are
  // searched as their overlapping bigrams (火车 车票 票余 …) — the classic CJK retrieval unit;
  // BM25 then ranks passages by how many of them they contain. A quoted run stays exact.
  const loose = [];
  for (const w of words) {
    let last = 0;
    for (const m of w.matchAll(CJK_RUN)) {
      if (m.index > last) loose.push(w.slice(last, m.index));
      const run = m[0];
      if (run.length <= 2) loose.push(run); else for (let i = 0; i + 2 <= run.length; i++) loose.push(run.slice(i, i + 2));
      last = m.index + run.length;
    }
    if (last < w.length) loose.push(w.slice(last));
  }
  const highlight = [...phrases, ...words.filter((w) => !STOP.has(w.toLowerCase())), ...loose.filter((w) => !STOP.has(w.toLowerCase()))].filter((t) => t.length > 1 || HAS_CJK.test(t));
  return { phrases: phrases.map(toFts).filter(Boolean), words: [...new Set(loose.map(toFts).filter(Boolean))], highlight: [...new Set(highlight)] };
}

const SLAB_ROWS = 16384; // 16 MiB Int8Array + 64 KiB scale + 64 KiB Int32 ids per slab
const COMPACT_DEAD_RATIO = 0.15;
const COMPACT_DEAD_MIN = 4096;

function makeSlab(cap, d) {
  return { q8: new Int8Array(cap * d), scale: new Float32Array(cap), ids: new Int32Array(cap), len: 0, cap };
}

// Fixed-capacity min-heap for top-K (score, id) selection with zero full-index sort allocations.
class TopK {
  constructor(k) { this.k = k; this.scores = new Float64Array(k); this.ids = new Int32Array(k); this.size = 0; }
  push(id, score) {
    const s = this.scores, ids = this.ids;
    if (this.size < this.k) {
      let i = this.size++;
      while (i > 0) {
        const p = (i - 1) >>> 1;
        if (s[p] <= score) break;
        s[i] = s[p]; ids[i] = ids[p]; i = p;
      }
      s[i] = score; ids[i] = id;
      return;
    }
    if (score <= s[0]) return;
    let i = 0;
    const half = this.k >>> 1;
    while (i < half) {
      let c = (i << 1) + 1;
      const r = c + 1;
      if (r < this.k && s[r] < s[c]) c = r;
      if (score <= s[c]) break;
      s[i] = s[c]; ids[i] = ids[c]; i = c;
    }
    s[i] = score; ids[i] = id;
  }
  sortedIds() {
    const out = [];
    for (let i = 0; i < this.size; i++) out.push({ id: this.ids[i], score: this.scores[i] });
    out.sort((a, b) => b.score - a.score);
    return out.map((x) => x.id);
  }
}

class Searcher {
  constructor(db, log = console.log) {
    this.qcache = new Map(); // query text -> vector (the same query is re-run on every filter change)
    this.db = db; this.log = log;
    this.slabs = []; this.liveCount = 0; this.totalSlots = 0; this.maxId = -1;
    this.q = {
      byIds: (n) => db.prepare(`SELECT c.id, c.sid, c.dir, c.title, c.source, c.kind, c.date, c.ts, c.file, c.line_from lineFrom, c.line_to lineTo, c.text FROM chunks c WHERE c.id IN (${Array(n).fill("?").join(",")})`),
      session: db.prepare("SELECT sid, title, dir, source, machine_id machineId, date, first_ts firstTs, last_ts lastTs, model FROM sessions WHERE sid = ?"),
      chunk: db.prepare("SELECT id, sid, file, dir, title, kind, ts, line_from lineFrom, line_to lineTo, text FROM chunks WHERE id = ?"),
      vecsByIds: (n) => db.prepare(`SELECT c.id, e.vec FROM chunks c JOIN emb e ON e.hash = c.hash AND e.model = ? WHERE c.id IN (${Array(n).fill("?").join(",")})`),
    };
    this.loading = null; this.reloadAgain = false; // load() is async: the caller awaits the first one
  }

  get vectorCount() { return this.liveCount; }
  get vectorBytes() { let b = 0; for (const sl of this.slabs) b += sl.len * EMBED_DIMS; return b; }

  // Incrementally syncs the slabbed int8 vector store with SQLite (tombstones deleted ids in a zero-alloc
  // merge-join, appends new rows with id > maxId into 16 MiB slabs, and compacts in-place only when tombstones
  // exceed 15%), avoiding the 2x full-matrix double-buffering spike on every 5-minute crawl.
  load() {
    if (this.loading) { this.reloadAgain = true; return this.loading; }
    this.loading = this._load().finally(() => { this.loading = null; if (this.reloadAgain) { this.reloadAgain = false; this.load(); } });
    return this.loading;
  }

  _append(id, v, d) {
    let sl = this.slabs[this.slabs.length - 1];
    if (!sl || sl.len >= sl.cap) {
      sl = makeSlab(SLAB_ROWS, d);
      this.slabs.push(sl);
    }
    const idx = sl.len++;
    sl.scale[idx] = v.length === d ? quantize(v, sl.q8, idx * d) : 0;
    sl.ids[idx] = id;
    this.liveCount++;
    this.totalSlots++;
    if (id > this.maxId) this.maxId = id;
  }

  _compact(d) {
    let ws = 0, wi = 0;
    for (let rs = 0; rs < this.slabs.length; rs++) {
      const src = this.slabs[rs];
      for (let ri = 0; ri < src.len; ri++) {
        const id = src.ids[ri];
        if (id < 0) continue;
        if (ws !== rs || wi !== ri) {
          const dst = this.slabs[ws];
          dst.ids[wi] = id;
          dst.scale[wi] = src.scale[ri];
          dst.q8.set(src.q8.subarray(ri * d, (ri + 1) * d), wi * d);
        }
        wi++;
        if (wi >= this.slabs[ws].cap) { this.slabs[ws].len = wi; ws++; wi = 0; }
      }
    }
    if (wi > 0) { this.slabs[ws].len = wi; this.slabs.length = ws + 1; }
    else { this.slabs.length = ws; }
    this.totalSlots = this.liveCount;
  }

  async _load() {
    const t0 = Date.now(), d = EMBED_DIMS, PAGE = 2000;
    const scratch = new Float32Array(d);
    let tombstoned = 0, added = 0;

    // 1. If we already have slabs, tombstone any deleted chunks with id <= maxId via a zero-alloc merge-join.
    //    If a previously-unembedded row with id <= maxId now has an embedding (e.g. after a billing top-up),
    //    drop the slabs first (zero 2x double-buffering) and reload cleanly in Step 2.
    if (this.totalSlots > 0) {
      const iter = this.db.prepare("SELECT c.id FROM chunks c JOIN emb e ON e.hash = c.hash AND e.model = ? WHERE c.id <= ? ORDER BY c.id").iterate(EMBED_MODEL, this.maxId);
      let next = iter.next();
      let dbId = next.done ? Infinity : next.value.id;
      let ops = 0, lateEmbedded = false;
      outer: for (let si = 0; si < this.slabs.length; si++) {
        const sl = this.slabs[si];
        for (let k = 0; k < sl.len; k++) {
          const id = sl.ids[k];
          if (id < 0) continue;
          if (dbId < id) { lateEmbedded = true; break outer; }
          if (dbId === id) { next = iter.next(); dbId = next.done ? Infinity : next.value.id; }
          else { sl.ids[k] = -1; sl.scale[k] = 0; this.liveCount--; tombstoned++; }
          if (++ops >= 16384) { ops = 0; await new Promise((res) => setImmediate(res)); }
        }
      }
      if (!lateEmbedded && !next.done) lateEmbedded = true;
      if (!next.done && iter.return) iter.return();
      if (lateEmbedded) {
        this.slabs = []; this.liveCount = 0; this.totalSlots = 0; this.maxId = -1; tombstoned = 0;
      } else {
        const dead = this.totalSlots - this.liveCount;
        if (dead >= COMPACT_DEAD_MIN && dead / Math.max(1, this.totalSlots) >= COMPACT_DEAD_RATIO) {
          this._compact(d);
        }
      }
    }

    // 2. Append any newly embedded rows with id > maxId (page by page, zero per-row ArrayBuffer.slice).
    const page = this.db.prepare("SELECT c.id, e.vec FROM chunks c JOIN emb e ON e.hash = c.hash AND e.model = ? WHERE c.id > ? ORDER BY c.id LIMIT ?");
    let last = this.maxId;
    for (;;) {
      const rows = page.all(EMBED_MODEL, last, PAGE);
      if (!rows.length) break;
      for (const r of rows) {
        const v = blobToVec(r.vec, scratch);
        this._append(r.id, v, d);
        last = r.id;
        added++;
      }
      await new Promise((res) => setImmediate(res));
    }
    this.log(`vectors synced: ${this.liveCount} live (+${added}, -${tombstoned}, ${this.slabs.length} slabs) in ${Date.now() - t0} ms (${Math.round(this.vectorBytes / 1048576)} MB int8)`);
  }

  // id -> exact Float32Array, read from SQLite (into `into`, skipping what it already has)
  exactVecs(ids, into = new Map()) {
    const need = [...new Set(ids)].filter((id) => !into.has(id));
    for (let k = 0; k < need.length; k += 500) {
      const part = need.slice(k, k + 500);
      for (const r of this.q.vecsByIds(part.length).all(EMBED_MODEL, ...part)) into.set(r.id, blobToVec(r.vec));
    }
    return into;
  }

  // SQL filter shared by both legs -> { where, params }
  //   states    the session's CURRENT state (live / paused / archive — the group's freshest copy, what
  //             a hit reports as `state`), so a running session is found by all of its conversation,
  //             including the part first indexed from its pause snapshot or the archive it was restored from
  //   archived  only text read from an archive dir (a destroyed session's copy, whatever it is doing now)
  filter({ kinds, after, before, session, states, archived }) {
    const w = [], p = [];
    if (kinds && kinds.length) { w.push(`c.kind IN (${kinds.map(() => "?").join(",")})`); p.push(...kinds); }
    if (after) { w.push("c.date >= ?"); p.push(after); }
    if (before) { w.push("c.date <= ?"); p.push(before); }
    if (states && states.length) { w.push(`COALESCE((SELECT s.source FROM sessions s WHERE s.sid = c.sid), c.source) IN (${states.map(() => "?").join(",")})`); p.push(...states); }
    if (archived) w.push("c.dir IS NOT NULL");
    if (session) { w.push("(c.sid = ? OR c.dir LIKE ? OR c.title LIKE ?)"); p.push(session, `%${session}%`, `%${session}%`); }
    return { where: w.length ? " AND " + w.join(" AND ") : "", params: p };
  }

  keywordLeg(pq, f) {
    const run = (match) => {
      try { return this.db.prepare(`SELECT c.id FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE chunks_fts MATCH ?${f.where} ORDER BY bm25(chunks_fts, 1.0, 3.0) LIMIT ${LEG}`).all(match, ...f.params).map((r) => r.id); }
      catch (e) { this.log(`fts query failed (${match}): ${e.message}`); return []; }
    };
    const must = pq.phrases.join(" AND ");
    if (!pq.words.length) return must ? run(must) : [];
    // all words first (precise), then any word (recall) for what is left of the leg
    const all = run([must, ...pq.words].filter(Boolean).join(" AND "));
    if (all.length >= LEG || pq.words.length === 1) return all;
    const any = run(must ? `(${must}) AND (${pq.words.join(" OR ")})` : pq.words.join(" OR "));
    const seen = new Set(all);
    return all.concat(any.filter((id) => !seen.has(id))).slice(0, LEG);
  }

  // -> [{id, score}] best first, exact cosine scores; `vecs` collects the exact vectors read (dedupe reuses them)
  semanticLeg(qvec, f, hasFilter, vecs = new Map()) {
    const d = EMBED_DIMS, top = new TopK(LEG * OVERSAMPLE);
    let iter = null, next = null, allowedId = Infinity;
    if (hasFilter) {
      iter = this.db.prepare(`SELECT c.id FROM chunks c WHERE 1=1${f.where} ORDER BY c.id`).iterate(...f.params);
      next = iter.next();
      allowedId = next.done ? Infinity : next.value.id;
    }
    try {
      for (let si = 0; si < this.slabs.length; si++) {
        const sl = this.slabs[si], m = sl.q8, scale = sl.scale, ids = sl.ids;
        for (let i = 0, o = 0; i < sl.len; i++, o += d) {
          const id = ids[i];
          if (id < 0) continue;
          if (hasFilter) {
            while (allowedId < id) { next = iter.next(); allowedId = next.done ? Infinity : next.value.id; }
            if (allowedId !== id) continue;
            next = iter.next(); allowedId = next.done ? Infinity : next.value.id;
          }
          let s = 0;
          for (let j = 0; j < d; j++) s += m[o + j] * qvec[j];
          top.push(id, s * scale[i]);
        }
      }
    } finally {
      if (iter && !next.done && iter.return) iter.return();
    }
    const cand = top.sortedIds();
    this.exactVecs(cand, vecs);
    return cand.filter((id) => vecs.has(id)).map((id) => ({ id, score: dot(vecs.get(id), qvec) })).sort((a, b) => b.score - a.score).slice(0, LEG);
  }

  async search(opts) {
    const t0 = Date.now();
    const { q, limit = 10, mode = "hybrid", rerank: wantRerank = true, group = false } = opts;
    const pq = parseQuery(q), f = this.filter(opts), hasFilter = !!f.where;
    const timing = {}, notes = [];
    const kw = mode === "semantic" ? [] : this.keywordLeg(pq, f);
    timing.keyword = Date.now() - t0;
    let sem = []; const vecs = new Map();
    if (mode !== "keyword" && this.liveCount) {
      try { const t = Date.now(); let qv = this.qcache.get(q); if (!qv) { qv = await embedQuery(q); this.qcache.set(q, qv); if (this.qcache.size > 200) this.qcache.delete(this.qcache.keys().next().value); } timing.embed = Date.now() - t; sem = this.semanticLeg(qv, f, hasFilter, vecs); }
      catch (e) { notes.push(`semantic leg unavailable: ${e.message}`); }
    }
    // reciprocal-rank fusion; with "must" phrases the keyword leg is a hard filter
    const fused = new Map();
    kw.forEach((id, r) => fused.set(id, (fused.get(id) || 0) + 1 / (RRF_K + r + 1)));
    const kwSet = new Set(kw);
    sem.forEach(({ id }, r) => { if (pq.phrases.length && !kwSet.has(id)) return; fused.set(id, (fused.get(id) || 0) + 1 / (RRF_K + r + 1)); });
    let ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]).map(([id, score]) => ({ id, score }));
    const total = ranked.length;
    const want = group ? Math.max(limit * 4, RERANK_HEAD) : Math.max(limit, 1);
    let head = ranked.slice(0, Math.max(RERANK_HEAD, want));
    const rows = new Map(head.length ? this.q.byIds(head.length).all(...head.map((h) => h.id)).map((r) => [r.id, r]) : []);
    head = head.filter((h) => rows.has(h.id));
    let reranked = false;
    if (wantRerank && mode !== "keyword" && head.length > 1) {
      try {
        const t = Date.now(), part = head.slice(0, RERANK_HEAD);
        const rr = await rerank(q, part.map((h) => { const r = rows.get(h.id); return `Session: ${r.title}\n${r.text}`.slice(0, 2400); }), part.length);
        timing.rerank = Date.now() - t;
        // a small prior for what was SAID / RECORDED over raw tool output, to break near-ties
        const top = rr.map((x) => ({ id: part[x.index].id, score: x.score * (rows.get(part[x.index].id).kind === "tool" ? TOOL_PRIOR : 1) })).sort((a, b) => b.score - a.score);
        const got = new Set(top.map((x) => x.id));
        head = top.concat(head.filter((h) => !got.has(h.id))); reranked = true;
      } catch (e) { notes.push(`rerank unavailable: ${e.message}`); }
    }
    head = this.dedupe(head, vecs);
    const semScore = new Map(sem.map((s) => [s.id, s.score]));
    const sessions = new Map();
    const sess = (sid) => { if (!sid) return null; if (!sessions.has(sid)) sessions.set(sid, this.q.session.get(sid) || null); return sessions.get(sid); };
    const hits = head.map((h) => {
      const r = rows.get(h.id), s = sess(r.sid);
      return {
        id: r.id, score: +h.score.toFixed(4), via: [kwSet.has(r.id) && "keyword", semScore.has(r.id) && "semantic"].filter(Boolean), kind: r.kind, date: r.date, ts: r.ts,
        title: (s && s.title) || r.title, sid: r.sid, dir: (s && s.dir) || r.dir, state: (s && s.source) || r.source, machineId: s && s.machineId, file: r.file, lines: [r.lineFrom, r.lineTo],
        snippet: snippet(r.text, pq.highlight), text: opts.full ? r.text : undefined,
      };
    });
    const out = { query: q, mode, reranked, total, tookMs: 0, timing, notes, terms: pq.highlight };
    if (group) {
      const by = new Map(); // keyed by archive dir first: a session's records (docs) sit there too
      for (const h of hits) { const k = h.dir || h.sid || h.file; if (!by.has(k)) by.set(k, { title: h.title, sid: h.sid, dir: h.dir, state: h.state, machineId: h.machineId, date: h.date, score: h.score, hits: [] }); const g = by.get(k); g.count = (g.count || 0) + 1; if (g.hits.length < 3) g.hits.push(h); }
      out.sessions = [...by.values()].slice(0, limit);
    } else out.hits = hits.slice(0, limit);
    out.tookMs = Date.now() - t0;
    return out;
  }

  // keep the best-ranked of any group of near-identical passages (exact vectors)
  dedupe(head, vecs = new Map()) {
    this.exactVecs(head.map((h) => h.id), vecs);
    const kept = [], keptVecs = [];
    for (const h of head) {
      const v = vecs.get(h.id);
      if (!v || v.length !== EMBED_DIMS) { kept.push(h); continue; }
      if (!keptVecs.some((k) => dot(k, v) > NEAR_DUP)) { kept.push(h); keptVecs.push(v); }
    }
    return kept;
  }

  // the conversation around a hit: chunks of the same transcript (both streams, in file order)
  // or of the same doc
  context(id, before = 3, after = 3) {
    const c = this.q.chunk.get(id);
    if (!c) return null;
    const key = c.sid ? ["sid", c.sid] : ["file", c.file];
    const cols = "id, kind, ts, line_from lineFrom, line_to lineTo, text";
    const prev = this.db.prepare(`SELECT ${cols} FROM chunks WHERE ${key[0]} = ? AND (line_from < ? OR (line_from = ? AND id < ?)) ORDER BY line_from DESC, id DESC LIMIT ?`).all(key[1], c.lineFrom, c.lineFrom, c.id, before).reverse();
    const next = this.db.prepare(`SELECT ${cols} FROM chunks WHERE ${key[0]} = ? AND (line_from > ? OR (line_from = ? AND id > ?)) ORDER BY line_from, id LIMIT ?`).all(key[1], c.lineFrom, c.lineFrom, c.id, after);
    return { session: c.sid ? this.q.session.get(c.sid) : { title: c.title, dir: c.dir }, file: c.file, chunks: [...prev, { id: c.id, kind: c.kind, ts: c.ts, lineFrom: c.lineFrom, lineTo: c.lineTo, text: c.text, hit: true }, ...next] };
  }
}

function dot(a, b) { let s = 0; for (let j = 0; j < a.length; j++) s += a[j] * b[j]; return s; }

// v (unit Float32) -> q8[o..o+d) as round(v / max|v| * 127); returns the row's scale (max|v| / 127)
function quantize(v, q8, o) {
  let mx = 0;
  for (let j = 0; j < v.length; j++) { const a = Math.abs(v[j]); if (a > mx) mx = a; }
  if (!mx) return 0;
  const k = 127 / mx;
  for (let j = 0; j < v.length; j++) q8[o + j] = Math.round(v[j] * k);
  return mx / 127;
}

// ~320 chars around the densest cluster of query terms (the chunk's start when nothing matches
// literally — a purely semantic hit)
function snippet(text, terms, width = 320) {
  const lower = text.toLowerCase(), pos = [];
  for (const t of terms) { const tl = t.toLowerCase(); let i = -1, n = 0; while ((i = lower.indexOf(tl, i + 1)) !== -1 && n++ < 50) pos.push(i); }
  if (!pos.length) return text.length > width ? text.slice(0, width) + "…" : text;
  pos.sort((a, b) => a - b);
  let best = pos[0], bestN = 0;
  for (let i = 0; i < pos.length; i++) { let n = 0; for (let j = i; j < pos.length && pos[j] < pos[i] + width * 0.8; j++) n++; if (n > bestN) { bestN = n; best = pos[i]; } }
  const start = Math.max(0, best - Math.floor(width * 0.2)), end = Math.min(text.length, start + width);
  return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

module.exports = { Searcher, parseQuery, snippet, quantize, dot };
