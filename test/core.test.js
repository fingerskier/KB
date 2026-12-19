import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, symlinkSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { chunkDocument } from '../src/chunker.js'
import { extractFile, classify, decodeText, htmlToText, rtfToText } from '../src/extract.js'
import { Store, ftsQuery } from '../src/store.js'
import { initEmbedder } from '../src/embedder.js'
import { buildIndexerOptions, makeIgnoreMatcher, defaultDataDir, DEFAULT_IGNORE } from '../src/config.js'
import { processFile, startWatcher, pruneIndex } from '../src/watcher.js'
import { createServer } from '../src/server.js'
import { makeDocx, makeXlsx, makePptx, makeOdt, makeEpub, makePdf } from './fixtures.js'

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'underrow-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function write(dir, rel, data) {
  const path = join(dir, rel)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, data)
  return path
}

// ------------------------------------------------------------ chunker

test('chunker: markdown headings start chunks and form a trail', () => {
  const md = '# Guide\n\nIntro text.\n\n## Install\n\nRun the installer.\n\n```\n# not a heading\n```\n\n## Usage\n\nCall it.'
  const chunks = chunkDocument(md, { markdown: true })
  assert.deepEqual(chunks.map(c => c.heading), ['Guide', 'Guide > Install', 'Guide > Usage'])
  assert.equal(chunks[1].startLine, 5)
  assert.match(chunks[1].text, /# not a heading/)
})

test('chunker: "#" lines are not headings outside markdown', () => {
  const chunks = chunkDocument('# a shell comment\necho hi\n\n# another\necho bye', { markdown: false })
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].heading, '')
})

test('chunker: a very long line is split, nothing exceeds maxSize', () => {
  const sentence = 'The quick brown fox jumps over the lazy dog. '
  const chunks = chunkDocument(sentence.repeat(300), { targetSize: 500, maxSize: 800, overlap: 50 })
  assert.ok(chunks.length > 10)
  for (const c of chunks) assert.ok(c.text.length <= 800 + 60, `chunk of ${c.text.length} chars`)
  assert.ok(chunkDocument('x'.repeat(5000), { targetSize: 500, maxSize: 800 }).every(c => c.text.length <= 800))
})

test('chunker: long code block keeps single newlines between lines', () => {
  const code = Array.from({ length: 200 }, (_, i) => `const value${i} = compute(${i})`).join('\n')
  const chunks = chunkDocument(code, { targetSize: 400, maxSize: 600, overlap: 0 })
  assert.ok(chunks.length > 5)
  assert.ok(!chunks[0].text.includes('\n\n'))
  assert.equal(chunks.map(c => c.text).join('\n'), code)
})

// ------------------------------------------------------------ extractors

