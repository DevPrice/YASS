/**
 * Reader for YARG's `songcache.bin`.
 *
 * The README's long-standing answer to "where does the art come from" was
 * "patch YARG to publish an index". It turns out YARG already publishes one:
 * it rewrites this file on every scan, and it holds both of the things this app
 * used to get from two places — where each chart lives on disk, and the song
 * metadata the list is built out of.
 *
 * That second half arrived later. This started as a reader for paths alone,
 * beside a CSV export the user had to remember to re-generate by hand; the
 * whole library now comes from here instead, which is why `readMetadata` exists
 * and why the string tables are read rather than skipped.
 *
 * ## Why a read-only parser is cheap here
 *
 * Two properties of the format do all the work:
 *
 *  1. **Everything is length-prefixed.** Groups and entries alike are written
 *     as `int32 length` followed by that many bytes, so a parser can read the
 *     fields it cares about at the head of a blob and then skip to the next one
 *     by arithmetic. Roughly seventy fields of a song entry — every credit
 *     string, every link, the venue hints, the per-part charter credits — are
 *     never touched. That is what makes this safe to write against a format
 *     nobody promised us.
 *
 *  2. **The encodings are plain .NET.** Little-endian scalars, strings as a
 *     7-bit-encoded (LEB128) length followed by UTF-8, and `HashWrapper` as its
 *     20 raw SHA-1 bytes. No framework metadata, no type tags.
 *
 * ## The shape
 *
 * ```
 *   int32   CACHE_VERSION
 *   bool    fullDirectoryPlaylists
 *   9 ×     string table          ← read (int32 byteLength, int32 count, strings)
 *   array   update directories    ─┐
 *   array   unpacked upgrades      ├─ read for their timestamps alone
 *   array   packed upgrades       ─┘
 *   array   ini groups            ← read
 *   array   CON groups            ← read
 * ```
 *
 * where `array` is the `CacheLoopable` primitive: `int32 count`, then `count`
 * slices each introduced by its own `int32 length`.
 *
 * ## The version check is not paranoia
 *
 * `CACHE_VERSION` is a date stamp and the layout genuinely changes shape between
 * values — the CON group header's third field is an `int32` enum today and was a
 * `bool` before, and YARG's own full-scan reader (`ReadCONGroup`) still has the
 * one-byte read that change left behind. We follow the *writer* and the quick
 * reader (`QuickReadCONGroup`), and we refuse to parse any version that has not
 * been checked by hand against them. A mismatch falls through to `scan.ts`,
 * which costs a slow first scan rather than the feature. See
 * `SUPPORTED_CACHE_VERSIONS`.
 *
 * Source of truth: `YARG.Core/Song/Cache/CacheHandler.cs` (`Serialize`,
 * `Deserialize_Quick`), `CacheLoopable.cs`, `CacheGroups/*.cs`, and the
 * `ForceDeserialize` methods on each entry type.
 */

import { readFile } from 'node:fs/promises'
import { isAbsolute, join, normalize, resolve } from 'node:path'

import type { ChartRef } from './types.js'

/**
 * What a given cache version does to the run this reader reads.
 *
 * The honest description of this type is "the differences that were not free".
 * Everything else YARG has added since this parser was written landed in the
 * tail an entry's own length prefix skips, and cost nothing.
 */
export interface CacheEntryLayout {
  /**
   * `YargGuid`, a LEB128-prefixed string written between the `Source` index and
   * `IsMaster`. Added in `26_08_21_00`.
   *
   * The one field ever to land *inside* the region `readMetadata` reads, and so
   * the reason that function takes a layout at all. Nothing downstream wants
   * the value — it is read only to know where `IsMaster` starts.
   */
  yargGuid: boolean
  /**
   * `CleanVocals`, a `bool` written immediately after `SongRating`. Added in
   * `26_08_12_00`, by the same YARG.Core commit (`6e08bad1`) that taught the
   * game to censor.
   *
   * So this flag means two things, and the second is the one that matters
   * more: the build that wrote this cache knows about `_clean` and `_explicit`
   * audio, and about the `CensorMatureContent` setting. A cache without it was
   * written by a YARG that mixes neither, whatever its `settings.json` says —
   * see `PreviewMix` in `preview.ts`.
   */
  cleanVocals: boolean
  /**
   * The chart's own file name, a string written straight after an unpacked ini
   * entry's format byte, and — for UltraStar charts only — a harmony chart name,
   * its timestamp when there is one, and the folder's timestamp after the ini's.
   * Added in `26_10_28_00`, when an UltraStar folder stopped meaning one
   * `notes.txt` and started meaning any number of `Artist - Title.txt`.
   *
   * Head-of-entry fields rather than metadata, so they sit *before* the hash:
   * miss them and the hash itself comes out of the wrong bytes.
   */
  chartFileName: boolean
  /**
   * `VideoLoop` as two bools, has-value then value, rather than one. Added in
   * `26_11_30_00`, which made it nullable. Every scalar after it moves a byte.
   */
  videoLoopIsOptional: boolean
  /**
   * `SixLaneKeys`, a 22nd `PartValues` between `SixFretCoopGuitar` and
   * `FourLaneDrums`. Added in `26_12_01_01`. Every part after it moves two bytes,
   * and so does everything after `AvailableParts`.
   */
  sixLaneKeys: boolean
}

