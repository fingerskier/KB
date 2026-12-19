/**
 * Turns a file into text.
 *
 * extractFile(path, options) resolves to
 *   { kind, text, markdown }   kind: text | html | notebook | pdf | docx | ...
 * or null when the file is not something we index (binary, too large,
 * unknown extension with probing off).
 *
 * Office formats are unzipped with fflate and read straight from their XML;
 * headings become Markdown headings so the chunker can use them.
 */

import { readFile, stat } from 'fs/promises'
import { basename } from 'path'
import { unzipSync, strFromU8 } from 'fflate'

export const TEXT_EXTENSIONS = [
  // prose and docs
  '.txt', '.text', '.md', '.markdown', '.mdx', '.rst', '.adoc', '.asciidoc', '.org', '.tex', '.bib',
  // data and config
  '.json', '.jsonl', '.ndjson', '.json5', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
  '.properties', '.csv', '.tsv', '.xml', '.svg', '.plist', '.env', '.editorconfig',
  // web
  '.css', '.scss', '.sass', '.less', '.vue', '.svelte', '.astro',
  // code
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.py', '.pyi', '.rb', '.go', '.rs',
  '.java', '.kt', '.kts', '.scala', '.groovy', '.gradle', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp',
  '.cs', '.fs', '.vb', '.swift', '.m', '.mm', '.php', '.pl', '.pm', '.lua', '.r', '.jl', '.dart',
  '.ex', '.exs', '.erl', '.hs', '.ml', '.clj', '.cljs', '.lisp', '.el', '.zig', '.nim', '.sol',
  '.gd', '.gdshader', '.glsl', '.proto', '.graphql', '.gql', '.sql', '.tf', '.hcl', '.nix',
  // shell and build
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd', '.makefile', '.mk', '.cmake',
  '.dockerfile', '.gitignore', '.gitattributes', '.diff', '.patch',
  // subtitles and misc
  '.srt', '.vtt', '.fax',
]

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx'])
const HTML_EXTENSIONS = new Set(['.html', '.htm', '.xhtml'])

const ZIP_KINDS = {
  '.docx': 'docx', '.docm': 'docx', '.dotx': 'docx',
  '.pptx': 'pptx', '.pptm': 'pptx', '.ppsx': 'pptx',
  '.xlsx': 'xlsx', '.xlsm': 'xlsx',
  '.odt': 'odf', '.ods': 'odf', '.odp': 'odf',
  '.epub': 'epub',
}

export const DOCUMENT_EXTENSIONS = [...Object.keys(ZIP_KINDS), '.pdf', '.rtf', '.ipynb', ...HTML_EXTENSIONS]

// Never worth opening: skip without reading.
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.ico', '.tif', '.tiff', '.heic', '.avif', '.psd',
  '.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.mp4', '.mkv', '.mov', '.avi', '.webm', '.wmv',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.7z', '.rar', '.tar', '.jar', '.war', '.apk', '.iso', '.dmg',
  '.exe', '.dll', '.so', '.dylib', '.o', '.a', '.lib', '.obj', '.class', '.pyc', '.wasm', '.node', '.bin',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.sqlite', '.sqlite3', '.db', '.mdb', '.index', '.onnx', '.pt', '.safetensors', '.gguf', '.parquet',
  '.doc', '.xls', '.ppt', // legacy binary Office: not supported
])

export const DEFAULT_LIMITS = {
  maxTextBytes: 2 * 1024 * 1024,    // plain text, code
  maxDocBytes: 64 * 1024 * 1024,    // pdf / office containers
  maxExtractedChars: 4_000_000,     // text kept from one document
}

export function fileExt(filePath) {
  const name = basename(filePath).toLowerCase()
  const dot = name.lastIndexOf('.')
  if (dot < 0) return ''
  // Dotfiles such as ".gitignore" count as their own extension.
  return name.slice(dot)
}

/**
 * Cheap decision from the name alone:
 * 'document' | 'text' | 'probe' | null (skip).
 */
export function classify(filePath, { extensions, probe = true } = {}) {
  const ext = fileExt(filePath)
  if (ext === '.pdf' || ext === '.rtf' || ext === '.ipynb' || ZIP_KINDS[ext] || HTML_EXTENSIONS.has(ext)) return 'document'
  if (extensions ? extensions.has(ext) : TEXT_EXTENSIONS.includes(ext)) return 'text'
  if (BINARY_EXTENSIONS.has(ext)) return null
  return probe ? 'probe' : null
}

// ------------------------------------------------------------ text

const utf8Fatal = new TextDecoder('utf-8', { fatal: true })

