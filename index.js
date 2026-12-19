#!/usr/bin/env node

import { resolve, join } from 'path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, statSync } from 'fs'
import { homedir } from 'os'
import { startWatcher } from './src/watcher.js'
import { createServer } from './src/server.js'
import { Store } from './src/store.js'
import { initEmbedder, DEFAULT_MODEL } from './src/embedder.js'
import { buildIndexerOptions, parseExtList, defaultDataDir, IGNORE_FILE } from './src/config.js'
import { createActivityLogger } from './src/activity-log.js'
import { CHUNKER_VERSION } from './src/chunker.js'

const args = process.argv.slice(2)

const REGISTRY_DIR = join(homedir(), '.underrow')
const REGISTRY_PATH = join(REGISTRY_DIR, 'instances.json')

function flag(name, fallback) {
  const i = args.indexOf(name)
  if (i === -1) return fallback
  return args.splice(i, 2)[1] || fallback
}

function flagAll(name) {
  const out = []
  while (true) {
    const i = args.indexOf(name)
    if (i === -1) break
    const val = args.splice(i, 2)[1]
    if (val) out.push(val)
  }
  return out
}

function boolFlag(name) {
  const i = args.indexOf(name)
  if (i === -1) return false
  args.splice(i, 1)
  return true
}

function isPidAlive(pid) {
  if (!pid || pid === process.pid) return pid === process.pid
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

function readRegistry() {
  try {
    const arr = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'))
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

function writeRegistry(list) {
  mkdirSync(REGISTRY_DIR, { recursive: true })
  writeFileSync(REGISTRY_PATH, JSON.stringify(list, null, 2))
}

function pruneRegistry() {
  const list = readRegistry().filter(e => isPidAlive(e.pid))
  writeRegistry(list)
  return list
}

function registerInstance(entry) {
  const list = pruneRegistry().filter(e => e.pid !== entry.pid)
  list.push(entry)
  writeRegistry(list)
}

function deregisterInstance(pid) {
  try {
    writeRegistry(readRegistry().filter(e => e.pid !== pid))
  } catch {}
}

function formatUptime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  const hh = String(Math.floor(s / 3600)).padStart(2, '0')
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function runList() {
  const list = pruneRegistry()
  if (list.length === 0) {
    console.log('No running underrow instances.')
    return
  }
  const now = Date.now()
  const rows = list.map(e => ({
    pid: String(e.pid),
    port: String(e.port),
    url: `http://localhost:${e.port}`,
    watch: e.watchDir || '',
    uptime: formatUptime(now - (e.startedAt || now)),
  }))
  const w = {
    pid: Math.max(3, ...rows.map(r => r.pid.length)),
    port: Math.max(4, ...rows.map(r => r.port.length)),
    url: Math.max(3, ...rows.map(r => r.url.length)),
    watch: Math.max(5, ...rows.map(r => r.watch.length)),
  }
  const line = (pid, port, url, watch, uptime) =>
    `${pid.padEnd(w.pid)}  ${port.padEnd(w.port)}  ${url.padEnd(w.url)}  ${watch.padEnd(w.watch)}  ${uptime}`
  console.log(line('PID', 'PORT', 'URL', 'WATCH', 'UPTIME'))
  for (const r of rows) console.log(line(r.pid, r.port, r.url, r.watch, r.uptime))
}

function acquireLock(dataDir, info) {
  mkdirSync(dataDir, { recursive: true })
  const lockPath = join(dataDir, '.underrow.lock')
  if (existsSync(lockPath)) {
    let existing = null
    try { existing = JSON.parse(readFileSync(lockPath, 'utf8')) } catch {}
    if (existing && existing.pid && existing.pid !== process.pid && isPidAlive(existing.pid)) {
      console.error(`refusing to start: instance pid=${existing.pid} already serving ${dataDir} on port ${existing.port}`)
      process.exit(2)
    }
    if (existing && existing.pid) {
      console.warn(`stale lockfile detected (pid=${existing.pid} not alive); overwriting`)
    }
  }
  writeFileSync(lockPath, JSON.stringify(info, null, 2))
  return lockPath
}

function releaseLock(lockPath) {
  try { unlinkSync(lockPath) } catch {}
}

function listenWithRetry(app, startPort, host, allowIncrement, maxTries = 20) {
  return new Promise((resolveP, rejectP) => {
    let port = startPort
    let tries = 0
    const tryListen = () => {
      tries++
      const server = app.listen(port, host)
      const onListening = () => {
        server.removeListener('error', onError)
        resolveP({ server, port })
      }
      const onError = err => {
        server.removeListener('listening', onListening)
        if (err.code === 'EADDRINUSE' && allowIncrement && tries < maxTries) {
          console.warn(`port ${port} in use, trying ${port + 1}...`)
          port++
          setImmediate(tryListen)
          return
        }
        rejectP(err)
      }
      server.once('listening', onListening)
      server.once('error', onError)
    }
    tryListen()
  })
}

if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
  console.log(`underrow - watch a directory, index its files, search by meaning and keyword

Usage: underrow [dir] [options]
       underrow list

Subcommands:
  list             Show running underrow instances (pid, port, watch dir)
  help             Show this help (alias for --help)

Arguments:
  dir              Directory to watch (default: current directory)

Options:
  --port, -p       Server port (default: 3737, env: KB_PORT). If not explicitly
                   set and the port is busy, underrow auto-increments.
  --host           Address to bind (default: 127.0.0.1, env: KB_HOST).
                   Use 0.0.0.0 to serve the network; there is no auth.
  --data, -d       Index directory (env: KB_DATA_DIR). Default is a folder
                   per watched directory under ~/.underrow/data, so the index
                   stays out of the watched (and possibly synced) tree.
  --model <id>     Embedding model from the Hugging Face hub in ONNX form
                   (default: ${DEFAULT_MODEL}, env: KB_MODEL). Downloaded once
                   to ~/.underrow/models. Changing it rebuilds the index.
  --embedder <e>   local (default) or hash. "hash" needs no download but only
                   matches similar spelling, not meaning. env: KB_EMBEDDER
  --ext <list>     Extra extensions to read as plain text, comma-separated
                   (e.g. --ext .foo,.bar). May be passed multiple times.
  --no-probe       Only index known extensions. By default a file with an
                   unknown or missing extension is indexed if it is text.
  --reindex        Discard the index and rebuild it (env: KB_REINDEX=1).
  -h, --help       Show this help

Indexed file types:
  Plain text, Markdown, source code, config and data files; PDF; Word
  (.docx), Excel (.xlsx), PowerPoint (.pptx); OpenDocument (.odt .ods .odp);
  EPUB; RTF; HTML; Jupyter notebooks. Images, media, archives and legacy
  binary Office files (.doc .xls .ppt) are skipped.

Ignore file (optional):
  Place ${IGNORE_FILE} in the watched directory. gitignore syntax:
    drafts/
    *.bak
    !keep-this.log
  It adds to the built-in ignores (node_modules, .git, dist, build, *.log,
  lock files, .env and key files, sync-conflict copies).

Config file (optional):
  Place .kbrc.json in the watched directory:
    {
      "extensions": [".foo"],
      "ignore": ["tmp/"],
      "probe": true,
      "model": "${DEFAULT_MODEL}",
      "maxTextMB": 2,
      "maxDocMB": 64
    }
  CLI flags override config; config extends defaults.
  Restart underrow after changing either file.
`)
  process.exit(0)
}

if (args[0] === 'list') {
  runList()
  process.exit(0)
}

const portExplicit = !!process.env.KB_PORT || args.includes('--port') || args.includes('-p')
const PORT = parseInt(flag('--port', flag('-p', process.env.KB_PORT || '3737')), 10)
const HOST = flag('--host', process.env.KB_HOST || '127.0.0.1')
const DATA_FLAG = flag('--data', flag('-d', process.env.KB_DATA_DIR || ''))
const MODEL_FLAG = flag('--model', process.env.KB_MODEL || '')
const EMBEDDER_FLAG = flag('--embedder', process.env.KB_EMBEDDER || '')
const CLI_EXT = flagAll('--ext').flatMap(parseExtList)
const NO_PROBE = boolFlag('--no-probe')
const REINDEX = boolFlag('--reindex') || process.env.KB_REINDEX === '1'
const unknownFlag = args.find(a => a.startsWith('-'))
if (unknownFlag) {
  console.error(`unknown option: ${unknownFlag} (see underrow --help)`)
  process.exit(2)
}
const WATCH_DIR = resolve(args[0] || process.env.KB_WATCH_DIR || process.cwd())
const DATA_DIR = DATA_FLAG ? resolve(DATA_FLAG) : defaultDataDir(WATCH_DIR)

if (!existsSync(WATCH_DIR) || !statSync(WATCH_DIR).isDirectory()) {
  console.error(`not a directory: ${WATCH_DIR}`)
  process.exit(2)
}

const indexerOptions = buildIndexerOptions({
  watchDir: WATCH_DIR,
  dataDir: DATA_DIR,
  cliExt: CLI_EXT,
  probeOverride: NO_PROBE ? false : undefined,
})

let lockPath = null
let activityLog = null
let store = null
let cleaned = false
function cleanup() {
  if (cleaned) return
  cleaned = true
  store?.close()
  if (lockPath) releaseLock(lockPath)
  deregisterInstance(process.pid)
  activityLog?.lifecycle('process_exit')
}

process.on('exit', cleanup)
process.on('SIGINT', () => { cleanup(); process.exit(0) })
process.on('SIGTERM', () => { cleanup(); process.exit(0) })

async function main() {
  activityLog = createActivityLogger({ watchDir: WATCH_DIR, dataDir: DATA_DIR })
  activityLog.lifecycle('process_start')

  lockPath = acquireLock(DATA_DIR, {
    pid: process.pid,
    port: PORT,
    watchDir: WATCH_DIR,
    startedAt: Date.now(),
  })

  const provider = EMBEDDER_FLAG || indexerOptions.embedder || 'local'
  const model = MODEL_FLAG || indexerOptions.model || DEFAULT_MODEL

  console.log(`KB starting...`)
  console.log(`  Watch dir : ${WATCH_DIR}`)
  console.log(`  Data dir  : ${DATA_DIR}`)
  console.log(`  Address   : ${HOST}:${PORT}${portExplicit ? '' : ' (auto-increment if busy)'}`)
  console.log(`  Embedder  : ${provider === 'local' ? model : provider}`)
  console.log(`  Ignores   : ${indexerOptions.ignorePatterns.length} patterns (${indexerOptions.userIgnoreCount} yours)`)
  console.log(`  Probe unknown extensions: ${indexerOptions.probe ? 'on' : 'off'}`)
  console.log(`  Activity log: ${activityLog.filePath}`)
  if (indexerOptions.configPath) console.log(`  Config    : ${indexerOptions.configPath}`)
  if (indexerOptions.ignorePath) console.log(`  Ignore file: ${indexerOptions.ignorePath}`)
  activityLog.lifecycle('startup_config', {
    port: PORT,
    host: HOST,
    portExplicit,
    embedder: provider,
    model: provider === 'local' ? model : null,
    probe: indexerOptions.probe,
    configPath: indexerOptions.configPath || null,
    ignorePath: indexerOptions.ignorePath || null,
  })

  console.log(provider === 'local'
    ? 'Loading embedding model (first run downloads it)...'
    : 'Using hash embedder: lexical matching only, not semantic.')
  const embedder = await initEmbedder({ provider, model })
  console.log(`Embedder ready: ${embedder.id} (${embedder.dimensions} dimensions)`)

  store = new Store(DATA_DIR, {
    embedderId: embedder.id,
    dimensions: embedder.dimensions,
    identity: { watchDir: WATCH_DIR, chunker: CHUNKER_VERSION },
  })
  if (store.rebuilt) console.log('Index was built for a different directory, embedder or version: rebuilding.')
  if (REINDEX) {
    console.log('Reindex requested: clearing the index for a full rebuild.')
    store.clear()
  }

  const indexer = startWatcher(WATCH_DIR, store, embedder, { ...indexerOptions, activityLog })
  indexer.whenIdle().then(() => {
    const s = store.getStats()
    console.log(`Index up to date: ${s.totalFiles} files, ${s.totalChunks} chunks.`)
  })

  const app = createServer(store, embedder, { watchDir: WATCH_DIR, host: HOST, indexer, indexerOptions })
  const { port: actualPort } = await listenWithRetry(app, PORT, HOST, !portExplicit)

  const startedAt = Date.now()
  writeFileSync(lockPath, JSON.stringify({
    pid: process.pid,
    port: actualPort,
    watchDir: WATCH_DIR,
    startedAt,
  }, null, 2))

  registerInstance({
    pid: process.pid,
    port: actualPort,
    watchDir: WATCH_DIR,
    dataDir: DATA_DIR,
    startedAt,
  })

  const shown = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST
  console.log(`KB server listening on http://${shown}:${actualPort}  (MCP: http://${shown}:${actualPort}/mcp)`)
  if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
    console.warn('Warning: serving beyond this machine with no authentication.')
  }
  activityLog.lifecycle('server_listening', { port: actualPort, host: HOST, url: `http://${shown}:${actualPort}` })
}

main().catch(err => {
  console.error('Fatal error:', err)
  activityLog?.errata('fatal_error', err)
  cleanup()
  process.exit(1)
})