/**
 * The layouts this file has actually been checked against.
 *
 * An allowlist rather than a single constant, and the difference matters: the
 * version is a date stamp that YARG bumps to force a rescan whenever *anything*
 * in the cache changes, and almost everything that changes is in the metadata
 * tail this parser never reads. Pinning to one value would mean falling back to
 * the scanner on every YARG update, including the ones that moved nothing we
 * look at.
 *
 * So a version earns its place here by inspection, not by being recent. Each
 * was verified by diffing every file under `Song/Cache/` and `Song/Entries/`
 * between its commit and the one before it, and accounting for every
 * serialization change up to and including `CleanVocals` — which is where
 * `readMetadata` stops. Across all fourteen, the sng and CON entry heads, the
 * group order, the string-table count, the CON group's `int32` type tag and the
 * three RBCON patch sections `readConMods` reads are byte-identical. The
 * unpacked ini head and `AvailableParts` are not; the flags say where.
 *
 * | Version       | YARG commit                                             | In the read region                |
 * |---------------|---------------------------------------------------------|-----------------------------------|
 * | `26_04_28_00` | `108f6c16` "Add support for charter_audio metadata …"    | —                                 |
 * | `26_07_23_00` | `1a970e88` "Fix vocal gender parsing for ini and con"    | — `VenueHint` and after           |
 * | `26_08_12_00` | `6e08bad1` "Add vocals censorship chart feature (#405)"  | **`CleanVocals`, after `SongRating`** |
 * | `26_08_21_00` | `180dc09f` "Add support for yarg_guid ini tag"           | **`YargGuid`, before `IsMaster`** |
 * | `26_09_04_00` | `b9be7bb1` "Parse 6f credit tags from ini and save …"    | — `Charter*` strings, in the tail |
 * | `26_09_29_00` | `65e4fc99` "Parse Date Released and Vocalist Gender …"   | — `ReleaseDate`, in the tail      |
 * | `26_10_14_00` | `4296134d` "Increase song cache version"                 | — none; a rescan for `yarg_guid`  |
 * | `26_10_28_00` | `2f3900cf` "fix(ultrastar): Properly follow Ultrastar …" | **chart file name, in the ini head** |
 * | `26_11_30_00` | `a2f7b5cf` "Keep video_loop = 0 apart from a missing …"  | **`VideoLoop` becomes two bools** |
 * | `26_12_01_00` | `b80c3e68` "fix `tuning_offset_cents` caching (#475)"    | — `TuningOffsetCents`, in the tail |
 * | `26_12_01_01` | `21cc3f5d` "PART KEYS GHL and [GHLKeys] chart support …" | **`SixLaneKeys`, in `AvailableParts`** |
 * | `26_12_04_00` | `49efdf6b` "Use correct diff maps for DTA (#519)"        | — none; CON tiers recomputed      |
 * | `26_12_05_00` | `342804f7` "Show Beginner for 6F midi songs (#518)"      | — none; six-fret parts rescanned  |
 * | `26_12_05_01` | `7d309377` "Add Party Vocals sessions and replay …"      | — none; harmony parts rescanned   |
 *
 * `26_10_14_00` moved no bytes at all. `26_08_21_00` began writing `YargGuid`,
 * but YARG's ini reader drops any key it has no outline for, so from a song.ini
 * it was always empty. `4b886578` registered the key; the stamp only forces the
 * rescan that fills it in.
 * `26_08_12_00` and `26_08_21_00` are worth reading together, because they are
 * the two outcomes this table exists to tell apart. `26_08_12_00` added a
 * `bool` immediately *after* `SongRating`, which moved nothing this reader had
 * already read — it is read now only because the age rating depends on it.
 * `26_08_21_00` added a variable-length string *before* `IsMaster` and moved
 * every scalar after it — a reader that ignored the difference would have kept
 * parsing, silently, and returned a library of wrong track numbers and wrong
 * durations. One field's distance separates the two.
 *
 * **Do not add a version without doing that diff.** The format really does
 * change shape between stamps — the CON group header's type tag used to be a
 * `bool`, and YARG's own full-scan reader still carries the one-byte read that
 * change left behind. Guessing here produces confident, wrong hashes; refusing
 * produces a slow first scan. `scan.ts` is what makes refusing cheap.
 *
 * Diff the whole range, not just the commit that moved the constant: bumping
 * `CACHE_VERSION` is a manual step, so a stamp covers every commit up to the
 * next bump. `5fb1ed22` landed under `26_08_21_00` and touched five entry
 * files; it happened to change only background selection, but nothing in
 * YARG's process guarantees that. And sometimes it does not hold: `f84dd017`
 * landed under `26_12_04_00` and appended a timestamp to every entry, so that
 * one stamp covers two layouts. Both differ only in the tail, which is why it
 * can stay on this list.
 */