/** Decodes a buffer as text, or returns null if it looks binary. */
export function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2))
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2))
  const sample = buf.subarray(0, 8192)
  if (sample.includes(0)) {
    // BOM-less UTF-16 (common from Windows redirects): NULs in every other byte.
    let odd = 0, even = 0
    for (let i = 0; i < sample.length; i++) if (sample[i] === 0) (i % 2 ? odd++ : even++)
    const half = sample.length / 2
    if (odd > half * 0.6 && even < half * 0.1) return new TextDecoder('utf-16le').decode(buf)
    if (even > half * 0.6 && odd < half * 0.1) return new TextDecoder('utf-16be').decode(buf)
    return null
  }
  try {
    const text = utf8Fatal.decode(buf)
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  } catch {
    return null
  }
}

// ------------------------------------------------------------ xml / html helpers

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      try { return String.fromCodePoint(code) } catch { return '' }
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })
}

// Line-by-line so a long run of spaces cannot cause regex backtracking.
// keepLines leaves blank lines alone so line numbers still match the file.
function tidy(text, { keepLines = false } = {}) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(l => l.trimEnd())
  if (keepLines) return lines.join('\n').trimEnd()
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Removes every <tag ...>...</tag> block (and <!-- --> when tag is '!--')
 * in one pass. An unclosed block swallows the rest of the input.
 */
function removeBlocks(html, tag) {
  const open = tag === '!--' ? '<!--' : '<' + tag
  const close = tag === '!--' ? '-->' : '</' + tag
  const lower = html.toLowerCase()
  let out = ''
  let pos = 0
  while (true) {
    const start = lower.indexOf(open, pos)
    if (start === -1) return out + html.slice(pos)
    // "<script" must be the whole tag name, not a prefix of another.
    if (tag !== '!--' && /[a-z0-9-]/.test(lower[start + open.length] || '')) {
      out += html.slice(pos, start + open.length)
      pos = start + open.length
      continue
    }
    out += html.slice(pos, start)
    const end = lower.indexOf(close, start + open.length)
    if (end === -1) return out
    const gt = tag === '!--' ? end + 2 : lower.indexOf('>', end)
    if (gt === -1) return out
    pos = gt + 1
  }
}

function stripTags(xml) {
  return decodeEntities(xml.replace(/<[^>]*>/g, ''))
}

export function htmlToText(html) {
  let s = html
  for (const tag of ['!--', 'script', 'style', 'noscript', 'template', 'svg']) s = removeBlocks(s, tag)
  // Open and close tags are replaced separately: no pairing, no backtracking.
  s = s
    .replace(/<title\b[^>]*>/gi, '\n\n# ')
    .replace(/<h([1-6])\b[^>]*>/gi, (m, n) => `\n\n${'#'.repeat(Number(n))} `)
    .replace(/<\/(title|h[1-6])\s*>/gi, '\n\n')
  s = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(td|th)\s*>/gi, '\t')
    .replace(/<\/(p|div|section|article|li|tr|table|ul|ol|pre|blockquote|dd|dt|header|footer)\s*>/gi, '\n\n')
    .replace(/<li\b[^>]*>/gi, '- ')
  // Collapse runs of spaces that came from markup indentation, keep newlines.
  return tidy(stripTags(s).replace(/[ \t]{2,}/g, ' ').replace(/\n[ \t]+/g, '\n'))
}

// ------------------------------------------------------------ zip containers

// Decompression budget for one container, against zip bombs.
const MAX_ENTRY_BYTES = 128 * 1024 * 1024
const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const MAX_ENTRIES = 5000
// One XML fragment (a row, a paragraph) larger than this is not parsed.
const MAX_FRAGMENT_CHARS = 2_000_000

function unzip(buf, wanted) {
  let total = 0
  let count = 0
  return unzipSync(buf, {
    filter: f => {
      if (!wanted(f.name) || f.originalSize > MAX_ENTRY_BYTES) return false
      if (count >= MAX_ENTRIES || total + f.originalSize > MAX_TOTAL_BYTES) return false
      count++
      total += f.originalSize
      return true
    },
  })
}

const byNumber = (a, b) => (parseInt(a.match(/(\d+)\.\w+$/)?.[1] ?? '0', 10) - parseInt(b.match(/(\d+)\.\w+$/)?.[1] ?? '0', 10))

