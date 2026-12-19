import express from 'express'
import { resolve, basename, sep, dirname } from 'path'
import { fileURLToPath } from 'url'
import { readFileSync, lstatSync, realpathSync } from 'fs'
import { extractFile } from './extract.js'
import { createMcpHandler } from './mcp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const VERSION = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf8')).version

const MODES = new Set(['hybrid', 'vector', 'keyword'])

function intParam(value, fallback, min, max) {
  const n = parseInt(value, 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(n, min), max)
}

const HELP = `Underrow - KnowledgeBase Driver

Underrow watches a directory, extracts text from the files in it (plain
text, code, Markdown, PDF, Word, Excel, PowerPoint, OpenDocument, EPUB,
RTF, HTML, notebooks), embeds it with a local model, and makes it
searchable by meaning and by keyword.

Routes
------

GET  /              Web dashboard
GET  /help          This help text
GET  /openapi.json  OpenAPI 3.0 spec

GET  /api/search?q=...&k=10&mode=hybrid
POST /api/search    { "query": "...", "k": 10, "mode": "hybrid" }
  mode: hybrid (default) | vector | keyword
  Hybrid merges the semantic and keyword rankings.

POST /api/search/vector          { "query": "...", "k": 10 }
GET  /api/search/keyword?q=...&limit=20
GET  /api/search/fuzzy?q=...     Alias of /api/search/keyword

GET  /api/stats                  Counts, file kinds, indexing progress
GET  /api/files?limit=&offset=   Indexed files
GET  /api/file?path=...          Chunks of one file
GET  /api/file/text?path=...     Extracted text of one file
GET  /api/documents?limit=&offset=   Chunk metadata, paged

POST /mcp           MCP endpoint (Streamable HTTP) for agents.
                    Tools: search, read_document, list_files, stats

CLI
---
  underrow [dir]           Directory to watch (default: cwd)
  --port, -p <number>      Server port (default: 3737, env: KB_PORT)
  --host <addr>            Bind address (default: 127.0.0.1, env: KB_HOST)
  --data, -d <path>        Index directory (default: ~/.underrow/data/<dir>)
  --model <id>             Embedding model (default: Xenova/bge-small-en-v1.5)
  --embedder <local|hash>  "hash" needs no model download but is not semantic
  --ext <.a,.b>            Extra extensions to read as plain text (repeatable)
  --no-probe               Do not sniff files with unknown extensions
  --reindex                Rebuild the index from scratch

Files in the watched directory
------------------------------
  .kbignore    Paths to leave out, gitignore syntax
  .kbrc.json   { "extensions": [], "ignore": [], "probe": true,
                 "model": "...", "maxTextMB": 2, "maxDocMB": 64 }
`

