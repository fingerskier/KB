/**
 * Minimal MCP server over Streamable HTTP (stateless, JSON responses).
 * Mounted at POST /mcp. Tools: search, read_document, list_files, stats.
 */

const MAX_BATCH = 20
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

const TOOLS = [
  {
    name: 'search',
    description: 'Search the indexed directory by meaning and keywords. Returns the best-matching passages with their file path, heading and line.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'What to look for, in natural language or keywords' },
        k: { type: 'integer', description: 'Number of passages to return (default 8, max 50)' },
        mode: { type: 'string', enum: ['hybrid', 'vector', 'keyword'], description: 'Ranking method (default hybrid)' },
      },
    },
  },
  {
    name: 'read_document',
    description: 'Return the extracted text of one indexed file (works for PDF, Word, Excel, PowerPoint as well as plain text). Path is relative to the indexed directory, as returned by search.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
        offset: { type: 'integer', description: 'Character offset to start from (default 0)' },
        limit: { type: 'integer', description: 'Maximum characters to return (default 20000)' },
      },
    },
  },
  {
    name: 'list_files',
    description: 'List indexed files with their type and chunk count.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Default 200' },
        offset: { type: 'integer' },
      },
    },
  },
  {
    name: 'stats',
    description: 'Index statistics and indexing progress.',
    inputSchema: { type: 'object', properties: {} },
  },
]

function formatResults(results) {
  if (!results.length) return 'No results.'
  return results.map((r, i) => {
    const where = `${r.filePath}:${r.startLine}${r.heading ? ` (${r.heading})` : ''}`
    return `[${i + 1}] ${where}  score=${r.score.toFixed(4)}\n${r.text}`
  }).join('\n\n---\n\n')
}

export function createMcpHandler(api) {
  async function callTool(name, args = {}) {
    if (name === 'search') {
      if (!args.query || typeof args.query !== 'string') throw new Error('query is required')
      const k = Math.min(Math.max(parseInt(args.k, 10) || 8, 1), 50)
      return formatResults(await api.search(args.query, { k, mode: args.mode }))
    }
    if (name === 'read_document') {
      const doc = await api.readDocument(String(args.path || ''))
      if (!doc) throw new Error(`not found or not indexable: ${args.path}`)
      const offset = Math.max(parseInt(args.offset, 10) || 0, 0)
      const limit = Math.min(Math.max(parseInt(args.limit, 10) || 20000, 1), 200000)
      const slice = doc.text.slice(offset, offset + limit)
      const end = offset + slice.length
      const more = end < doc.text.length ? `\n\n[${doc.text.length - end} more characters; call again with offset=${end}]` : ''
      return slice + more
    }
    if (name === 'list_files') {
      const limit = Math.min(Math.max(parseInt(args.limit, 10) || 200, 1), 2000)
      const offset = Math.max(parseInt(args.offset, 10) || 0, 0)
      const files = api.listFiles({ limit, offset })
      return files.map(f => `${f.filePath}\t${f.kind}\t${f.chunks} chunks`).join('\n') || 'No files.'
    }
    if (name === 'stats') return JSON.stringify(api.stats(), null, 2)
    throw new Error(`unknown tool: ${name}`)
  }

  async function handleOne(msg) {
    const { id, method, params } = msg || {}
    const isNotification = id === undefined || id === null
    const ok = result => ({ jsonrpc: '2.0', id, result })
    const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

    if (typeof method !== 'string') return isNotification ? null : fail(-32600, 'invalid request')
    if (isNotification) return null

    switch (method) {
      case 'initialize': {
        const wanted = params?.protocolVersion
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(wanted) ? wanted : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'underrow', version: api.version },
          instructions: `Semantic and keyword search over the directory ${api.watchDir}. Use "search" first; use "read_document" for the full text of a hit.`,
        })
      }
      case 'ping':
        return ok({})
      case 'tools/list':
        return ok({ tools: TOOLS })
      case 'tools/call':
        try {
          const text = await callTool(params?.name, params?.arguments)
          return ok({ content: [{ type: 'text', text }] })
        } catch (err) {
          return ok({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true })
        }
      default:
        return fail(-32601, `method not found: ${method}`)
    }
  }

  return async function mcpHandler(req, res) {
    if (req.method !== 'POST') {
      res.set('Allow', 'POST')
      return res.status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'use POST' } })
    }
    const body = req.body
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
    }
    if (Array.isArray(body)) {
      if (body.length > MAX_BATCH) {
        return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `batch larger than ${MAX_BATCH}` } })
      }
      // One at a time: a batch must not fan out into parallel extractions.
      const replies = []
      for (const msg of body) {
        const reply = await handleOne(msg)
        if (reply) replies.push(reply)
      }
      return replies.length ? res.json(replies) : res.status(202).end()
    }
    const reply = await handleOne(body)
    return reply ? res.json(reply) : res.status(202).end()
  }
}