export const SUPPORTED_CACHE_VERSIONS: ReadonlyMap<number, CacheEntryLayout> = accumulateLayouts([
  [26_04_28_00, {}],
  [26_07_23_00, {}],
  [26_08_12_00, { cleanVocals: true }],
  [26_08_21_00, { yargGuid: true }],
  [26_09_04_00, {}],
  [26_09_29_00, {}],
  [26_10_14_00, {}],
  [26_10_28_00, { chartFileName: true }],
  [26_11_30_00, { videoLoopIsOptional: true }],
  [26_12_01_00, {}],
  [26_12_01_01, { sixLaneKeys: true }],
  [26_12_04_00, {}],
  [26_12_05_00, {}],
  [26_12_05_01, {}],
])

/** Each row names only what its version changed; everything else carries forward. */
function accumulateLayouts(
  changes: readonly [number, Partial<CacheEntryLayout>][],
): Map<number, CacheEntryLayout> {
  const layouts = new Map<number, CacheEntryLayout>()
  let layout: CacheEntryLayout = {
    yargGuid: false,
    cleanVocals: false,
    chartFileName: false,
    videoLoopIsOptional: false,
    sixLaneKeys: false,
  }

  for (const [version, change] of changes) {
    layout = { ...layout, ...change }
    layouts.set(version, layout)
  }

  return layouts
}

/** 20 bytes of SHA-1, written raw by `HashWrapper.Serialize`. */
const HASH_BYTES = 20

/** `CONEntryGroup.CONEntryType`. */
const CON_TYPE_PACKED = 0
const CON_TYPE_UNPACKED_CON = 1
const CON_TYPE_UNPACKED_PKG = 2

/** `ChartFormat.UltraStar`, as the unpacked ini entry's format byte. */
const CHART_FORMAT_ULTRASTAR = 3

const TICKS_MASK = 0x3fff_ffff_ffff_ffffn
const TICKS_AT_UNIX_EPOCH = 621_355_968_000_000_000n
const TICKS_PER_MS = 10_000n

/** `CacheReadStrings.NUM_CATEGORIES` — title, artist, album, …, source. */
const STRING_TABLE_COUNT = 9

/**
 * `AvailableParts`, field by field, in declaration order.
 *
 * This array *is* the layout: the struct is 22 `PartValues` written as one
 * `sizeof`'d blob, so position is the only thing identifying a part. Do not
 * reorder it. `sixLaneKeys` is the one part older layouts lack — see
 * `CacheEntryLayout`. Names are YARG's own rather than this app's instrument keys —
 * `core/library.ts` does that mapping, and keeping the two vocabularies apart
 * is what lets this file stay a literal reading of the format.
 */
