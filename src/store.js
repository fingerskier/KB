/**
 * Index storage: one SQLite database (node:sqlite, no native addon).
 *
 *   files       one row per indexed file
 *   chunks      chunk text + its embedding as a Float32 BLOB
 *   chunks_fts  FTS5 keyword index over chunk text, path and heading
 *   meta        schema version and the embedder the vectors came from
 *
 * Vectors are also held in memory and searched by brute force: a dot
 * product over unit vectors. That is exact, and fast into the hundreds of
 * thousands of chunks.
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'fs'
import { join } from 'path'

const SCHEMA_VERSION = 1
const RRF_K = 60

function toBlob(vec) {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec)
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)
}

function fromBlob(blob) {
  // Copy: the blob may not be 4-byte aligned.
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength))
}

/** Free text -> FTS5 query: every word quoted, any may match, bm25 ranks. */
export function ftsQuery(text) {
  const tokens = [...new Set((String(text).match(/[\p{L}\p{N}_]+/gu) || []).map(t => t.toLowerCase()))]
  // Filler words would otherwise pull in chunks that share nothing else with
  // the question. Keep them only when the query is nothing but filler.
  const content = tokens.filter(t => !STOPWORDS.has(t))
  return (content.length ? content : tokens).map(t => `"${t}"`).join(' OR ')
}

const STOPWORDS = new Set(`a about after all also am an and any are as at be because been before being but by can
could did do does doing for from had has have having he her here him his how i if in into is it its just me more
most my no nor not of on once only or other our out over own same she should so some such than that the their them
then there these they this those through to too under until up very was we were what when where which while who
whom why will with would you your`.split(/\s+/))

export class Store {
  /**
   * identity: anything else the index depends on (watched directory,
   * chunker version). Like the embedder, a change rebuilds the index.
   */
  constructor(dataDir, { embedderId = 'unknown', dimensions, identity = '' } = {}) {
    this.dataDir = dataDir
    this.dimensions = dimensions
    this.embedderId = embedderId
    this.identity = typeof identity === 'string' ? identity : JSON.stringify(identity)
    this.rebuilt = false

    if (dataDir === ':memory:') {
      this.dbPath = ':memory:'
    } else {
      mkdirSync(dataDir, { recursive: true })
      this.dbPath = join(dataDir, 'index.sqlite')
    }
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;')
    this._migrate()
    this._prepare()
    this._loadVectors()
  }