function wordParagraphs(xml) {
  const out = []
  for (const p of xml.split(/<\/w:p>/)) {
    const style = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(p)?.[1] || ''
    let text = ''
    const re = /<w:t\b[^>]*>([^<]*)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>/g
    let m
    while ((m = re.exec(p))) {
      if (m[1] !== undefined) text += m[1]
      else if (m[0].startsWith('<w:tab')) text += '\t'
      else text += '\n'
    }
    text = decodeEntities(text).trim()
    if (!text) continue
    const h = /^(?:heading|berschrift|titre)\s*([1-6])$/i.exec(style.replace(/^\W+/, ''))
    if (h) out.push(`${'#'.repeat(Number(h[1]))} ${text.replace(/\s+/g, ' ')}`)
    else if (/^title$/i.test(style)) out.push(`# ${text.replace(/\s+/g, ' ')}`)
    else out.push(text)
  }
  return out
}

function extractDocx(buf) {
  const files = unzip(buf, n => /^word\/(document|footnotes|endnotes|comments)\.xml$/.test(n))
  const main = files['word/document.xml']
  if (!main) return ''
  const parts = [wordParagraphs(strFromU8(main)).join('\n\n')]
  for (const [name, label] of [['word/footnotes.xml', 'Footnotes'], ['word/endnotes.xml', 'Endnotes'], ['word/comments.xml', 'Comments']]) {
    if (!files[name]) continue
    const paras = wordParagraphs(strFromU8(files[name]))
    if (paras.length) parts.push(`## ${label}\n\n${paras.join('\n\n')}`)
  }
  return parts.join('\n\n')
}

function drawingParagraphs(xml) {
  const out = []
  for (const p of xml.split(/<\/a:p>/)) {
    let text = ''
    const re = /<a:t>([^<]*)<\/a:t>|<a:br\b[^>]*\/>/g
    let m
    while ((m = re.exec(p))) text += m[1] !== undefined ? m[1] : '\n'
    text = decodeEntities(text).trim()
    if (text) out.push(text)
  }
  return out
}

function extractPptx(buf) {
  const files = unzip(buf, n => /^ppt\/(slides\/slide\d+\.xml|notesSlides\/notesSlide\d+\.xml|slides\/_rels\/slide\d+\.xml\.rels)$/.test(n))
  const slides = Object.keys(files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber)
  const parts = []
  for (const name of slides) {
    const num = name.match(/(\d+)\.xml$/)[1]
    const lines = drawingParagraphs(strFromU8(files[name]))
    // The slide's relationship file names its notes slide, if it has one.
    const rels = files[`ppt/slides/_rels/slide${num}.xml.rels`]
    const notesTarget = rels && /Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/.exec(strFromU8(rels))?.[1]
    const notesFile = notesTarget && files[`ppt/notesSlides/${notesTarget}`]
    if (notesFile) {
      // Drop the lone slide-number placeholder that every notes page carries.
      const notes = drawingParagraphs(strFromU8(notesFile)).filter(t => !/^\d+$/.test(t))
      if (notes.length) lines.push('Notes: ' + notes.join('\n'))
    }
    if (lines.length) parts.push(`## Slide ${num}\n\n${lines.join('\n')}`)
  }
  return parts.join('\n\n')
}