const PART_NAMES = [
  'bandDifficulty',
  'fiveFretGuitar',
  'fiveFretBass',
  'fiveFretRhythm',
  'fiveFretCoopGuitar',
  'keys',
  'sixFretGuitar',
  'sixFretBass',
  'sixFretRhythm',
  'sixFretCoopGuitar',
  'sixLaneKeys',
  'fourLaneDrums',
  'proDrums',
  'fiveLaneDrums',
  'eliteDrums',
  'proGuitar17',
  'proGuitar22',
  'proBass17',
  'proBass22',
  'proKeys',
  'leadVocals',
  'harmonyVocals',
] as const

export type PartName = (typeof PART_NAMES)[number]

/**
 * One `PartValues`: two bytes, and both are needed to read a difficulty.
 *
 * `[StructLayout(LayoutKind.Explicit)]` overlays `SubTracks` and the
 * `DifficultyMask` at offset 0 — they are the same byte under two names — with
 * `Intensity` as an `sbyte` at offset 1. A part is charted when `subTracks` is
 * non-zero (YARG's `IsActive()`), and `intensity` is `-1` when untiered, which
 * is a different fact from being absent.
 */
export interface PartValue {
  subTracks: number
  intensity: number
}

/**
 * The song metadata this reader takes out of an entry.
 *
 * A deliberately partial view: these are the fields the library list needs,
 * which all sit in the fixed-size run between the hash and `Preview.Start`.
 * Everything past that point — previews, venue hints, links, credits, the
 * per-part charter strings — is left in the file. See `readMetadata`.
 */
export interface CacheSongMeta {
  name: string
  artist: string
  album: string
  genre: string
  subgenre: string
  /** As authored, e.g. `1984 (remaster)`. YARG's `UnmodifiedYear`. */
  year: string
  charter: string
  playlist: string
  source: string

  isMaster: boolean
  /** `int.MaxValue` when unset, which is YARG's sentinel rather than a track. */
  albumTrack: number
  lengthMs: number
  /** `SongRating`, as its raw enum ordinal — as authored, before censorship. */
  rating: number
  /**
   * `clean_vocals` from the chart's song.ini. False on every version older than
   * `26_08_12_00`, and on every CON, which has no way to set it.
   */
  cleanVocals: boolean

  parts: Record<PartName, PartValue>
}

/** A chart's location and its metadata, read in one pass over one entry. */
export interface CacheSong {
  ref: ChartRef
  meta: CacheSongMeta
  /**
   * Epoch ms of YARG's `SongEntry.GetLastWriteTime()`, which is what its Date
   * Added sort reads. Null when the cache recorded no time at all.
   *
   * Per entry type: the chart file for a loose chart, the `.sng` for a `.sng`,
   * and for a CON the latest of its MIDI (the package file itself when packed),
   * a `songs_updates` MIDI and a pro upgrade — see `readConMods`. Every song in
   * one packed CON therefore shares a time, which is also true in the game.
   */
  lastWrite: number | null
}

export class CacheFormatError extends Error {}

/**
 * A position inside a buffer, bounded to a slice of it.
 *
 * Slices are views rather than copies: a 2 MB cache produces thousands of them
 * and every one is a pair of integers over the same `Buffer`. Every read is
 * bounds-checked against `end`, because the whole premise of skipping fields we
 * don't understand is that a wrong guess must fail loudly here rather than
 * wander into the next entry and produce a plausible, wrong hash.
 */
class Cursor {
  #buf: Buffer
  #pos: number
  #end: number

  constructor(buf: Buffer, pos = 0, end = buf.length) {
    this.#buf = buf
    this.#pos = pos
    this.#end = end
  }

  get remaining(): number {
    return this.#end - this.#pos
  }