  _createTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        mtime REAL NOT NULL,
        size INTEGER NOT NULL,
        hash TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY,
        file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        heading TEXT NOT NULL DEFAULT '',
        start_line INTEGER NOT NULL DEFAULT 1,
        text TEXT NOT NULL,
        density REAL NOT NULL DEFAULT 0,
        vec BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chunks_file ON chunks(file_id, idx);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        text, path, heading, tokenize = 'porter unicode61'
      );
    `)
  }

  _migrate() {
    this._createTables()
    const get = this.db.prepare('SELECT value FROM meta WHERE key = ?')
    const schema = get.get('schema')?.value
    const embedder = get.get('embedder')?.value
    const identity = get.get('identity')?.value
    const stale = (schema && Number(schema) !== SCHEMA_VERSION)
      || (embedder && embedder !== this.embedderId)
      || (schema && identity !== this.identity)
    if (stale) {
      // Vectors from another model (or layout) are useless: start over.
      this.db.exec('DROP TABLE chunks_fts; DROP TABLE chunks; DROP TABLE files; DELETE FROM meta;')
      this._createTables()
      this.rebuilt = true
    }
    const set = this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    set.run('schema', String(SCHEMA_VERSION))
    set.run('embedder', this.embedderId)
    set.run('identity', this.identity)
    if (this.dimensions) set.run('dimensions', String(this.dimensions))
  }

  _prepare() {
    const db = this.db
    this.q = {
      fileByPath: db.prepare('SELECT * FROM files WHERE path = ?'),
      insertFile: db.prepare('INSERT INTO files (path, kind, mtime, size, hash, indexed_at) VALUES (?, ?, ?, ?, ?, ?)'),
      updateFile: db.prepare('UPDATE files SET kind = ?, mtime = ?, size = ?, hash = ?, indexed_at = ? WHERE id = ?'),
      touchFile: db.prepare('UPDATE files SET mtime = ?, size = ? WHERE id = ?'),
      deleteFile: db.prepare('DELETE FROM files WHERE id = ?'),
      chunkIds: db.prepare('SELECT id FROM chunks WHERE file_id = ?'),
      deleteChunks: db.prepare('DELETE FROM chunks WHERE file_id = ?'),
      deleteFts: db.prepare('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE file_id = ?)'),
      insertChunk: db.prepare('INSERT INTO chunks (file_id, idx, heading, start_line, text, density, vec) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      insertFts: db.prepare('INSERT INTO chunks_fts (rowid, text, path, heading) VALUES (?, ?, ?, ?)'),
      chunkById: db.prepare(`
        SELECT c.id, f.path AS filePath, f.kind, c.idx AS chunkIndex, c.heading, c.start_line AS startLine,
               c.text, c.density, f.mtime
        FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.id = ?`),
      keyword: db.prepare(`
        SELECT rowid AS id, -bm25(chunks_fts, 1.0, 0.6, 0.8) AS score
        FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts, 1.0, 0.6, 0.8) LIMIT ?`),
      allPaths: db.prepare('SELECT path FROM files ORDER BY path'),
      stats: db.prepare(`
        SELECT (SELECT COUNT(*) FROM files) AS totalFiles,
               (SELECT COUNT(*) FROM chunks) AS totalChunks,
               (SELECT COALESCE(AVG(density), 0) FROM chunks) AS avgDensity`),
      kinds: db.prepare('SELECT kind, COUNT(*) AS n FROM files GROUP BY kind ORDER BY n DESC'),
      fileList: db.prepare(`
        SELECT f.path AS filePath, f.kind, f.mtime, f.size, f.indexed_at AS indexedAt,
               (SELECT COUNT(*) FROM chunks c WHERE c.file_id = f.id) AS chunks
        FROM files f ORDER BY f.path LIMIT ? OFFSET ?`),
      documents: db.prepare(`
        SELECT c.id, f.path AS filePath, f.kind, c.idx AS chunkIndex, c.heading, c.start_line AS startLine,
               c.text, c.density, f.mtime
        FROM chunks c JOIN files f ON f.id = c.file_id ORDER BY f.path, c.idx LIMIT ? OFFSET ?`),
      fileChunks: db.prepare(`
        SELECT c.id, f.path AS filePath, f.kind, c.idx AS chunkIndex, c.heading, c.start_line AS startLine,
               c.text, c.density, f.mtime
        FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.path = ? ORDER BY c.idx`),
    }
  }

  _loadVectors() {
    this.vectors = new Map()
    const rows = this.db.prepare('SELECT id, vec FROM chunks').iterate()
    for (const row of rows) this.vectors.set(row.id, fromBlob(row.vec))
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  // ------------------------------------------------------------ writes

  getFile(path) {
    return this.q.fileByPath.get(path) || null
  }

  /** Replaces everything stored for one file, atomically. */
  replaceFile(path, { kind = 'text', mtime, size, hash }, chunks, vectors) {
    if (chunks.length !== vectors.length) throw new Error('chunks and vectors differ in length')
    for (const v of vectors) {
      if (this.dimensions && v.length !== this.dimensions) {
        throw new Error(`vector has ${v.length} dimensions, expected ${this.dimensions}`)
      }
    }
    const removed = []
    const added = []
    this._tx(() => {
      const now = new Date().toISOString()
      let file = this.q.fileByPath.get(path)
      if (file) {
        for (const r of this.q.chunkIds.all(file.id)) removed.push(r.id)
        this.q.deleteFts.run(file.id)
        this.q.deleteChunks.run(file.id)
        this.q.updateFile.run(kind, mtime, size, hash, now, file.id)
      } else {
        const info = this.q.insertFile.run(path, kind, mtime, size, hash, now)
        file = { id: Number(info.lastInsertRowid) }
      }
      chunks.forEach((c, i) => {
        const info = this.q.insertChunk.run(
          file.id, i, c.heading || '', c.startLine || 1, c.text, c.density || 0, toBlob(vectors[i]),
        )
        const id = Number(info.lastInsertRowid)
        this.q.insertFts.run(id, c.text, path, c.heading || '')
        added.push([id, vectors[i]])
      })
    })
    // Only touch the in-memory vectors once the transaction has committed.
    for (const id of removed) this.vectors.delete(id)
    for (const [id, v] of added) this.vectors.set(id, v instanceof Float32Array ? v : Float32Array.from(v))
  }

  /** Content unchanged, only the timestamp or size moved. */
  touchFile(path, { mtime, size }) {
    const file = this.q.fileByPath.get(path)
    if (file) this.q.touchFile.run(mtime, size, file.id)
  }

  removeFile(path) {
    const file = this.q.fileByPath.get(path)
    if (!file) return false
    const removed = this.q.chunkIds.all(file.id).map(r => r.id)
    this._tx(() => {
      this.q.deleteFts.run(file.id)
      this.q.deleteChunks.run(file.id)
      this.q.deleteFile.run(file.id)
    })
    for (const id of removed) this.vectors.delete(id)
    return true
  }

  clear() {
    this._tx(() => this.db.exec('DELETE FROM chunks_fts; DELETE FROM chunks; DELETE FROM files;'))
    this.vectors.clear()
  }

  // ------------------------------------------------------------ search

  _rankVector(queryVector, k) {
    const q = queryVector
    const dim = q.length
    const top = [] // ascending by score, at most k long
    for (const [id, v] of this.vectors) {
      let s = 0
      for (let i = 0; i < dim; i++) s += q[i] * v[i]
      if (top.length < k) {
        top.push({ id, score: s })
        if (top.length === k) top.sort((a, b) => a.score - b.score)
      } else if (s > top[0].score) {
        // Insert in order, drop the smallest.
        let i = 1
        while (i < k && top[i].score < s) { top[i - 1] = top[i]; i++ }
        top[i - 1] = { id, score: s }
      }
    }
    return top.sort((a, b) => b.score - a.score)
  }

  _rankKeyword(query, k) {
    const match = ftsQuery(query)
    if (!match) return []
    return this.q.keyword.all(match, k).map(r => ({ id: Number(r.id), score: r.score }))
  }

  _hydrate(ranked, extra = () => ({})) {
    const out = []
    for (const r of ranked) {
      const row = this.q.chunkById.get(r.id)
      if (row) out.push({ ...row, mtime: new Date(row.mtime).toISOString(), score: r.score, ...extra(r) })
    }
    return out
  }

  vectorSearch(queryVector, k = 10) {
    return this._hydrate(this._rankVector(queryVector, clampK(k)))
  }

  keywordSearch(query, k = 20) {
    return this._hydrate(this._rankKeyword(query, clampK(k)))
  }

  /** Reciprocal rank fusion of vector and keyword rankings. */
  hybridSearch(query, queryVector, k = 10) {
    k = clampK(k)
    const depth = Math.max(50, k * 5)
    const fused = new Map()
    const add = (list, key) => list.forEach((r, rank) => {
      const e = fused.get(r.id) || { id: r.id, score: 0 }
      e.score += 1 / (RRF_K + rank + 1)
      e[key] = r.score
      fused.set(r.id, e)
    })
    add(this._rankVector(queryVector, depth), 'vectorScore')
    add(this._rankKeyword(query, depth), 'keywordScore')
    const ranked = [...fused.values()].sort((a, b) => b.score - a.score).slice(0, k)
    return this._hydrate(ranked, r => ({
      vectorScore: r.vectorScore ?? null,
      keywordScore: r.keywordScore ?? null,
    }))
  }

  // ------------------------------------------------------------ reads

  getStats() {
    const s = this.q.stats.get()
    return {
      totalFiles: Number(s.totalFiles),
      totalChunks: Number(s.totalChunks),
      avgDensity: Number(s.avgDensity),
      kinds: Object.fromEntries(this.q.kinds.all().map(r => [r.kind, Number(r.n)])),
      embedder: this.embedderId,
    }
  }

  listIndexedFiles() {
    return new Set(this.q.allPaths.all().map(r => r.path))
  }

  listFiles({ limit = 1000, offset = 0 } = {}) {
    return this.q.fileList.all(limit, offset).map(r => ({ ...r, mtime: new Date(r.mtime).toISOString() }))
  }

  getDocuments({ limit = 500, offset = 0 } = {}) {
    return this.q.documents.all(limit, offset).map(r => ({ ...r, mtime: new Date(r.mtime).toISOString() }))
  }

  getFileChunks(path) {
    return this.q.fileChunks.all(path).map(r => ({ ...r, mtime: new Date(r.mtime).toISOString() }))
  }

  close() {
    try { this.db.close() } catch {}
  }
}

function clampK(k) {
  const n = Math.floor(Number(k))
  if (!Number.isFinite(n) || n < 1) return 10
  return Math.min(n, 200)
}
