# KB (underrow)

Point it at a directory and search everything in it by meaning and by keyword.

```
npx underrow ~/Dropbox/KB
```

Then open http://localhost:3737.

* Watches the directory and its sub-directories; files are indexed as they are added, changed or removed.
* Extracts text from plain text, Markdown, source code, config and data files, PDF, Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), OpenDocument (`.odt` `.ods` `.odp`), EPUB, RTF, HTML and Jupyter notebooks.
* Embeds each chunk with a local model ([bge-small-en-v1.5](https://huggingface.co/Xenova/bge-small-en-v1.5), run in-process on the CPU). Nothing leaves the machine after the one-time model download.
* Stores everything in one SQLite file, with a full-text index next to the vectors.
* Serves a dashboard, a REST API and an MCP endpoint.

Requires Node 22.13 or later.

## Search

Three modes, all over the same chunks:

| Mode | What it matches |
| --- | --- |
| `hybrid` (default) | Merges the two rankings below (reciprocal rank fusion) |
| `vector` | Meaning: "car trouble" finds "the automobile would not start" |
| `keyword` | Words, stemmed, ranked by BM25. Also matches file paths and headings |

```
curl 'localhost:3737/api/search?q=how+do+I+rotate+the+keys&k=5'
curl 'localhost:3737/api/search?q=invoice&mode=keyword'
```

Each result carries the file path (relative to the watched directory), the heading trail, the starting line, the chunk text and its score. `GET /help` lists every route; `/openapi.json` has the schema.

### For agents (MCP)

The server speaks MCP over Streamable HTTP at `/mcp`, with tools `search`, `read_document`, `list_files` and `stats`. `read_document` returns the extracted text of a file, so an agent can read a PDF or spreadsheet it could not open itself.

```
claude mcp add --transport http kb http://localhost:3737/mcp
```

## Options

```
underrow [dir] [options]
underrow list              running instances
underrow help
```

| Option | Default | |
| --- | --- | --- |
| `--port`, `-p` | 3737 | Auto-increments if busy and not set explicitly |
| `--host` | 127.0.0.1 | `0.0.0.0` serves the network. There is no authentication |
| `--data`, `-d` | `~/.underrow/data/<dir>` | Where the index lives |
| `--model` | `Xenova/bge-small-en-v1.5` | Any ONNX sentence-embedding model on the Hugging Face hub |
| `--embedder` | `local` | `hash` needs no download but is not semantic |
| `--ext .a,.b` | | Extra extensions to read as plain text |
| `--no-probe` | | Only index known extensions |
| `--reindex` | | Rebuild from scratch |

Environment: `KB_PORT`, `KB_HOST`, `KB_DATA_DIR`, `KB_MODEL`, `KB_EMBEDDER`, `KB_REINDEX=1`, `KB_MODEL_DIR`.

## What gets indexed

A file is indexed when it is one of the document formats above, has a known text extension, or has an unknown extension but turns out to be UTF-8 or UTF-16 text. Images, audio, video, archives, executables and legacy binary Office files (`.doc` `.xls` `.ppt`) are skipped. So are text files over 2 MB and documents over 64 MB.

Scanned PDFs have no text layer and yield nothing: there is no OCR. Symbolic links are not followed. Spreadsheet dates appear as Excel serial numbers.

### `.kbignore`

Put a `.kbignore` in the watched directory to leave things out. The syntax is the same as `.gitignore`:

```
# whole folders
drafts/
Clients/*/contracts/

# by pattern
*.bak

# bring back something a default would drop
!important.log
```

It adds to the built-in ignores: `.git`, `node_modules`, `dist`, `build`, virtualenvs and caches, `*.log`, lock files, minified files, sync "conflicted copy" files, and secrets (`.env`, `.env.*`, `*.pem`, `*.key`, SSH keys). `.gitignore` files are not consulted.

### `.kbrc.json`

Optional, in the watched directory:

```json
{
  "extensions": [".foo"],
  "ignore": ["tmp/"],
  "probe": true,
  "model": "Xenova/bge-small-en-v1.5",
  "maxTextMB": 2,
  "maxDocMB": 64
}
```

Restart after changing `.kbignore` or `.kbrc.json`. Files that are newly ignored drop out of the index on the next start.

## How it works

1. **Extract.** `src/extract.js` turns a file into text. Office formats are unzipped and read from their XML; headings become Markdown headings.
2. **Chunk.** `src/chunker.js` packs paragraphs into chunks of about 1,200 characters. A Markdown heading starts a new chunk, and each chunk remembers its heading trail.
3. **Embed.** `src/embedder.js` embeds the chunk together with its path and headings.
4. **Store.** `src/store.js` writes the file's chunks, vectors and full-text rows in one transaction. A file whose content has not changed is not re-embedded.
5. **Search.** Vectors are compared by brute force in memory, which is exact and takes a few milliseconds for tens of thousands of chunks.

The index records which model and which directory produced it. Starting with a different one rebuilds it.

The server only answers requests addressed to `localhost` / `127.0.0.1` unless you pass `--host`.

Each chunk also gets an *information density*: its gzip size divided by its original size.

## Development

```
npm install
npm test
npm run dev -- ~/some/dir
```

Tests use the hash embedder, so they need no model download.