  #need(count: number): number {
    const at = this.#pos
    if (count < 0 || at + count > this.#end) {
      throw new CacheFormatError(
        `read of ${count} bytes at ${at} runs past the end of the slice (${this.#end})`,
      )
    }
    this.#pos = at + count
    return at
  }

  u8(): number {
    return this.#buf.readUInt8(this.#need(1))
  }

  bool(): boolean {
    return this.u8() !== 0
  }

  i8(): number {
    return this.#buf.readInt8(this.#need(1))
  }

  i32(): number {
    return this.#buf.readInt32LE(this.#need(4))
  }

  u32(): number {
    return this.#buf.readUInt32LE(this.#need(4))
  }

  /**
   * An `int64`, narrowed to a JS number.
   *
   * Every one of these is a duration or an offset in milliseconds, so the
   * values in play are billions at the very most — nowhere near the 2^53 where
   * this would start losing integers. A cache that somehow held a bigger one
   * would be describing a song a quarter of a million years long.
   */
  i64(): number {
    return Number(this.#buf.readBigInt64LE(this.#need(8)))
  }

  /**
   * A `DateTime.ToBinary()`, as epoch ms, or null for `DateTime.MinValue`.
   *
   * The top two bits are the `Kind` and the low 62 are ticks. For `Local` —
   * which is what `FileInfo.LastWriteTime` returns and so what YARG writes —
   * .NET converts to UTC before storing, so masking off the kind leaves UTC
   * ticks for both of the kinds that occur. Read as a bigint because the kind
   * bits put the raw value far past 2^53.
   */
  dateTime(): number | null {
    const ticks = this.#buf.readBigUInt64LE(this.#need(8)) & TICKS_MASK
    if (ticks === 0n) return null

    return Number((ticks - TICKS_AT_UNIX_EPOCH) / TICKS_PER_MS)
  }

  skip(count: number): void {
    this.#need(count)
  }

  /** Canonical uppercase hex, matching `HashWrapper.ToString()` and the CSV. */
  hash(): string {
    const at = this.#need(HASH_BYTES)
    return this.#buf.toString('hex', at, at + HASH_BYTES).toUpperCase()
  }

  /**
   * .NET's `BinaryWriter` string: a 7-bit-encoded length, then UTF-8 bytes.
   *
   * Exported for testing as `readLeb128` below — the encoding is the one piece
   * of this file with no external landmark, so it gets unit vectors.
   */
  string(): string {
    const length = this.leb128()
    if (length === 0) return ''
    const at = this.#need(length)
    return this.#buf.toString('utf8', at, at + length)
  }

  leb128(): number {
    let result = 0
    let shift = 0

    // .NET's writer emits at most 5 bytes for an int32; a sixth continuation
    // bit means we are not where we think we are in the file.
    for (let i = 0; i < 5; i++) {
      const byte = this.u8()
      result |= (byte & 0x7f) << shift
      if ((byte & 0x80) === 0) return result >>> 0
      shift += 7
    }

    throw new CacheFormatError('7-bit encoded integer did not terminate within 5 bytes')
  }

  /** Take `length` bytes as a sub-cursor and advance past them. */
  slice(length: number): Cursor {
    const at = this.#need(length)
    return new Cursor(this.#buf, at, at + length)
  }

  /**
   * `CacheLoopable`: a count, then that many independently length-prefixed
   * slices.
   *
   * The reason this is the only primitive that matters — a slice we cannot
   * interpret still tells us exactly where the next one starts.
   */
  *loop(): Generator<Cursor> {
    const count = this.i32()
    if (count < 0) throw new CacheFormatError(`negative group count ${count}`)

    for (let i = 0; i < count; i++) {
      yield this.slice(this.i32())
    }
  }
}

/** LEB128 decode, exposed for the unit vectors. Returns the value and its width. */
export function readLeb128(bytes: Buffer, offset = 0): { value: number; width: number } {
  const cursor = new Cursor(bytes, offset)
  const before = bytes.length - cursor.remaining
  const value = cursor.leb128()
  return { value, width: bytes.length - cursor.remaining - before }
}

/**
 * Join a base directory to a relative path YARG wrote, and refuse anything that
 * escapes.
 *
 * `Path.GetRelativePath` produced these against a directory the user configured,
 * so in practice they are ordinary subpaths. But this file is parsed rather than
 * trusted, and the results become filesystem reads — a `..\..\..` in a cache
 * written by something else is not a thing to find out about later.
 */
function resolveRelative(base: string, relative: string): string | null {
  if (relative === '') return base
  // An absolute relative-path is a contradiction; treat it as corruption.
  if (isAbsolute(relative)) return null

  const resolved = resolve(join(base, relative))
  const baseResolved = resolve(base)
  if (resolved !== baseResolved && !resolved.startsWith(baseResolved + '\\') && !resolved.startsWith(baseResolved + '/')) {
    return null
  }

  return resolved
}

/**
 * The nine deduplicated string tables, in the order `CacheReadStrings` names
 * them. Entries carry indices into these rather than their own copies of
 * "Iron Maiden" four hundred times over.
 */
type StringTables = readonly string[][]

/**
 * Read the string-table block.
 *
 * Not a `CacheLoopable` despite looking like one — the count is
 * `NUM_CATEGORIES`, a compile-time constant, so there is no count in the file
 * and these are nine bare length-prefixed slices. Each slice then opens with
 * its own `int32` count.
 */
function readStringTables(stream: Cursor): StringTables {
  const tables: string[][] = []

  for (let i = 0; i < STRING_TABLE_COUNT; i++) {
    const table = stream.slice(stream.i32())
    const count = table.i32()
    if (count < 0) throw new CacheFormatError(`negative string count ${count} in table ${i}`)

    const values: string[] = new Array<string>(count)
    for (let j = 0; j < count; j++) values[j] = table.string()
    tables.push(values)
  }

  return tables
}

/**
 * An index into one of the tables, refused rather than defaulted when it misses.
 *
 * Same rule as every bounds check here: a stray index is evidence of being in
 * the wrong place in the file, and an empty string in its place would hide that
 * behind a library of blank titles.
 */
function pick(table: readonly string[], index: number, what: string): string {
  const value = table[index]
  if (value === undefined) {
    throw new CacheFormatError(`${what} index ${index} is outside its table (${table.length})`)
  }
  return value
}

/**
 * The metadata run at the head of every entry, whatever kind of entry it is.
 *
 * ## Why this is safe to read, when the ~90 fields after it are not
 *
 * The layout from the hash up to `CleanVocals` is almost all fixed-size: a
 * `sizeof`'d `AvailableParts`, nine string-table indices, a few bools, four
 * `int32`s, two `int64`s, a `uint32` and a last bool. Nothing in it is parsed
 * conditionally on the data, so nothing here depends on having correctly
 * interpreted anything before it.
 *
 * It is conditional on the version, though, which is why `layout` exists — see
 * `CacheEntryLayout`. `YargGuid` is the variable-length exception, a string
 * `26_08_21_00` inserted after the `Source` index. Note what that costs: the
 * guid's own length prefix keeps *this* function honest, but only because the
 * version told us to expect it. A version whose layout was guessed would read a
 * length byte out of `IsMaster` and wander.
 *
 * This still stops at `CleanVocals` — `SongRating` on older versions — rather
 * than going further, and the entry's own length prefix skips the rest.
 * Everything past that point — the previews, the venue hints, the links, the
 * credits — has changed repeatedly across the supported versions and never once
 * cost us a line of code. That is the whole reason the read region is drawn
 * where it is.
 */
function readMetadata(
  entry: Cursor,
  strings: StringTables,
  layout: CacheEntryLayout,
): CacheSongMeta {
  const parts = {} as Record<PartName, PartValue>
  for (const part of PART_NAMES) {
    if (part === 'sixLaneKeys' && !layout.sixLaneKeys) {
      parts[part] = { subTracks: 0, intensity: -1 }
      continue
    }

    // Order matters twice over: across the array, and within the pair.
    const subTracks = entry.u8()
    parts[part] = { subTracks, intensity: entry.i8() }
  }

  // Nine `int32` indices, in the order the tables were written.
  const name = pick(strings[0]!, entry.i32(), 'title')
  const artist = pick(strings[1]!, entry.i32(), 'artist')
  const album = pick(strings[2]!, entry.i32(), 'album')
  const genre = pick(strings[3]!, entry.i32(), 'genre')
  const subgenre = pick(strings[4]!, entry.i32(), 'subgenre')
  const year = pick(strings[5]!, entry.i32(), 'year')
  const charter = pick(strings[6]!, entry.i32(), 'charter')
  const playlist = pick(strings[7]!, entry.i32(), 'playlist')
  const source = pick(strings[8]!, entry.i32(), 'source')

  // Read and dropped: the app has no use for a chart's GUID, but the bytes are
  // between us and `IsMaster`.
  if (layout.yargGuid) entry.string()

  const isMaster = entry.bool()
  entry.skip(layout.videoLoopIsOptional ? 2 : 1) // VideoLoop

  const albumTrack = entry.i32()
  entry.skip(4) // PlaylistTrack

  const lengthMs = entry.i64()
  entry.skip(8) // SongOffset

  const rating = entry.u32()
  const cleanVocals = layout.cleanVocals ? entry.bool() : false

  return {
    name,
    artist,
    album,
    genre,
    subgenre,
    year,
    charter,
    playlist,
    source,
    isMaster,
    albumTrack,
    lengthMs,
    rating,
    cleanVocals,
    parts,
  }
}

/**
 * One ini group: a base directory, then unpacked charts and `.sng` containers.
 *
 * Both entry lists store paths *relative* to the group directory, which is why
 * the directory is read first and why a group is the unit the fallback scanner
 * also works in.
 */
function readIniGroup(
  group: Cursor,
  strings: StringTables,
  layout: CacheEntryLayout,
  into: CacheSong[],
): void {
  const directory = normalize(group.string())

  // Unpacked: string relativePath, byte chartFormat, [string chartFileName,]
  // int64 chartLastWrite, bool hasIniLastWrite [+ int64], [the UltraStar fields,]
  // then the metadata block opening with the hash.
  for (const entry of group.loop()) {
    const relative = entry.string()
    const format = entry.u8()
    if (layout.chartFileName) entry.string()
    // The chart's time and not the ini's, as in `IniBase.GetLastWriteTime`.
    const lastWrite = entry.dateTime()
    if (entry.bool()) entry.skip(8)
    if (layout.chartFileName && format === CHART_FORMAT_ULTRASTAR) {
      // A duet merged into this chart: its name, and its time only when named.
      if (entry.string() !== '') entry.skip(8)
      entry.skip(8) // the folder's last write
    }

    const path = resolveRelative(directory, relative)
    if (path === null) continue

    const hash = entry.hash()
    into.push({
      ref: { hash, format: 'Ini', path },
      meta: readMetadata(entry, strings, layout),
      lastWrite,
    })
  }

  // Packed: string relativePath, int64 lastWrite, uint32 sngVersion,
  // byte chartFormat, then the hash.
  for (const entry of group.loop()) {
    const relative = entry.string()
    const lastWrite = entry.dateTime()
    entry.skip(4 + 1)

    const path = resolveRelative(directory, relative)
    if (path === null) continue

    const hash = entry.hash()
    into.push({
      ref: { hash, format: 'Sng', path },
      meta: readMetadata(entry, strings, layout),
      lastWrite,
    })
  }
}

/**
 * One CON group: an `AbridgedFileInfo` root, a type tag, then its songs.
 *
 * The type tag is the field the format changed shape at, and the reason this
 * file refuses unknown cache versions. `PackedCONEntry` is a single `.con`
 * package file; the two unpacked variants are directories laid out the same way
 * a package is internally, which YARG calls `ExCON`.
 */
function readConGroup(
  group: Cursor,
  strings: StringTables,
  layout: CacheEntryLayout,
  mods: ConMods,
  into: CacheSong[],
): void {
  const root = normalize(group.string())
  const rootLastWrite = group.dateTime()

  const type = group.i32()
  if (type !== CON_TYPE_PACKED && type !== CON_TYPE_UNPACKED_CON && type !== CON_TYPE_UNPACKED_PKG) {
    throw new CacheFormatError(`unknown CON entry type ${type}`)
  }

  const packed = type === CON_TYPE_PACKED
  const format = packed ? 'CON' : 'ExCON'

  for (const entry of group.loop()) {
    // The DTA node name and a byte index — both read by the group loop in YARG,
    // before the per-entry deserializer takes over. The name is kept: it is the
    // key into `songs.dta`, and it does not always equal `subName`.
    const dtaName = entry.string()
    entry.skip(1)

    const subName = entry.string()
    // The unpacked variants carry the loose `.mid`'s timestamp; a packed MIDI
    // is inside the package, and the package's own time stands in for it.
    const midiLastWrite = packed ? rootLastWrite : entry.dateTime()

    const hash = entry.hash()
    into.push({
      ref: { hash, format, path: root, subName, dtaName },
      meta: readMetadata(entry, strings, layout),
      lastWrite: latest(midiLastWrite, mods.updates.get(dtaName)?.midi, mods.upgrades.get(dtaName)),
    })
  }
}

/**
 * The patches a CON song can pick up, by DTA name, for `GetLastWriteTime`.
 *
 * YARG resolves these the way `Deserialize_Quick` does: the update from the
 * directory whose `songs_updates.dta` is newest — and that update's MIDI,
 * which may not exist — and the upgrade whose MIDI is newest. Nothing else in
 * these sections matters to this reader, which is why they were skipped until
 * the date-added sort needed them.
 */
interface ConMods {
  updates: Map<string, { dta: number; midi: number | null }>
  upgrades: Map<string, number>
}

function latest(...times: readonly (number | null | undefined)[]): number | null {
  let best: number | null = null
  for (const time of times) {
    if (time != null && (best === null || time > best)) best = time
  }
  return best
}

/**
 * Read the three patch sections that precede the song groups.
 *
 * Per slice, a structural surprise costs that slice rather than the library:
 * these only feed one sort, and the length prefix already says where the next
 * slice begins. The song groups themselves stay strict.
 *
 * Layouts, from `CONUpdateGroup` and `CONUpgradeGroup.SerializeGroups`:
 *
 * ```
 *   update directory   string dir, int64 dtaLastWrite, int32 count,
 *                      count × (string name, bool hasMidi [+ int64 midiLastWrite])
 *   unpacked upgrades  string dir, int64 dtaLastWrite, int32 count,
 *                      count × (string name, int64 midiLastWrite)
 *   packed upgrades    string con, int64 conLastWrite,  int32 count,
 *                      count × (string name)            ← the CON's time is each one's
 * ```
 */
function readConMods(stream: Cursor): ConMods {
  const mods: ConMods = { updates: new Map(), upgrades: new Map() }

  const upgrade = (name: string, time: number | null) => {
    if (time === null) return
    const current = mods.upgrades.get(name)
    if (current === undefined || time > current) mods.upgrades.set(name, time)
  }

  const tolerant = (read: (slice: Cursor) => void) => {
    for (const slice of stream.loop()) {
      try {
        read(slice)
      } catch (error) {
        if (!(error instanceof CacheFormatError)) throw error
      }
    }
  }

  tolerant((slice) => {
    slice.string()
    const dta = slice.dateTime() ?? 0
    const count = slice.i32()
    for (let i = 0; i < count; i++) {
      const name = slice.string()
      const midi = slice.bool() ? slice.dateTime() : null
      const current = mods.updates.get(name)
      if (current === undefined || dta > current.dta) mods.updates.set(name, { dta, midi })
    }
  })

  tolerant((slice) => {
    slice.string()
    slice.skip(8)
    const count = slice.i32()
    for (let i = 0; i < count; i++) {
      const name = slice.string()
      upgrade(name, slice.dateTime())
    }
  })

  tolerant((slice) => {
    slice.string()
    const con = slice.dateTime()
    const count = slice.i32()
    for (let i = 0; i < count; i++) upgrade(slice.string(), con)
  })

  return mods
}

export interface CacheParseResult {
  songs: CacheSong[]
  /** The version stamp actually found, for the log line when it isn't ours. */
  version: number
  /** What that version wrote — which also says what the YARG that wrote it can do. */
  layout: CacheEntryLayout
}

/**
 * Parse a `songcache.bin` buffer into chart references.
 *
 * Throws `CacheFormatError` on a version mismatch or a structural surprise.
 * Callers are expected to catch and fall back to scanning — see `index.ts`.
 */
export function parseSongCache(data: Buffer): CacheParseResult {
  const stream = new Cursor(data)

  const version = stream.i32()
  const layout = SUPPORTED_CACHE_VERSIONS.get(version)
  if (layout === undefined) {
    throw new CacheFormatError(
      `songcache.bin is version ${version}; this reader has only been verified against ` +
        [...SUPPORTED_CACHE_VERSIONS.keys()].join(', '),
    )
  }

  stream.skip(1) // fullDirectoryPlaylists

  // Read rather than skipped, which is the one structural change this file has
  // seen since it was only ever after paths: every entry's title, artist and
  // album are indices into these.
  const strings = readStringTables(stream)

  // Update directories, unpacked upgrades, packed upgrades. All three describe
  // RBCON patches, none of which changes where a chart lives — only when it
  // last changed.
  const mods = readConMods(stream)

  const songs: CacheSong[] = []
  for (const group of stream.loop()) readIniGroup(group, strings, layout, songs)
  for (const group of stream.loop()) readConGroup(group, strings, layout, mods, songs)

  return { songs, version, layout }
}

/** Read and parse a cache file. Rejects with `CacheFormatError` on a bad one. */
export async function readSongCache(path: string): Promise<CacheParseResult> {
  return parseSongCache(await readFile(path))
}
