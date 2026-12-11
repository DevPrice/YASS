/**
 * The player's source icon overrides: `custom/icons` in their YARG data directory.
 *
 * YARG names a chart's source through OpenSource, which YASS ships as
 * `vendor/opensource`, and through this folder, which it reads first so that a
 * player's own icons win. An `index.json` naming `fnfestival` plus a
 * `fnfestival.png` here is how a player teaches YARG a source upstream does not
 * have yet, or swaps the art of one it does. Reading the same folder is what
 * makes the badge on a phone the badge the game draws.
 *
 * This file only reads the folder. The precedence rules, quirks included, live
 * beside the bundled registry in `client/src/lib/sourceTable.ts`, because they
 * cannot be applied without it.
 *
 * The bytes are held in memory and served by digest rather than streamed from a
 * path. Icon URLs are cached `immutable`, so the bytes behind one must be the
 * bytes it was named after: a file replaced between reading and serving would
 * otherwise leave a phone holding the wrong picture under that URL for a year.
 * Icons are a few kilobytes each.
 *
 * YARG reads this folder once, at startup. YASS watches it, so an edit shows on
 * phones before the game picks it up — there is no way to know which reading a
 * running YARG holds, and the gap only exists while the player is editing.
 */

import { createHash } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { SourceIconOverrides, SourceRegistryEntry } from '@shared/types.js'

export interface LoadedSourceIcons {
  overrides: SourceIconOverrides
  /** digest → PNG bytes, for `/api/source-icons/:digest`. */
  files: ReadonlyMap<string, Buffer>
  /** Moves whenever `overrides` does. */
  fingerprint: string
}

const EMPTY_OVERRIDES: SourceIconOverrides = { index: null, icons: {}, loose: [] }

export const NO_SOURCE_ICONS: LoadedSourceIcons = {
  overrides: EMPTY_OVERRIDES,
  files: new Map(),
  fingerprint: fingerprintOf(EMPTY_OVERRIDES),
}

export function sourceIconUrl(digest: string): string {
  return `/api/source-icons/${digest}`
}

/**
 * Read the folder. A missing folder is the ordinary case — YARG only creates it
 * at startup — and reads as no overrides.
 */
export async function loadSourceIcons(dir: string): Promise<LoadedSourceIcons> {
  if (dir === '') return NO_SOURCE_ICONS

  const top = await listPngs(dir)
  if (top === null) return NO_SOURCE_ICONS

  const files = new Map<string, Buffer>()
  const icons: Record<string, string> = {}

  for (const { name, path } of top.files) {
    let bytes: Buffer
    try {
      bytes = await readFile(path)
    } catch {
      continue
    }
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
    files.set(digest, bytes)
    // YARG finds `<icon>.png` with `File.Exists`, which ignores case on the
    // platforms it mostly runs on.
    icons[name.toLowerCase()] ??= sourceIconUrl(digest)
  }

  const overrides: SourceIconOverrides = {
    index: await readIndex(join(dir, 'index.json')),
    icons,
    loose: [...top.files.map((file) => file.name), ...(await nestedPngNames(top.dirs))],
  }

  return { overrides, files, fingerprint: fingerprintOf(overrides) }
}

interface Listing {
  files: Array<{ name: string; path: string }>
  dirs: string[]
}

async function listPngs(dir: string): Promise<Listing | null> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return null
  }

  const listing: Listing = { files: [], dirs: [] }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) listing.dirs.push(path)
    else if (entry.isFile() && /\.png$/i.test(entry.name)) {
      listing.files.push({ name: entry.name.slice(0, -'.png'.length), path })
    }
  }
  return listing
}

/**
 * PNGs below the top level. YARG registers these as sources but never finds
 * their art, because it looks for icons only at the top — so only the names are
 * worth reading.
 */
async function nestedPngNames(dirs: readonly string[]): Promise<string[]> {
  const names: string[] = []
  for (const dir of dirs) {
    const listing = await listPngs(dir)
    if (listing === null) continue
    names.push(...listing.files.map((file) => file.name), ...(await nestedPngNames(listing.dirs)))
  }
  return names
}

/**
 * The folder's `index.json`, or null when there is none.
 *
 * Present but unreadable is `[]`, not null: YARG decides between the index and
 * the loose PNGs on `File.Exists` alone, so a broken index still switches the
 * loose PNGs off.
 */
async function readIndex(path: string): Promise<SourceRegistryEntry[] | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return null
  }

  try {
    const sources = (parseLenientJson(text) as { sources?: unknown } | null)?.sources
    return Array.isArray(sources) ? sources.filter(isRegistryEntry) : []
  } catch (error) {
    console.warn(`[sources] ${path} is not valid JSON:`, error instanceof Error ? error.message : error)
    return []
  }
}

function isRegistryEntry(value: unknown): value is SourceRegistryEntry {
  if (typeof value !== 'object' || value === null) return false
  const { ids, names, icon } = value as Partial<SourceRegistryEntry>
  return (
    Array.isArray(ids) &&
    ids.every((id) => typeof id === 'string') &&
    typeof names === 'object' &&
    names !== null &&
    typeof icon === 'string'
  )
}

/**
 * `JSON.parse`, after removing what Newtonsoft.Json tolerates and it does not:
 * a byte-order mark, comments and trailing commas. This file is written by hand,
 * and one that YARG reads must not read as broken here.
 */
export function parseLenientJson(text: string): unknown {
  let out = ''
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  // Held back until the next token shows whether it closes a bracket.
  let comma = false

  while (i < text.length) {
    const ch = text[i]!
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
      continue
    }
    if (/\s/.test(ch)) {
      out += ch
      i++
      continue
    }

    if (comma && ch !== ']' && ch !== '}') out += ','
    comma = ch === ','

    if (ch === '"') {
      const start = i++
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      out += text.slice(start, ++i)
    } else {
      if (!comma) out += ch
      i++
    }
  }

  return JSON.parse(comma ? `${out},` : out)
}

function fingerprintOf(overrides: SourceIconOverrides): string {
  return createHash('sha256').update(JSON.stringify(overrides)).digest('hex').slice(0, 16)
}

export interface SourceIconsWatcherOptions {
  getDir: () => string
  onChange: () => Promise<void>
  onError?: (error: unknown) => void
}

/**
 * Watches the folder, subfolders included, and calls back once it goes quiet.
 *
 * Not a `FileWatcher`: that follows one file by name, and here any PNG can come
 * or go. Nothing is compared before calling back, because the caller's
 * fingerprint already decides whether anything changed.
 */
export class SourceIconsWatcher {
  #options: SourceIconsWatcherOptions
  #watcher: FSWatcher | null = null
  #dir: string | null = null
  #timer: NodeJS.Timeout | null = null

  constructor(options: SourceIconsWatcherOptions) {
    this.#options = options
  }

  /**
   * Begin watching, or move to the current directory. A folder that does not
   * exist yet is left unwatched; calling this again later picks it up.
   */
  start(): void {
    const dir = this.#options.getDir()
    if (this.#watcher !== null && this.#dir === dir) return

    this.stop()
    if (dir === '') return

    try {
      this.#watcher = watch(dir, { persistent: false, recursive: true }, () => this.#schedule())
    } catch {
      return
    }
    this.#watcher.on('error', (error) => this.#options.onError?.(error))
    this.#dir = dir
  }

  #schedule(): void {
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#options.onChange().catch((error: unknown) => this.#options.onError?.(error))
    }, 300)
  }

  stop(): void {
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
    this.#watcher?.close()
    this.#watcher = null
    this.#dir = null
  }
}
