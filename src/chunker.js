/**
 * Splits a document into chunks for embedding.
 *
 * Blank-line-separated blocks are packed into chunks of about `targetSize`
 * characters. A block longer than `maxSize` is split on lines, then
 * sentences, then whitespace. In Markdown mode a heading starts a new chunk
 * and every chunk carries its heading trail ("Guide > Install").
 */

// Bump when chunking changes in a way that should force a re-index.
export const CHUNKER_VERSION = 2

const DEFAULTS = { targetSize: 1200, maxSize: 1800, overlap: 150 }

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const FENCE_RE = /^\s*(```|~~~)/

function splitLong(text, maxSize) {
  if (text.length <= maxSize) return [text]
  const out = []
  let current = ''
  const push = part => {
    if (current && current.length + part.length > maxSize) {
      out.push(current)
      current = ''
    }
    current += part
  }
  // Sentence-ish units, keeping their trailing whitespace.
  const units = text.match(/[^.!?\n]+[.!?]*[\s]*|[.!?\n]+\s*/g) || [text]
  for (const unit of units) {
    if (unit.length <= maxSize) {
      push(unit)
      continue
    }
    // A single run with no sentence breaks: cut at whitespace, else hard cut.
    let rest = unit
    while (rest.length > maxSize) {
      let cut = rest.lastIndexOf(' ', maxSize)
      if (cut < maxSize / 2) cut = maxSize
      push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    if (rest) push(rest)
  }
  if (current) out.push(current)
  return out.map(s => s.trim()).filter(Boolean)
}

// An oversized block (a long code listing, a table): regroup its lines into
// pieces of about targetSize, keeping single newlines between lines.
function splitBlock(lines, targetSize, maxSize) {
  const out = []
  let current = ''
  for (const line of lines) {
    for (const part of splitLong(line, maxSize)) {
      if (current && current.length + part.length + 1 > targetSize) {
        out.push(current)
        current = ''
      }
      current += (current ? '\n' : '') + part
    }
  }
  if (current.trim()) out.push(current)
  return out
}

function tail(text, overlap) {
  if (!overlap || text.length <= overlap) return ''
  const slice = text.slice(-overlap)
  const space = slice.indexOf(' ')
  return space === -1 ? '' : slice.slice(space + 1).trim()
}

export function chunkDocument(text, options = {}) {
  const { targetSize, maxSize, overlap } = { ...DEFAULTS, ...options }
  const markdown = !!options.markdown
  const lines = text.split(/\r?\n/)

  // 1. Sections: runs of lines under one heading trail.
  const sections = []
  const trail = []
  let section = { heading: '', blocks: [] }
  let block = null
  let inFence = false

  const endBlock = () => {
    if (block && block.lines.some(l => l.trim())) section.blocks.push(block)
    block = null
  }
  const endSection = () => {
    endBlock()
    if (section.blocks.length) sections.push(section)
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (markdown && FENCE_RE.test(line)) inFence = !inFence
    const h = markdown && !inFence ? HEADING_RE.exec(line) : null
    if (h) {
      endSection()
      const level = h[1].length
      trail.length = level - 1
      trail[level - 1] = h[2]
      section = { heading: trail.filter(Boolean).join(' > '), blocks: [] }
      block = { startLine: i + 1, lines: [line] }
      continue
    }
    if (!line.trim() && !inFence) {
      endBlock()
      continue
    }
    if (!block) block = { startLine: i + 1, lines: [] }
    block.lines.push(line)
  }
  endSection()

  // 2. Pack blocks into chunks, section by section.
  const chunks = []
  for (const sec of sections) {
    let current = null
    const flush = () => {
      if (current && current.text.trim()) chunks.push(current)
      current = null
    }
    for (const b of sec.blocks) {
      const blockText = b.lines.join('\n').trimEnd()
      const pieces = blockText.length > maxSize
        ? splitBlock(b.lines, targetSize, maxSize)
        : [blockText]
      for (const piece of pieces) {
        if (current && current.text.length + piece.length + 2 > targetSize) {
          const carry = tail(current.text, overlap)
          flush()
          current = { heading: sec.heading, startLine: b.startLine, text: carry ? carry + '\n\n' + piece : piece }
          continue
        }
        if (!current) current = { heading: sec.heading, startLine: b.startLine, text: piece }
        else current.text += '\n\n' + piece
      }
    }
    flush()
  }
  return chunks
}

/** Back-compat helper: just the chunk texts. */
export function chunkText(text, options = {}) {
  return chunkDocument(text, options).map(c => c.text)
}