test('extract: docx with headings', async t => {
  const dir = tmp(t)
  const doc = await extractFile(write(dir, 'report.docx', makeDocx()))
  assert.equal(doc.kind, 'docx')
  assert.match(doc.text, /^# Quarterly Report/)
  assert.match(doc.text, /Revenue grew in the northern region & beyond\./)
  assert.match(doc.text, /## Risks/)
  assert.match(doc.text, /Supplier delays\tremain likely\./)
})

test('extract: xlsx shared, numeric and inline cells', async t => {
  const dir = tmp(t)
  const doc = await extractFile(write(dir, 'budget.xlsx', makeXlsx()))
  assert.equal(doc.kind, 'xlsx')
  assert.match(doc.text, /## Sheet: Budget 2026/)
  assert.match(doc.text, /Item\tCost/)
  assert.match(doc.text, /Travel expenses\t1250\.5\tapproved/)
})

test('extract: pptx slides in order with notes', async t => {
  const dir = tmp(t)
  const doc = await extractFile(write(dir, 'deck.pptx', makePptx()))
  assert.equal(doc.kind, 'pptx')
  assert.ok(doc.text.indexOf('## Slide 1') < doc.text.indexOf('## Slide 2'))
  assert.match(doc.text, /Launch in October/)
  assert.match(doc.text, /Notes: Mention the beta testers$/)
})

test('extract: odt and epub', async t => {
  const dir = tmp(t)
  const odt = await extractFile(write(dir, 'minutes.odt', makeOdt()))
  assert.equal(odt.kind, 'odt')
  assert.match(odt.text, /# Meeting minutes/)
  assert.match(odt.text, /The committee approved the proposal\./)
  const epub = await extractFile(write(dir, 'book.epub', makeEpub()))
  assert.equal(epub.kind, 'epub')
  assert.ok(epub.text.indexOf('Chapter One') < epub.text.indexOf('Chapter Two'), 'spine order')
  assert.match(epub.text, /It ended at dusk\./)
})

test('extract: pdf', async t => {
  const dir = tmp(t)
  const doc = await extractFile(write(dir, 'memo.pdf', makePdf('Invoice total is due Friday')))
  assert.equal(doc.kind, 'pdf')
  assert.match(doc.text, /## Page 1/)
  assert.match(doc.text, /Invoice total is due Friday/)
})

test('extract: html, rtf and notebook', async t => {
  assert.equal(
    htmlToText('<html><head><style>p{}</style></head><body><h2>Title</h2><p>One &amp; two</p><script>x()</script></body></html>'),
    '## Title\n\nOne & two',
  )
  assert.equal(
    rtfToText('{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\f0 Hello \\b world\\b0\\par caf\\\'e9 \\u8364?}').trim(),
    'Hello world\ncafé €',
  )
  const dir = tmp(t)
  const nb = { metadata: { kernelspec: { language: 'python' } }, cells: [
    { cell_type: 'markdown', source: ['# Analysis\n', 'Notes here'] },
    { cell_type: 'code', source: 'print(1)', outputs: [{ text: 'SECRET OUTPUT' }] },
  ] }
  const doc = await extractFile(write(dir, 'a.ipynb', JSON.stringify(nb)))
  assert.equal(doc.kind, 'notebook')
  assert.match(doc.text, /# Analysis/)
  assert.match(doc.text, /```python\nprint\(1\)\n```/)
  assert.doesNotMatch(doc.text, /SECRET OUTPUT/)
})

test('extract: text decoding, probing and limits', async t => {
  const dir = tmp(t)
  assert.equal(decodeText(Buffer.from('\ufeffhi', 'utf16le')), 'hi')
  assert.equal(decodeText(Buffer.from('plain ascii log line\r\n', 'utf16le')), 'plain ascii log line\r\n')
  assert.equal(decodeText(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3])), null)

  assert.equal(classify('a/b/photo.PNG'), null)
  assert.equal(classify('notes.md'), 'text')
  assert.equal(classify('Makefile'), 'probe')
  assert.equal(classify('Makefile', { probe: false }), null)
  assert.equal(classify('old.doc'), null)
  assert.equal(classify('x.pdf', { probe: false }), 'document')

  const doc = await extractFile(write(dir, 'Makefile', 'all:\n\techo hi\n'))
  assert.equal(doc.kind, 'text')
  assert.equal(await extractFile(write(dir, 'blob.xyz', Buffer.from([1, 2, 0, 255, 254, 0, 9]))), null)
  assert.equal(await extractFile(write(dir, 'big.txt', 'a'.repeat(5000)), { limits: { maxTextBytes: 1000 } }), null)
  assert.equal(await extractFile(write(dir, 'empty.txt', '')), null)
})

// ------------------------------------------------------------ config / ignore

test('ignore: defaults, .kbignore and negation', t => {
  const dir = tmp(t)
  write(dir, '.kbignore', '# comment\ndrafts/\n*.bak\n!keep.log\n')
  write(dir, '.kbrc.json', JSON.stringify({ ignore: ['tmp/'], maxTextMB: 1 }))
  const opts = buildIndexerOptions({ watchDir: dir, dataDir: join(dir, 'idx') })
  const ig = rel => opts.isIgnored(join(dir, rel), false)
  const igDir = rel => opts.isIgnored(join(dir, rel), true)

  assert.equal(opts.userIgnoreCount, 4)
  assert.equal(opts.limits.maxTextBytes, 1024 * 1024)
  assert.ok(igDir('node_modules'))
  assert.ok(ig('sub/node_modules/x/index.js'))
  assert.ok(igDir('drafts'))
  assert.ok(ig('drafts/a.md'))
  assert.ok(ig('notes.bak'))
  assert.ok(ig('tmp/a.md'))
  assert.ok(ig('run.log'))
  assert.ok(!ig('keep.log'))
  assert.ok(ig('.env'))
  assert.ok(ig("data/vectors (omarchy's conflicted copy 2026-11-24).json"))
  assert.ok(igDir('idx'), 'data dir inside the watched tree')
  assert.ok(!ig('data/notes.md'), 'a folder named data is no longer ignored')
  assert.ok(!ig('notes.md'))
  assert.ok(!opts.isIgnored(dir, true), 'the watched dir itself')
  assert.ok(opts.isIgnored(join(dir, '..', 'elsewhere.md'), false))
  assert.ok(!defaultDataDir(dir).startsWith(dir))
})

// ------------------------------------------------------------ store

function vec(...values) {
  const v = new Float32Array(4)
  values.forEach((x, i) => { v[i] = x })
  const n = Math.hypot(...v)
  return v.map(x => x / n)
}

test('store: replace, search, remove, persistence', t => {
  const dir = tmp(t)
  let store = new Store(dir, { embedderId: 'test', dimensions: 4 })
  store.replaceFile('a.md', { mtime: 1, size: 10, hash: 'h1' }, [
    { text: 'alpha bravo', heading: 'One', startLine: 1 },
    { text: 'charlie delta', heading: 'Two', startLine: 5 },
  ], [vec(1, 0, 0, 0), vec(0, 1, 0, 0)])
  store.replaceFile('b/c.md', { mtime: 2, size: 20, hash: 'h2', kind: 'pdf' }, [
    { text: 'echo foxtrot running', heading: '', startLine: 1 },
  ], [vec(0, 0, 1, 0)])

  assert.equal(store.getStats().totalChunks, 3)
  assert.equal(store.vectorSearch(vec(0.1, 1, 0, 0), 1)[0].text, 'charlie delta')
  assert.deepEqual(store.keywordSearch('foxtrot').map(r => r.filePath), ['b/c.md'])
  assert.equal(store.keywordSearch('runs')[0].filePath, 'b/c.md', 'stemming')
  assert.equal(store.keywordSearch('c.md')[0].filePath, 'b/c.md', 'path is searchable')
  assert.deepEqual(store.keywordSearch('"unbalanced AND (').length, 0)

  // Replacing a file drops its old chunks everywhere.
  store.replaceFile('a.md', { mtime: 3, size: 11, hash: 'h3' }, [{ text: 'golf hotel' }], [vec(0, 0, 0, 1)])
  assert.equal(store.getStats().totalChunks, 2)
  assert.equal(store.keywordSearch('alpha').length, 0)
  assert.equal(store.vectorSearch(vec(1, 0, 0, 0), 5).length, 2)
  assert.equal(store.getFile('a.md').hash, 'h3')

  store.close()
  store = new Store(dir, { embedderId: 'test', dimensions: 4 })
  assert.equal(store.vectors.size, 2)
  assert.equal(store.vectorSearch(vec(0, 0, 0, 1), 1)[0].text, 'golf hotel')

  assert.equal(store.removeFile('a.md'), true)
  assert.equal(store.removeFile('a.md'), false)
  assert.deepEqual([...store.listIndexedFiles()], ['b/c.md'])
  assert.equal(store.keywordSearch('golf').length, 0)
  store.close()

  // A different embedder invalidates the index.
  store = new Store(dir, { embedderId: 'other', dimensions: 4 })
  assert.equal(store.rebuilt, true)
  assert.equal(store.getStats().totalFiles, 0)
  store.close()
})

test('store: failed write leaves the file as it was', t => {
  const store = new Store(':memory:', { embedderId: 'test', dimensions: 4 })
  t.after(() => store.close())
  store.replaceFile('a.md', { mtime: 1, size: 1, hash: 'h' }, [{ text: 'original' }], [vec(1, 0, 0, 0)])
  assert.throws(() => store.replaceFile('a.md', { mtime: 2, size: 2, hash: 'x' }, [{ text: 'new' }], [new Float32Array(3)]))
  assert.throws(() => store.replaceFile('a.md', { mtime: 2, size: 2, hash: 'x' }, [{ text: null }], [vec(1, 0, 0, 0)]))
  assert.equal(store.keywordSearch('original').length, 1)
  assert.equal(store.vectors.size, 1)
})

test('store: hybrid search fuses both rankings', t => {
  const store = new Store(':memory:', { embedderId: 'test', dimensions: 4 })
  t.after(() => store.close())
  store.replaceFile('v.md', { mtime: 1, size: 1, hash: 'a' }, [{ text: 'nothing in common' }], [vec(0.9, 0.1, 0, 0)])
  store.replaceFile('k.md', { mtime: 1, size: 1, hash: 'b' }, [{ text: 'the zebra crossing' }], [vec(0, 1, 0, 0)])
  store.replaceFile('both.md', { mtime: 1, size: 1, hash: 'c' }, [{ text: 'a zebra appears' }], [vec(1, 0, 0, 0)])
  const results = store.hybridSearch('zebra', vec(1, 0, 0, 0), 3)
  assert.equal(results[0].filePath, 'both.md')
  assert.ok(results[0].vectorScore !== null && results[0].keywordScore !== null)
  assert.equal(results.find(r => r.filePath === 'v.md').keywordScore, null)
  assert.equal(ftsQuery('Hello, "World" AND hello!'), '"hello" OR "world"')
  assert.equal(ftsQuery('how should I do this'), '"how" OR "should" OR "i" OR "do" OR "this"')
  assert.equal(ftsQuery('!!!'), '')
})

// ------------------------------------------------------------ indexing

test('processFile: indexes relative to watchDir, skips unchanged, re-embeds on change', async t => {
  const dir = tmp(t)
  const embedder = await initEmbedder({ provider: 'hash' })
  const store = new Store(':memory:', { embedderId: embedder.id, dimensions: embedder.dimensions })
  t.after(() => store.close())
  const opts = { ...buildIndexerOptions({ watchDir: dir }), quiet: true }

  const file = write(dir, 'sub/notes.md', '# Notes\n\nThe mitochondria is the powerhouse of the cell.')
  assert.equal(await processFile(file, store, embedder, opts), 'indexed')
  assert.deepEqual([...store.listIndexedFiles()], ['sub/notes.md'])
  assert.equal(await processFile(file, store, embedder, opts), 'unchanged')

  // Same content, new mtime: no re-embed.
  utimesSync(file, new Date(), new Date(Date.now() + 5000))
  assert.equal(await processFile(file, store, embedder, opts), 'touched')

  writeFileSync(file, '# Notes\n\nRibosomes build proteins.')
  utimesSync(file, new Date(), new Date(Date.now() + 10000))
  assert.equal(await processFile(file, store, embedder, opts), 'indexed')
  assert.equal(store.keywordSearch('mitochondria').length, 0)
  assert.equal(store.keywordSearch('ribosomes')[0].heading, 'Notes')

  // Ignored, binary and emptied files do not stay in the index.
  assert.equal(await processFile(write(dir, 'debug.log', 'log line'), store, embedder, opts), 'skipped')
  assert.equal(await processFile(write(dir, 'pic.png', 'not really a png'), store, embedder, opts), 'skipped')
  writeFileSync(file, '   \n')
  assert.equal(await processFile(file, store, embedder, opts), 'removed')
  assert.equal(store.getStats().totalFiles, 0)
})

test('watcher + server: end to end over a mixed directory', async t => {
  const dir = tmp(t)
  write(dir, 'notes/cooking.md', '# Cooking\n\nSimmer the onions slowly until golden.')
  write(dir, 'report.docx', makeDocx())
  write(dir, 'budget.xlsx', makeXlsx())
  write(dir, 'deck.pptx', makePptx())
  write(dir, 'memo.pdf', makePdf('Invoice total is due Friday'))
  write(dir, 'run.log', 'should never be indexed')
  write(dir, 'node_modules/pkg/readme.md', 'dependency docs')
  write(dir, 'private/secret.md', 'hidden by kbignore')
  write(dir, '.kbignore', 'private/\n')

  const embedder = await initEmbedder({ provider: 'hash' })
  const store = new Store(':memory:', { embedderId: embedder.id, dimensions: embedder.dimensions })
  // A file indexed in an earlier run that no longer exists.
  store.replaceFile('gone.md', { mtime: 1, size: 1, hash: 'x' }, [{ text: 'stale' }], [await embedder.embedQuery('stale')])

  const indexerOptions = { ...buildIndexerOptions({ watchDir: dir }), quiet: true }
  const indexer = startWatcher(dir, store, embedder, indexerOptions)
  const app = createServer(store, embedder, { watchDir: dir, indexer, indexerOptions })
  const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)) })
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await indexer.close()
    await new Promise(res => server.close(res))
    store.close()
  })

  await indexer.whenIdle()
  assert.deepEqual([...store.listIndexedFiles()], [
    '.kbignore', 'budget.xlsx', 'deck.pptx', 'memo.pdf', 'notes/cooking.md', 'report.docx',
  ])

  const get = async path => (await fetch(base + path)).json()
  const top = async q => (await get(`/api/search?q=${encodeURIComponent(q)}&k=3`)).results[0]?.filePath

  assert.equal(await top('onions golden'), 'notes/cooking.md')
  assert.equal(await top('northern region revenue'), 'report.docx')
  assert.equal(await top('travel expenses'), 'budget.xlsx')
  assert.equal(await top('beta testers'), 'deck.pptx')
  assert.equal(await top('invoice Friday'), 'memo.pdf')

  const stats = await get('/api/stats')
  assert.equal(stats.totalFiles, 6)
  assert.equal(stats.kinds.docx, 1)
  assert.equal(stats.indexing.state, 'idle')
  assert.equal(stats.semantic, false)

  // Legacy routes still answer.
  const fuzzy = await get('/api/search/fuzzy?q=onions')
  assert.equal(fuzzy.results[0].filePath, 'notes/cooking.md')
  const vector = await (await fetch(base + '/api/search/vector', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'simmer the onions slowly', k: 2 }),
  })).json()
  assert.equal(vector.results[0].filePath, 'notes/cooking.md')
  assert.equal((await fetch(base + '/api/search')).status, 400)

  const text = await get('/api/file/text?path=budget.xlsx')
  assert.match(text.text, /Travel expenses/)
  assert.equal((await fetch(base + '/api/file/text?path=' + encodeURIComponent('../outside.md'))).status, 404)
  assert.equal((await fetch(base + '/api/file/text?path=private/secret.md')).status, 404)

  // MCP
  const rpc = async body => fetch(base + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const init = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).json()
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  const tools = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()
  assert.deepEqual(tools.result.tools.map(x => x.name), ['search', 'read_document', 'list_files', 'stats'])
  const call = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search', arguments: { query: 'beta testers' } } })).json()
  assert.match(call.result.content[0].text, /^\[1\] deck\.pptx:/)
  const bad = await (await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_document', arguments: { path: '/etc/passwd' } } })).json()
  assert.equal(bad.result.isError, true)
  const cross = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' })
  assert.equal(cross.status, 403)

  // Live changes: add, then delete.
  const added = write(dir, 'late.txt', 'A late arrival about penguins.')
  await new Promise(r => setTimeout(r, 300))
  await indexer.whenIdle()
  assert.equal(await top('penguins'), 'late.txt')
  rmSync(added)
  for (let i = 0; i < 50 && store.getFile('late.txt'); i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(store.getFile('late.txt'), null)
})