function extractXlsx(buf, maxChars = DEFAULT_LIMITS.maxExtractedChars) {
  const files = unzip(buf, n => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(n))
  const shared = []
  if (files['xl/sharedStrings.xml']) {
    for (const si of strFromU8(files['xl/sharedStrings.xml']).split(/<\/si>/)) {
      if (!si.includes('<si')) continue
      // Skip phonetic runs (<rPh>), keep plain and rich-text runs.
      const body = si.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
      let text = ''
      for (const m of body.matchAll(/<t\b[^>]*>([^<]*)<\/t>/g)) text += m[1]
      shared.push(decodeEntities(text))
    }
  }

  const targets = {}
  if (files['xl/_rels/workbook.xml.rels']) {
    for (const m of strFromU8(files['xl/_rels/workbook.xml.rels']).matchAll(/<Relationship\b[^>]*>/g)) {
      const id = /\bId="([^"]+)"/.exec(m[0])?.[1]
      const target = /\bTarget="([^"]+)"/.exec(m[0])?.[1]
      if (id && target) targets[id] = target.replace(/^\/?(xl\/)?/, 'xl/')
    }
  }
  const sheets = []
  if (files['xl/workbook.xml']) {
    for (const m of strFromU8(files['xl/workbook.xml']).matchAll(/<sheet\b[^>]*>/g)) {
      const name = decodeEntities(/\bname="([^"]*)"/.exec(m[0])?.[1] || '')
      const rid = /\br:id="([^"]+)"/.exec(m[0])?.[1]
      if (rid && targets[rid]) sheets.push({ name, file: targets[rid] })
    }
  }
  if (!sheets.length) {
    for (const n of Object.keys(files).filter(n => n.startsWith('xl/worksheets/')).sort(byNumber)) {
      sheets.push({ name: basename(n, '.xml'), file: n })
    }
  }

  const parts = []
  let budget = maxChars // shared strings can repeat: stop once enough is kept
  for (const sheet of sheets) {
    const data = files[sheet.file]
    if (!data || budget <= 0) continue
    const rows = []
    for (const row of strFromU8(data).split(/<\/row>/)) {
      if (budget <= 0) break
      if (row.length > MAX_FRAGMENT_CHARS) continue
      const cells = []
      for (const m of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const body = m[2]
        if (body === undefined) continue
        const type = /\bt="([^"]+)"/.exec(m[1])?.[1]
        let value
        if (type === 'inlineStr') {
          value = [...body.matchAll(/<t\b[^>]*>([^<]*)<\/t>/g)].map(t => t[1]).join('')
        } else {
          value = /<v\b[^>]*>([^<]*)<\/v>/.exec(body)?.[1]
          if (value === undefined) continue
          if (type === 's') value = shared[Number(value)] ?? ''
          else if (type === 'b') value = value === '1' ? 'TRUE' : 'FALSE'
        }
        value = decodeEntities(String(value)).replace(/\s+/g, ' ').trim()
        if (value) cells.push(value)
      }
      if (cells.length) {
        const line = cells.join('\t')
        budget -= line.length + 1
        rows.push(line)
      }
    }
    if (rows.length) parts.push(`## Sheet: ${sheet.name}\n\n${rows.join('\n')}`)
  }
  return parts.join('\n\n')
}

function extractOdf(buf) {
  const files = unzip(buf, n => n === 'content.xml')
  if (!files['content.xml']) return ''
  let xml = strFromU8(files['content.xml'])
  const bodyAt = xml.indexOf('<office:body>')
  if (bodyAt !== -1) xml = xml.slice(bodyAt)
  xml = xml
    .replace(/<text:h\b[^>]*text:outline-level="(\d)"[^>]*>/g, (m, n) => `\n\n${'#'.repeat(Math.min(6, Number(n)))} `)
    .replace(/<table:table\b[^>]*table:name="([^"]*)"[^>]*>/g, (m, n) => `\n\n## Sheet: ${n}\n\n`)
    .replace(/<draw:page\b[^>]*draw:name="([^"]*)"[^>]*>/g, (m, n) => `\n\n## ${n}\n\n`)
    .replace(/<text:tab\b[^>]*\/>/g, '\t')
    .replace(/<text:s\b[^>]*\/>/g, ' ')
    .replace(/<text:line-break\b[^>]*\/>/g, '\n')
    .replace(/<\/table:table-cell>/g, '\t')
    .replace(/<\/table:table-row>/g, '\n')
    .replace(/<\/text:(p|h)>/g, m => (m.endsWith('h>') ? '\n\n' : '\n'))
  return stripTags(xml).replace(/\t{2,}/g, '\t')
}

function extractEpub(buf) {
  const files = unzip(buf, n => /\.(opf|x?html?)$/i.test(n))
  const names = Object.keys(files)
  let order = names.filter(n => /\.x?html?$/i.test(n)).sort()
  const opfName = names.find(n => /\.opf$/i.test(n))
  if (opfName) {
    const opf = strFromU8(files[opfName])
    const base = opfName.includes('/') ? opfName.slice(0, opfName.lastIndexOf('/') + 1) : ''
    const hrefs = {}
    for (const m of opf.matchAll(/<item\b[^>]*>/g)) {
      const id = /\bid="([^"]+)"/.exec(m[0])?.[1]
      const href = /\bhref="([^"]+)"/.exec(m[0])?.[1]
      if (id && href) hrefs[id] = base + decodeURIComponent(href)
    }
    const spine = [...opf.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"/g)].map(m => hrefs[m[1]]).filter(n => n && files[n])
    if (spine.length) order = spine
  }
  return order.map(n => htmlToText(strFromU8(files[n]))).filter(Boolean).join('\n\n')
}

// ------------------------------------------------------------ other documents

async function extractPdf(buf) {
  const { getDocumentProxy, extractText } = await import('unpdf')
  const pdf = await getDocumentProxy(new Uint8Array(buf))
  try {
    const { text } = await extractText(pdf, { mergePages: false })
    const pages = Array.isArray(text) ? text : [text]
    return pages
      .map((t, i) => (t && t.trim() ? `## Page ${i + 1}\n\n${t.trim()}` : ''))
      .filter(Boolean)
      .join('\n\n')
  } finally {
    await pdf.destroy?.()
  }
}

