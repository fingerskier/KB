import chokidar from 'chokidar'
import { lstat } from 'fs/promises'
import { lstatSync } from 'fs'
import { resolve } from 'path'
import crypto from 'crypto'
import { chunkDocument, CHUNKER_VERSION } from './chunker.js'
import { informationDensity } from './density.js'
import { extractFile, classify, sizeLimit, DEFAULT_LIMITS } from './extract.js'
import { toRelPath } from './config.js'

const CHANGE_DEBOUNCE_MS = 400

function contentHash(text, kind) {
  return crypto.createHash('sha1').update(`v${CHUNKER_VERSION}\n${kind}\n`).update(text).digest('hex')
}

/** What the model sees for a chunk: where it lives, then what it says. */
function embedInput(relPath, chunk) {
  const where = chunk.heading ? `${relPath} > ${chunk.heading}` : relPath
  return `${where}\n\n${chunk.text}`
}

/**
 * Indexes one file. Returns what happened:
 * 'indexed' | 'unchanged' | 'touched' | 'removed' | 'skipped'
 */
export async function processFile(filePath, store, embedder, options = {}) {
  const watchDir = options.watchDir || process.cwd()
  const abs = resolve(filePath)
  const relPath = toRelPath(watchDir, abs)
  const activityLog = options.activityLog
  const drop = () => (store.removeFile(relPath) ? 'removed' : 'skipped')

  if (options.isIgnored?.(abs, false)) return drop()
  const type = classify(abs, options)
  if (!type) return drop()

  // lstat, not stat: a symlink could point outside the watched directory.
  let st
  try {
    st = await lstat(abs)
  } catch {
    return drop()
  }
  if (!st.isFile()) return drop()
  if (st.size > sizeLimit(abs, type, { ...DEFAULT_LIMITS, ...options.limits })) return drop()

  const stored = store.getFile(relPath)
  if (stored && stored.mtime === st.mtimeMs && stored.size === st.size) return 'unchanged'

  let doc
  try {
    doc = await extractFile(abs, { ...options, size: st.size })
  } catch (err) {
    // Unreadable now (corrupt, encrypted): do not keep serving the old text.
    store.removeFile(relPath)
    throw err
  }
  if (!doc) return drop()

  const hash = contentHash(doc.text, doc.kind)
  if (stored && stored.hash === hash) {
    store.touchFile(relPath, { mtime: st.mtimeMs, size: st.size })
    return 'touched'
  }

  activityLog?.lifecycle('file_processing_started', { filePath: relPath })
  const chunks = chunkDocument(doc.text, { markdown: doc.markdown })
  if (!chunks.length) return drop()
  for (const c of chunks) c.density = informationDensity(c.text)
  const vectors = await embedder.embedDocs(chunks.map(c => embedInput(relPath, c)))

  // Embedding takes a while: the file may have been deleted meanwhile.
  try {
    if (!(await lstat(abs)).isFile()) return drop()
  } catch {
    return drop()
  }

  store.replaceFile(relPath, { kind: doc.kind, mtime: st.mtimeMs, size: st.size, hash }, chunks, vectors)
  if (!options.quiet) console.log(`Indexed ${relPath} (${doc.kind}, ${chunks.length} chunks)`)
  activityLog?.lifecycle('file_indexed', { filePath: relPath, kind: doc.kind, chunks: chunks.length })
  return 'indexed'
}

/**
 * Drops index entries whose file is gone, is no longer a regular file, is
 * now ignored, or is no longer an indexable type. Fast (one lstat each), so
 * it runs before the server starts answering. A file that cannot be checked
 * for another reason (permissions, an unmounted drive) is left alone.
 */
export function pruneIndex(store, options = {}) {
  const watchDir = resolve(options.watchDir || process.cwd())
  const removed = []
  for (const relPath of store.listIndexedFiles()) {
    const abs = resolve(watchDir, relPath)
    let gone = false
    if (options.isIgnored?.(abs, false) || !classify(abs, options)) gone = true
    else {
      try {
        gone = !lstatSync(abs).isFile()
      } catch (err) {
        gone = err.code === 'ENOENT' || err.code === 'ENOTDIR'
      }
    }
    if (gone && store.removeFile(relPath)) {
      removed.push(relPath)
      options.activityLog?.lifecycle('file_removed_stale', { filePath: relPath })
    }
  }
  return removed
}

