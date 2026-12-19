/**
 * Embedding providers.
 *
 *  - local: a sentence-embedding model run in-process with transformers.js
 *           (ONNX, CPU). Downloaded once into ~/.underrow/models.
 *  - hash : character/word n-gram hashing. Lexical only, no download.
 *           Kept for offline use and tests.
 *
 * Every provider returns unit-length Float32Array vectors, so cosine
 * similarity is a plain dot product.
 */

import { join } from 'path'
import { homedir } from 'os'

export const DEFAULT_MODEL = 'Xenova/bge-small-en-v1.5'
const BATCH_SIZE = 16

// Models that want an instruction in front of the query (not the documents).
const QUERY_PREFIXES = [
  [/bge-.*-en/i, 'Represent this sentence for searching relevant passages: '],
  [/e5-/i, 'query: '],
  [/nomic-embed/i, 'search_query: '],
]
const DOC_PREFIXES = [
  [/e5-/i, 'passage: '],
  [/nomic-embed/i, 'search_document: '],
]

function prefixFor(table, model) {
  for (const [re, prefix] of table) if (re.test(model)) return prefix
  return ''
}

async function initLocal({ model = DEFAULT_MODEL, cacheDir, onProgress } = {}) {
  const { pipeline, env } = await import('@huggingface/transformers')
  env.cacheDir = cacheDir || process.env.KB_MODEL_DIR || join(homedir(), '.underrow', 'models')

  const extractor = await pipeline('feature-extraction', model, {
    dtype: 'q8',
    progress_callback: onProgress,
  })
  // bge models pool on the [CLS] token; most others use mean pooling.
  const pooling = /bge-/i.test(model) ? 'cls' : 'mean'
  const queryPrefix = prefixFor(QUERY_PREFIXES, model)
  const docPrefix = prefixFor(DOC_PREFIXES, model)

  async function run(texts) {
    const out = []
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const batch = texts.slice(i, i + BATCH_SIZE)
      const tensor = await extractor(batch, { pooling, normalize: true })
      const dim = tensor.dims[1]
      for (let j = 0; j < batch.length; j++) {
        out.push(Float32Array.from(tensor.data.subarray(j * dim, (j + 1) * dim)))
      }
    }
    return out
  }

  const probe = await run(['dimension probe'])

  return {
    id: `local:${model}:q8`,
    semantic: true,
    dimensions: probe[0].length,
    embedDocs: texts => run(texts.map(t => docPrefix + t)),
    embedQuery: async text => (await run([queryPrefix + text]))[0],
  }
}

// ---------------------------------------------------------------- hash

const HASH_DIMENSIONS = 384
const CHAR_NGRAM_SIZES = [3, 4, 5]
const WORD_NGRAM_SIZES = [1, 2]

function hashCode(str) {
  let h = 0
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0
  }
  return h
}

function addFeature(vec, key, weight) {
  const idx = ((hashCode(key) % vec.length) + vec.length) % vec.length
  const sign = (hashCode(key + '_sign') & 1) === 0 ? 1 : -1
  vec[idx] += sign * weight
}

export function hashEmbed(text) {
  const vec = new Float32Array(HASH_DIMENSIONS)
  const lower = text.toLowerCase()

  for (const n of CHAR_NGRAM_SIZES) {
    for (let i = 0; i <= lower.length - n; i++) addFeature(vec, lower.slice(i, i + n), 1)
  }
  const words = lower.split(/\s+/).filter(Boolean)
  for (const n of WORD_NGRAM_SIZES) {
    for (let i = 0; i <= words.length - n; i++) {
      addFeature(vec, 'w_' + words.slice(i, i + n).join(' '), 2)
    }
  }

  let norm = 0
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i]
  norm = Math.sqrt(norm)
  if (norm > 0) for (let i = 0; i < vec.length; i++) vec[i] /= norm
  return vec
}

function initHash() {
  return {
    id: `hash:ngram-${HASH_DIMENSIONS}`,
    semantic: false,
    dimensions: HASH_DIMENSIONS,
    embedDocs: async texts => texts.map(hashEmbed),
    embedQuery: async text => hashEmbed(text),
  }
}

export async function initEmbedder(options = {}) {
  const provider = options.provider || 'local'
  if (provider === 'hash') return initHash()
  if (provider === 'local') return initLocal(options)
  throw new Error(`unknown embedder "${provider}" (expected "local" or "hash")`)
}