export function rtfToText(rtf) {
  let out = ''
  const stack = []
  let skip = false
  let i = 0
  const SKIP_DESTINATIONS = /^(fonttbl|colortbl|stylesheet|info|pict|header|footer|themedata|datastore|generator|listtable|listoverridetable|rsidtbl|latentstyles|xmlnstbl|filetbl|object|fldinst)$/
  while (i < rtf.length) {
    const c = rtf[i]
    if (c === '{') { stack.push(skip); i++; continue }
    if (c === '}') { skip = stack.pop() ?? false; i++; continue }
    if (c === '\\') {
      const next = rtf[i + 1]
      if (next === '\\' || next === '{' || next === '}') { if (!skip) out += next; i += 2; continue }
      if (next === '*') { skip = true; i += 2; continue }
      if (next === "'") {
        if (!skip) out += String.fromCharCode(parseInt(rtf.slice(i + 2, i + 4), 16) || 32)
        i += 4
        continue
      }
      if (next === '~') { if (!skip) out += ' '; i += 2; continue }
      const m = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i, i + 40))
      if (!m) { i += 2; continue }
      i += m[0].length
      const word = m[1]
      if (SKIP_DESTINATIONS.test(word)) { skip = true; continue }
      if (skip) continue
      if (word === 'par' || word === 'line' || word === 'row' || word === 'sect' || word === 'page') out += '\n'
      else if (word === 'tab' || word === 'cell') out += '\t'
      else if (word === 'u' && m[2]) {
        let code = Number(m[2])
        if (code < 0) code += 65536
        out += String.fromCharCode(code)
        // \uN is followed by one fallback character to drop.
        if (rtf[i] === '\\' && rtf[i + 1] === "'") i += 4
        else if (rtf[i] && !'\\{}'.includes(rtf[i])) i++
      }
      continue
    }
    if (!skip && c !== '\r' && c !== '\n') out += c
    i++
  }
  return out
}

function extractNotebook(text) {
  const nb = JSON.parse(text)
  const lang = nb.metadata?.kernelspec?.language || nb.metadata?.language_info?.name || ''
  const parts = []
  for (const cell of nb.cells || []) {
    const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source ?? '')
    if (!src.trim()) continue
    parts.push(cell.cell_type === 'code' ? '```' + lang + '\n' + src.trimEnd() + '\n```' : src)
  }
  return parts.join('\n\n')
}

// ------------------------------------------------------------ entry point

/** Largest file of this kind we will read. Only containers get the big limit. */
export function sizeLimit(filePath, type, limits = DEFAULT_LIMITS) {
  const ext = fileExt(filePath)
  const container = type === 'document' && (ext === '.pdf' || !!ZIP_KINDS[ext])
  return container ? limits.maxDocBytes : limits.maxTextBytes
}

export async function extractFile(filePath, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options.limits }
  const type = classify(filePath, options)
  if (!type) return null

  const size = options.size ?? (await stat(filePath)).size
  if (size === 0) return null
  if (size > sizeLimit(filePath, type, limits)) return null

  const ext = fileExt(filePath)
  const buf = await readFile(filePath)
  let kind = 'text'
  let text
  let markdown = MARKDOWN_EXTENSIONS.has(ext)

  if (type === 'document') {
    markdown = true
    if (ext === '.pdf') { kind = 'pdf'; text = await extractPdf(buf) }
    else if (ZIP_KINDS[ext]) {
      kind = ZIP_KINDS[ext]
      const fn = { docx: extractDocx, pptx: extractPptx, xlsx: extractXlsx, odf: extractOdf, epub: extractEpub }[kind]
      text = fn(buf, limits.maxExtractedChars)
      if (kind === 'odf') kind = ext.slice(1)
    } else {
      const decoded = decodeText(buf)
      if (decoded === null) return null
      if (ext === '.rtf') { kind = 'rtf'; text = rtfToText(decoded); markdown = false }
      else if (ext === '.ipynb') { kind = 'notebook'; text = extractNotebook(decoded) }
      else { kind = 'html'; text = htmlToText(decoded) }
    }
  } else {
    text = decodeText(buf)
    if (text === null) return null
  }

  // Plain text keeps its line structure so reported line numbers are real.
  text = tidy(text, { keepLines: kind === 'text' })
  if (!text.trim()) return null
  if (text.length > limits.maxExtractedChars) text = text.slice(0, limits.maxExtractedChars)
  return { kind, text, markdown }
}