export function startWatcher(dir, store, embedder, options = {}) {
  const watchDir = resolve(dir)
  const procOpts = { ...options, watchDir }
  const activityLog = options.activityLog
  const isIgnored = options.isIgnored || (() => false)

  const status = {
    state: 'scanning',     // scanning | indexing | idle
    queued: 0,
    processed: 0,
    indexed: 0,
    errors: 0,
    current: null,
    lastError: null,
    lastIndexedAt: null,
  }

  const watcher = chokidar.watch(watchDir, {
    // chokidar asks twice: by path alone, then with stats.
    ignored: (path, stats) => isIgnored(path, stats ? stats.isDirectory() : false),
    persistent: true,
    ignoreInitial: false,
    followSymlinks: false,
  })

  const queue = []            // absolute paths, in order
  const queued = new Set()
  const timers = new Map()    // debounce timers for change events
  let scanning = true
  let processing = false
  let idleWaiters = []

  function settle() {
    if (processing || queue.length || timers.size || scanning) return
    status.state = 'idle'
    status.current = null
    for (const fn of idleWaiters) fn()
    idleWaiters = []
  }

  async function processQueue() {
    if (processing) return
    processing = true
    while (queue.length > 0) {
      const abs = queue.shift()
      queued.delete(abs)
      status.queued = queue.length
      status.state = 'indexing'
      status.current = toRelPath(watchDir, abs)
      try {
        const result = await processFile(abs, store, embedder, procOpts)
        status.processed++
        if (result === 'indexed') {
          status.indexed++
          status.lastIndexedAt = new Date().toISOString()
        }
      } catch (err) {
        status.errors++
        status.lastError = { filePath: status.current, message: err.message, at: new Date().toISOString() }
        console.error(`Error processing ${status.current}: ${err.message}`)
        activityLog?.errata('file_processing_failed', err, { filePath: status.current })
      }
    }
    processing = false
    if (scanning) status.state = 'scanning'
    settle()
  }

  function enqueue(path) {
    const abs = resolve(path)
    if (queued.has(abs)) return
    queued.add(abs)
    queue.push(abs)
    status.queued = queue.length
    processQueue()
  }

  function remove(path) {
    const relPath = toRelPath(watchDir, resolve(path))
    try {
      if (store.removeFile(relPath)) {
        console.log(`Removed: ${relPath}`)
        activityLog?.lifecycle('file_removed', { filePath: relPath })
      }
    } catch (err) {
      console.error(`Error removing ${relPath}: ${err.message}`)
      activityLog?.errata('file_remove_failed', err, { filePath: relPath })
    }
  }

  watcher
    .on('add', enqueue)
    .on('change', path => {
      // Editors and sync clients write in bursts: wait for the file to settle.
      const abs = resolve(path)
      clearTimeout(timers.get(abs))
      timers.set(abs, setTimeout(() => {
        timers.delete(abs)
        enqueue(abs)
      }, CHANGE_DEBOUNCE_MS))
    })
    .on('unlink', remove)
    .on('error', err => {
      status.errors++
      status.lastError = { message: err.message, at: new Date().toISOString() }
      activityLog?.errata('watcher_error', err)
    })
    .on('ready', () => {
      // Files deleted while the scan was running.
      try {
        for (const gone of pruneIndex(store, procOpts)) console.log(`Removed (stale): ${gone}`)
      } catch (err) {
        activityLog?.errata('stale_file_remove_failed', err)
      }
      scanning = false
      if (!processing && !queue.length) settle()
      else status.state = 'indexing'
      activityLog?.lifecycle('initial_scan_complete', { queued: queue.length })
    })

  // Before anything is served: forget files that are gone or newly ignored.
  for (const gone of pruneIndex(store, procOpts)) console.log(`Removed (stale): ${gone}`)

  console.log(`Watching ${watchDir} for changes...`)
  activityLog?.lifecycle('watcher_started', { watchDir })

  return {
    watcher,
    status: () => ({ ...status, queued: queue.length }),
    /** Resolves once the initial scan is done and the queue is empty. */
    whenIdle: () => new Promise(res => {
      if (status.state === 'idle') res()
      else idleWaiters.push(res)
    }),
    close: async () => {
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
      await watcher.close()
    },
  }
}
