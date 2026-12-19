import { existsSync, readFileSync } from 'fs'
import { join, relative, resolve, sep, isAbsolute } from 'path'
import { homedir } from 'os'
import crypto from 'crypto'
import ignore from 'ignore'
import { TEXT_EXTENSIONS, DOCUMENT_EXTENSIONS, DEFAULT_LIMITS } from './extract.js'

export const DEFAULT_TEXT_EXTENSIONS = TEXT_EXTENSIONS
export const IGNORE_FILE = '.kbignore'
export const CONFIG_FILE = '.kbrc.json'

// gitignore syntax, same as .kbignore
export const DEFAULT_IGNORE = [
  // version control, dependencies, build output
  '.git/', '.hg/', '.svn/', 'node_modules/', 'bower_components/', 'dist/', 'build/',
  '__pycache__/', '.venv/', 'venv/', '.tox/', '.mypy_cache/', '.pytest_cache/',
  '.next/', '.nuxt/', '.cache/', '.gradle/', '.idea/',
  // generated or noisy files
  '*.lock', 'package-lock.json', '*.log', '*.min.js', '*.min.css', '*.map',
  '.DS_Store', 'Thumbs.db', '~$*', '*.tmp', '*.swp',
  // sync conflicts
  '*conflicted copy*',
  // secrets
  '.env', '.env.*', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*',
  // underrow's own files, including the pre-SQLite index format
  '.underrow.lock', 'faiss*.index', 'data/vectors*.json', 'data/metadata*.json',
]

export function normalizeExt(ext) {
  if (!ext) return ''
  let e = String(ext).trim().toLowerCase()
  if (!e) return ''
  if (!e.startsWith('.')) e = '.' + e
  return e
}

export function parseExtList(s) {
  if (!s) return []
  return s.split(',').map(normalizeExt).filter(Boolean)
}

export function loadConfig(watchDir) {
  const path = join(watchDir, CONFIG_FILE)
  if (!existsSync(path)) return { _path: null }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    return { ...raw, _path: path }
  } catch (err) {
    console.warn(`Failed to load ${path}: ${err.message}`)
    return { _path: path, _error: err.message }
  }
}

export function loadIgnoreFile(watchDir) {
  const path = join(watchDir, IGNORE_FILE)
  if (!existsSync(path)) return { path: null, patterns: [] }
  try {
    const patterns = readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .map(l => l.trimEnd())
      .filter(l => l.trim() && !l.trimStart().startsWith('#'))
    return { path, patterns }
  } catch (err) {
    console.warn(`Failed to load ${path}: ${err.message}`)
    return { path, patterns: [] }
  }
}

/** Per-watch-dir data directory under ~/.underrow, outside the watched tree. */
export function defaultDataDir(watchDir) {
  const slug = watchDir.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(-48) || 'root'
  const hash = crypto.createHash('sha1').update(watchDir).digest('hex').slice(0, 10)
  return join(homedir(), '.underrow', 'data', `${slug}__${hash}`)
}

/** Path relative to the watched dir, with forward slashes on every platform. */
export function toRelPath(watchDir, absPath) {
  return relative(watchDir, absPath).split(sep).join('/')
}

/**
 * Builds isIgnored(absPath, isDirectory) from gitignore-style patterns.
 * Patterns are matched against the path relative to watchDir. Anything
 * outside watchDir, and the data dir itself, is ignored.
 */
export function makeIgnoreMatcher(watchDir, patterns, { dataDir } = {}) {
  const ig = ignore().add(patterns)
  const dataAbs = dataDir ? resolve(dataDir) : null
  return function isIgnored(absPath, isDirectory = false) {
    const abs = resolve(absPath)
    if (dataAbs && (abs === dataAbs || abs.startsWith(dataAbs + sep))) return true
    const rel = toRelPath(watchDir, abs)
    if (!rel) return false // the watched dir itself
    if (rel.startsWith('..') || isAbsolute(rel)) return true
    return ig.ignores(isDirectory ? rel + '/' : rel)
  }
}

export function buildIndexerOptions({ watchDir, dataDir, cliExt = [], probeOverride }) {
  const cfg = loadConfig(watchDir)
  const ignoreFile = loadIgnoreFile(watchDir)
  const cfgExt = Array.isArray(cfg.extensions) ? cfg.extensions.map(normalizeExt).filter(Boolean) : []

  // Extensions read as plain text without probing. Document formats
  // (pdf, docx, ...) are always handled by their extractor.
  const extensions = new Set([...DEFAULT_TEXT_EXTENSIONS, ...cfgExt, ...cliExt])
  for (const ext of DOCUMENT_EXTENSIONS) extensions.delete(ext)

  const ignorePatterns = [
    ...DEFAULT_IGNORE,
    ...(Array.isArray(cfg.ignore) ? cfg.ignore : []),
    ...ignoreFile.patterns,
  ]

  let probe = cfg.probe !== false && cfg.probeExtensionless !== false
  if (probeOverride === true) probe = true
  if (probeOverride === false) probe = false

  const mb = n => (Number.isFinite(Number(n)) && Number(n) > 0 ? Math.round(Number(n) * 1024 * 1024) : undefined)
  const limits = {
    ...DEFAULT_LIMITS,
    ...(mb(cfg.maxTextMB) ? { maxTextBytes: mb(cfg.maxTextMB) } : {}),
    ...(mb(cfg.maxDocMB) ? { maxDocBytes: mb(cfg.maxDocMB) } : {}),
  }

  return {
    watchDir,
    extensions,
    probe,
    limits,
    ignorePatterns,
    isIgnored: makeIgnoreMatcher(watchDir, ignorePatterns, { dataDir }),
    configPath: cfg._path,
    ignorePath: ignoreFile.path,
    userIgnoreCount: ignoreFile.patterns.length + (Array.isArray(cfg.ignore) ? cfg.ignore.length : 0),
    model: typeof cfg.model === 'string' ? cfg.model : undefined,
    embedder: typeof cfg.embedder === 'string' ? cfg.embedder : undefined,
  }
}