export function createServer(store, embedder, options = {}) {
  const app = express()
  const watchDir = resolve(options.watchDir || process.cwd())
  const indexer = options.indexer

  async function search(query, { k = 10, mode = 'hybrid' } = {}) {
    if (!MODES.has(mode)) mode = 'hybrid'
    if (mode === 'keyword') return store.keywordSearch(query, k)
    const vec = await embedder.embedQuery(query)
    return mode === 'vector' ? store.vectorSearch(vec, k) : store.hybridSearch(query, vec, k)
  }

  function stats() {
    const s = store.getStats()
    return {
      ...s,
      semantic: embedder.semantic !== false,
      watchDir,
      watchName: basename(watchDir),
      indexing: indexer ? indexer.status() : null,
      version: VERSION,
    }
  }

  const indexerOptions = options.indexerOptions || {}

  /**
   * Re-extracts the text of an indexed file. The path must be indexed, not
   * ignored, a regular file, and really inside watchDir (no symlink hops).
   */
  async function readDocument(relPath) {
    if (!relPath || !store.getFile(relPath)) return null
    const abs = resolve(watchDir, relPath)
    if (!abs.startsWith(watchDir + sep)) return null
    try {
      if (indexerOptions.isIgnored?.(abs, false)) return null
      if (!lstatSync(abs).isFile()) return null
      const realRoot = realpathSync(watchDir)
      if (!realpathSync(abs).startsWith(realRoot + sep)) return null
      const doc = await extractFile(abs, indexerOptions)
      return doc && { filePath: relPath, kind: doc.kind, text: doc.text }
    } catch {
      return null
    }
  }

  // A loopback server is still reachable from web pages: by DNS rebinding
  // (a hostile name resolving to 127.0.0.1) or cross-origin requests. Only
  // answer when the request is addressed to, and comes from, this machine.
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i
  const loopbackOnly = !options.host || ['127.0.0.1', 'localhost', '::1'].includes(options.host)
  app.use((req, res, next) => {
    if (loopbackOnly) {
      const origin = req.headers.origin
      const originOk = !origin || LOCAL.test(origin.replace(/^https?:\/\//i, ''))
      if (!LOCAL.test(req.headers.host || '') || !originOk) {
        return res.status(403).json({ error: 'this server only answers local requests' })
      }
    }
    next()
  })

  app.use(express.json({ limit: '1mb' }))
  app.get('/favicon.ico', (req, res) => res.status(204).end())
  app.use(express.static(resolve(__dirname, '..', 'public')))

  app.get('/help', (req, res) => res.type('text/plain').send(HELP))

  const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(err => {
    res.status(500).json({ error: err.message })
  })

  // Hybrid / vector / keyword search
  const searchRoute = wrap(async (req, res) => {
    const src = req.method === 'POST' ? (req.body || {}) : req.query
    const query = String(src.query ?? src.q ?? '').trim()
    if (!query) return res.status(400).json({ error: 'query is required' })
    const mode = MODES.has(src.mode) ? src.mode : 'hybrid'
    const k = intParam(src.k ?? src.limit, 10, 1, 200)
    res.json({ query, mode, results: await search(query, { k, mode }) })
  })
  app.get('/api/search', searchRoute)
  app.post('/api/search', searchRoute)

  app.post('/api/search/vector', wrap(async (req, res) => {
    const { query, k } = req.body || {}
    if (!query || typeof query !== 'string') return res.status(400).json({ error: 'query is required' })
    res.json({ results: await search(query, { k: intParam(k, 10, 1, 200), mode: 'vector' }) })
  }))

  const keywordRoute = wrap(async (req, res) => {
    const q = String(req.query.q ?? '').trim()
    if (!q) return res.status(400).json({ error: 'q query parameter is required' })
    res.json({ results: await search(q, { k: intParam(req.query.limit, 20, 1, 200), mode: 'keyword' }) })
  })
  app.get('/api/search/keyword', keywordRoute)
  app.get('/api/search/fuzzy', keywordRoute)

  app.get('/api/stats', (req, res) => res.json(stats()))

  app.get('/api/files', (req, res) => {
    res.json(store.listFiles({
      limit: intParam(req.query.limit, 1000, 1, 10000),
      offset: intParam(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER),
    }))
  })

  app.get('/api/file', (req, res) => {
    const chunks = store.getFileChunks(String(req.query.path ?? ''))
    if (!chunks.length) return res.status(404).json({ error: 'file is not indexed' })
    res.json({ filePath: chunks[0].filePath, kind: chunks[0].kind, chunks })
  })

  app.get('/api/file/text', wrap(async (req, res) => {
    const doc = await readDocument(String(req.query.path ?? ''))
    if (!doc) return res.status(404).json({ error: 'file is not indexed' })
    res.json(doc)
  }))

  app.get('/api/documents', (req, res) => {
    res.json(store.getDocuments({
      limit: intParam(req.query.limit, 500, 1, 5000),
      offset: intParam(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER),
    }))
  })

  app.all('/mcp', createMcpHandler({
    version: VERSION,
    watchDir,
    search,
    readDocument,
    stats,
    listFiles: opts => store.listFiles(opts),
  }))

  app.get('/openapi.json', (req, res) => res.json(openapi()))

  return app
}

function openapi() {
  const q = (name, schema, description, required = false) => ({ name, in: 'query', required, schema, description })
  const json = schema => ({ 'application/json': { schema } })
  const results = { description: 'Ranked chunks', content: json({ $ref: '#/components/schemas/SearchResults' }) }
  const mode = { type: 'string', enum: ['hybrid', 'vector', 'keyword'], default: 'hybrid' }
  return {
    openapi: '3.0.3',
    info: {
      title: 'Underrow',
      version: VERSION,
      description: 'Semantic and keyword search over a watched directory',
    },
    paths: {
      '/api/search': {
        get: {
          summary: 'Search (hybrid by default)',
          parameters: [
            q('q', { type: 'string' }, 'Search text', true),
            q('k', { type: 'integer', default: 10 }, 'Number of results'),
            q('mode', mode, 'Ranking method'),
          ],
          responses: { 200: results, 400: { description: 'Missing query' } },
        },
        post: {
          summary: 'Search (hybrid by default)',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['query'],
              properties: { query: { type: 'string' }, k: { type: 'integer', default: 10 }, mode },
            }),
          },
          responses: { 200: results, 400: { description: 'Missing query' } },
        },
      },
      '/api/search/vector': {
        post: {
          summary: 'Semantic search only',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['query'],
              properties: { query: { type: 'string' }, k: { type: 'integer', default: 10 } },
            }),
          },
          responses: { 200: results, 400: { description: 'Missing query' } },
        },
      },
      '/api/search/keyword': {
        get: {
          summary: 'Keyword (full-text) search only',
          parameters: [
            q('q', { type: 'string' }, 'Search text', true),
            q('limit', { type: 'integer', default: 20 }, 'Max results'),
          ],
          responses: { 200: results, 400: { description: 'Missing q' } },
        },
      },
      '/api/stats': {
        get: {
          summary: 'Index statistics and indexing progress',
          responses: { 200: { description: 'Stats', content: json({ $ref: '#/components/schemas/Stats' }) } },
        },
      },
      '/api/files': {
        get: {
          summary: 'Indexed files',
          parameters: [q('limit', { type: 'integer', default: 1000 }), q('offset', { type: 'integer', default: 0 })],
          responses: { 200: { description: 'Files', content: json({ type: 'array', items: { $ref: '#/components/schemas/File' } }) } },
        },
      },
      '/api/file': {
        get: {
          summary: 'Chunks of one file',
          parameters: [q('path', { type: 'string' }, 'Path relative to the watched directory', true)],
          responses: { 200: { description: 'Chunks' }, 404: { description: 'Not indexed' } },
        },
      },
      '/api/file/text': {
        get: {
          summary: 'Extracted text of one file',
          parameters: [q('path', { type: 'string' }, 'Path relative to the watched directory', true)],
          responses: { 200: { description: 'Text' }, 404: { description: 'Not indexed' } },
        },
      },
      '/api/documents': {
        get: {
          summary: 'Chunk metadata, paged',
          parameters: [q('limit', { type: 'integer', default: 500 }), q('offset', { type: 'integer', default: 0 })],
          responses: { 200: { description: 'Chunks', content: json({ type: 'array', items: { $ref: '#/components/schemas/Chunk' } }) } },
        },
      },
    },
    components: {
      schemas: {
        Chunk: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            filePath: { type: 'string', description: 'Relative to the watched directory' },
            kind: { type: 'string', description: 'text, pdf, docx, xlsx, pptx, ...' },
            chunkIndex: { type: 'integer' },
            heading: { type: 'string' },
            startLine: { type: 'integer' },
            text: { type: 'string' },
            density: { type: 'number' },
            mtime: { type: 'string', format: 'date-time' },
          },
        },
        SearchResults: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            mode: { type: 'string' },
            results: {
              type: 'array',
              items: {
                allOf: [
                  { $ref: '#/components/schemas/Chunk' },
                  {
                    type: 'object',
                    properties: {
                      score: { type: 'number' },
                      vectorScore: { type: 'number', nullable: true },
                      keywordScore: { type: 'number', nullable: true },
                    },
                  },
                ],
              },
            },
          },
        },
        File: {
          type: 'object',
          properties: {
            filePath: { type: 'string' },
            kind: { type: 'string' },
            mtime: { type: 'string', format: 'date-time' },
            size: { type: 'integer' },
            chunks: { type: 'integer' },
            indexedAt: { type: 'string', format: 'date-time' },
          },
        },
        Stats: {
          type: 'object',
          properties: {
            totalFiles: { type: 'integer' },
            totalChunks: { type: 'integer' },
            avgDensity: { type: 'number' },
            kinds: { type: 'object', additionalProperties: { type: 'integer' } },
            embedder: { type: 'string' },
            semantic: { type: 'boolean' },
            watchDir: { type: 'string' },
            watchName: { type: 'string' },
            version: { type: 'string' },
            indexing: { type: 'object', nullable: true },
          },
        },
      },
    },
  }
}