// ------------------------------------------------------------ review regressions

test('chunker: split blocks report real line numbers, headings are capped', () => {
  const text = Array.from({ length: 600 }, (_, i) => `line ${i}`).join('\n')
  const lines = chunkDocument(text).map(c => c.startLine)
  assert.ok(lines.length >= 3)
  assert.deepEqual(lines, [...new Set(lines)].sort((a, b) => a - b), 'strictly increasing')
  const long = chunkDocument(`# ${'h'.repeat(5000)}\n\nbody`, { markdown: true })
  assert.ok(long.every(c => c.heading.length <= 160))
  assert.equal(chunkDocument('## Title ##\n\nbody', { markdown: true })[0].heading, 'Title')
})

test('extract: hostile input stays fast and bounded', async t => {
  const started = Date.now()
  htmlToText('<script '.repeat(100000) + '<h1>'.repeat(100000) + '<title>'.repeat(100000))
  chunkDocument('# x' + ' '.repeat(1000000) + 'y\n\n' + ' '.repeat(1000000), { markdown: true })
  const dir = tmp(t)
  await extractFile(write(dir, 'spaces.txt', 'a' + ' '.repeat(1500000) + 'b'))
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started}ms`)
  // Line numbers of plain text survive extraction.
  const doc = await extractFile(write(dir, 'gaps.txt', '\n\n\nfourth line\n\n\n\neighth line\n'))
  assert.deepEqual(chunkDocument(doc.text, { targetSize: 5, maxSize: 50, overlap: 0 }).map(c => c.startLine), [4, 8])
})

test('indexer: symlinks, failed extraction, vanished and re-rooted files', async t => {
  const dir = tmp(t)
  const outside = tmp(t)
  const embedder = await initEmbedder({ provider: 'hash' })
  const store = new Store(':memory:', { embedderId: embedder.id, dimensions: embedder.dimensions })
  t.after(() => store.close())
  const opts = { ...buildIndexerOptions({ watchDir: dir }), quiet: true }

  // A symlink to a file outside the tree is never read.
  write(outside, 'private.txt', 'outside secret')
  symlinkSync(join(outside, 'private.txt'), join(dir, 'link.txt'))
  assert.equal(await processFile(join(dir, 'link.txt'), store, embedder, opts), 'skipped')
  assert.equal(store.getStats().totalFiles, 0)

  // A document that stops being readable drops out instead of going stale.
  const docx = write(dir, 'report.docx', makeDocx())
  assert.equal(await processFile(docx, store, embedder, opts), 'indexed')
  writeFileSync(docx, 'this is not a zip archive at all')
  utimesSync(docx, new Date(), new Date(Date.now() + 5000))
  await assert.rejects(processFile(docx, store, embedder, opts))
  assert.equal(store.getFile('report.docx'), null)

  // Lowering a size limit applies to files already indexed.
  const big = write(dir, 'big.txt', 'word '.repeat(400))
  assert.equal(await processFile(big, store, embedder, opts), 'indexed')
  assert.equal(await processFile(big, store, embedder, { ...opts, limits: { maxTextBytes: 100 } }), 'removed')

  // A file deleted while it is being embedded is not written back.
  const slow = write(dir, 'slow.md', 'soon to vanish')
  const slowEmbedder = { ...embedder, embedDocs: async texts => { rmSync(slow); return embedder.embedDocs(texts) } }
  assert.equal(await processFile(slow, store, slowEmbedder, opts), 'skipped')
  assert.equal(store.getFile('slow.md'), null)

  // pruneIndex: gone and newly ignored entries leave, the rest stay.
  const v = await embedder.embedQuery('x')
  write(dir, 'kept.md', 'kept')
  write(dir, 'secret/plan.md', 'plan')
  for (const p of ['kept.md', 'secret/plan.md', 'deleted.md']) {
    store.replaceFile(p, { mtime: 1, size: 1, hash: p }, [{ text: p }], [v])
  }
  write(dir, '.kbignore', 'secret/\n')
  const reloaded = buildIndexerOptions({ watchDir: dir })
  assert.deepEqual(pruneIndex(store, reloaded).sort(), ['deleted.md', 'secret/plan.md'])
  assert.deepEqual([...store.listIndexedFiles()], ['kept.md'])
})

test('store: a different watched directory or chunker rebuilds the index', t => {
  const dir = tmp(t)
  let store = new Store(dir, { embedderId: 'e', dimensions: 4, identity: { watchDir: '/a', chunker: 1 } })
  store.replaceFile('a.md', { mtime: 1, size: 1, hash: 'h' }, [{ text: 'x' }], [vec(1, 0, 0, 0)])
  store.close()
  store = new Store(dir, { embedderId: 'e', dimensions: 4, identity: { watchDir: '/a', chunker: 1 } })
  assert.equal(store.rebuilt, false)
  assert.equal(store.getStats().totalFiles, 1)
  store.close()
  store = new Store(dir, { embedderId: 'e', dimensions: 4, identity: { watchDir: '/b', chunker: 1 } })
  assert.equal(store.rebuilt, true)
  assert.equal(store.getStats().totalFiles, 0)
  store.close()
})

test('server: refuses requests not addressed to this machine', async t => {
  const embedder = await initEmbedder({ provider: 'hash' })
  const store = new Store(':memory:', { embedderId: embedder.id, dimensions: embedder.dimensions })
  const app = createServer(store, embedder, { watchDir: tmp(t), host: '127.0.0.1' })
  const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)) })
  t.after(async () => { await new Promise(res => server.close(res)); store.close() })
  const port = server.address().port
  const status = headers => new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port, path: '/api/stats', headers }, r => { r.resume(); res(r.statusCode) }).on('error', rej)
  })
  assert.equal(await status({ host: `127.0.0.1:${port}` }), 200)
  assert.equal(await status({ host: `localhost:${port}` }), 200)
  assert.equal(await status({ host: `rebind.attacker.example:${port}` }), 403)
  assert.equal(await status({ host: `localhost:${port}`, origin: 'https://attacker.example' }), 403)
  assert.equal(await status({ host: `localhost:${port}`, origin: `http://localhost:${port}` }), 200)

  const batch = Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }))
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch) })
  assert.equal(res.status, 400)
})
