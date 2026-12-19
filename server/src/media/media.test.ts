/**
 * Unit vectors for the binary formats.
 *
 * Every one of these is synthetic bytes checked against arithmetic taken from
 * YARG's source, and that is deliberate: the real inputs are `songcache.bin`,
 * which bakes in absolute paths carrying the user's Windows account name, and
 * a library of copyrighted charts. Neither can be committed.
 *
 * What can be committed is the *shape* — a LEB128 length, a mask, a block
 * address — and those are exactly the places where a wrong answer is silent.
 * A DXT decoder given the wrong header offsets does not crash; it returns
 * plausible garbage. A `.yargsong` key derived with 64-bit arithmetic instead
 * of 32-bit decrypts to noise that still has the right length.
 *
 * The integration pass that reads the real library lives in
 * `media.integration.test.ts` and is opt-in via an environment variable.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { parseSongCache, readLeb128, CacheFormatError, SUPPORTED_CACHE_VERSIONS } from './cache.js'
import type { CacheEntryLayout } from './cache.js'
import { calculateBlockLocation } from './stfs.js'
import { decodeDxt, expectedPayloadBytes, readDxtHeader } from './dxt.js'
import { parseDta, findSongNode, readSongAudio, getNumbers } from './dta.js'
import { deriveYargSongKey, decipherYargSong } from './yargsong.js'
import { previewWindow, buildPanFilter, chooseAudio, previewVariant } from './preview.js'
import { parseRange } from '../static.js'

// --- LEB128 ------------------------------------------------------------------

describe('LEB128 (.NET 7-bit encoded int)', () => {
  it('reads single-byte values', () => {
    assert.deepEqual(readLeb128(Buffer.from([0x00])), { value: 0, width: 1 })
    assert.deepEqual(readLeb128(Buffer.from([0x01])), { value: 1, width: 1 })
    assert.deepEqual(readLeb128(Buffer.from([0x7f])), { value: 127, width: 1 })
  })

  it('reads multi-byte values, low group first', () => {
    // 128 = 0b1000_0000 → continuation on the low group, then 1.
    assert.deepEqual(readLeb128(Buffer.from([0x80, 0x01])), { value: 128, width: 2 })
    assert.deepEqual(readLeb128(Buffer.from([0xff, 0x01])), { value: 255, width: 2 })
    assert.deepEqual(readLeb128(Buffer.from([0xe5, 0x8e, 0x26])), { value: 624_485, width: 3 })
  })

  it('reads the widest int32 .NET will write', () => {
    assert.deepEqual(readLeb128(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x07])), {
      value: 2_147_483_647,
      width: 5,
    })
  })

  it('refuses a run that never terminates', () => {
    // Six continuation bytes cannot be an int32, and reading on would walk into
    // the next field with no complaint.
    assert.throws(
      () => readLeb128(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80])),
      CacheFormatError,
    )
  })
})

// --- songcache.bin -----------------------------------------------------------

/** Encode a length the way .NET's `BinaryWriter` does. */
function leb128(value: number): Buffer {
  const bytes: number[] = []
  let remaining = value

  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80)
    remaining >>>= 7
  }
  bytes.push(remaining)

  return Buffer.from(bytes)
}

const dotnetString = (value: string): Buffer => {
  const utf8 = Buffer.from(value, 'utf8')
  return Buffer.concat([leb128(utf8.length), utf8])
}

const int32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4)
  buffer.writeInt32LE(value)
  return buffer
}

const int64 = (value: bigint): Buffer => {
  const buffer = Buffer.alloc(8)
  buffer.writeBigInt64LE(value)
  return buffer
}

/** `int32 length` followed by the payload — the cache's universal framing. */
const lengthPrefixed = (payload: Buffer): Buffer => Buffer.concat([int32(payload.length), payload])

/** A `CacheLoopable`: a count, then each item length-prefixed. */
const loopable = (items: Buffer[]): Buffer =>
  Buffer.concat([int32(items.length), ...items.map(lengthPrefixed)])

const uint32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value)
  return buffer
}

/**
 * `DateTime.ToBinary()` for a UTC instant, in either of the kinds YARG writes.
 *
 * `Local` is what `FileInfo.LastWriteTime` produces, and .NET stores it as UTC
 * ticks with the top bit set — so the same instant in both kinds differs only
 * in the kind bits, which is exactly what the reader has to see past.
 */
function dotnetDate(ms: number, kind: 'local' | 'utc'): Buffer {
  const ticks = BigInt(ms) * 10_000n + 621_355_968_000_000_000n
  const flag = kind === 'local' ? 1n << 63n : 1n << 62n
  return int64(BigInt.asIntN(64, ticks | flag))
}

const INI_WRITTEN = Date.UTC(2026, 8, 12, 18, 30)
const SNG_WRITTEN = Date.UTC(2025, 1, 3, 9, 15)
const CON_WRITTEN = Date.UTC(2024, 5, 1)
/** Newer than the package, so the CON song's date is the update's. */
const UPDATE_MIDI_WRITTEN = Date.UTC(2024, 6, 1)
/** Older than the update, so it loses — but it is parsed on the way. */
const UPGRADE_WRITTEN = Date.UTC(2024, 5, 15)

const HASH_A = 'A1B2C3D4E5F60718293A4B5C6D7E8F9012345678'
const HASH_B = '00112233445566778899AABBCCDDEEFF00112233'

/** YARG's "unset" sentinel for numeric metadata. */
const INT_MAX = 2147483647

/**
 * Field positions in the newest `AvailableParts`, which is a blob with no field
 * names. Layouts without `SixLaneKeys` lack that slot, and every part after it
 * sits one position earlier.
 */
const PART_COUNT = 22
const BAND = 0
const FIVE_FRET_GUITAR = 1
const SIX_LANE_KEYS = 10
const LEAD_VOCALS = 20
const HARMONY_VOCALS = 21

/**
 * The `AvailableParts` struct: 22 × (`byte subTracks`, `sbyte intensity`), or
 * 21 for a layout that predates `SixLaneKeys`.
 *
 * Defaults to every part absent and untiered, which is `PartValues.Default`.
 */
function availableParts(
  layout: CacheEntryLayout,
  overrides: Record<number, [number, number]> = {},
): Buffer {
  const parts = Array.from({ length: PART_COUNT }, (_, i): [number, number] => overrides[i] ?? [0, -1])
  if (!layout.sixLaneKeys) parts.splice(SIX_LANE_KEYS, 1)

  const buffer = Buffer.alloc(parts.length * 2)
  parts.forEach(([subTracks, intensity], i) => {
    buffer.writeUInt8(subTracks, i * 2)
    buffer.writeInt8(intensity, i * 2 + 1)
  })

  return buffer
}

interface MetadataOptions {
  parts?: Record<number, [number, number]>
  /** Indices into the nine string tables, in writer order. */
  indices?: readonly number[]
  isMaster?: boolean
  albumTrack?: number
  lengthMs?: bigint
  rating?: number
  cleanVocals?: boolean
}

/**
 * A `YargGuid` value for the versions that write one.
 *
 * Deliberately long. An empty guid is a single zero byte, and a reader that
 * skipped it would be off by one — which is a real bug but an easy one to land
 * on plausible-looking values by luck. Twelve bytes of shift is not survivable
 * by accident, so the assertions in `reads the scalar metadata …` become a real
 * statement about the layout rather than a coincidence.
 */
const YARG_GUID = 'fixture-guid'

/**
 * The metadata run every entry carries after its hash.
 *
 * Written in `SongEntry.Serialize`'s order, and deliberately followed by a tail
 * of junk: the parser stops at `CleanVocals`, and the bytes after it stand in
 * for the ~70 fields — venue hints, links, credits — it must never read.
 *
 * Takes a layout because the run is not the same shape in every supported
 * version: `26_08_21_00` put `YargGuid` in the middle of it, `26_11_30_00`
 * doubled `VideoLoop`, `26_12_01_01` grew `AvailableParts`, and `26_08_12_00`
 * added `CleanVocals` at the end. The junk starts with a non-zero byte, so a
 * reader that took it for `CleanVocals` on an older version reads `true`.
 */
function metadata(layout: CacheEntryLayout, options: MetadataOptions = {}): Buffer {
  const indices = options.indices ?? [0, 0, 0, 0, 0, 0, 0, 0, 0]

  return Buffer.concat([
    availableParts(layout, options.parts),
    ...indices.map(int32),
    ...(layout.yargGuid ? [dotnetString(YARG_GUID)] : []),
    Buffer.from([options.isMaster === false ? 0 : 1]),
    // VideoLoop: "set, to false" where it is nullable, which is a non-zero byte
    // a reader skipping only one would take for the low byte of `AlbumTrack`.
    Buffer.from(layout.videoLoopIsOptional ? [1, 0] : [0]),
    int32(options.albumTrack ?? INT_MAX),
    int32(0), // PlaylistTrack
    int64(options.lengthMs ?? 0n),
    int64(0n), // SongOffset
    uint32(options.rating ?? 4),
    ...(layout.cleanVocals ? [Buffer.from([options.cleanVocals === true ? 1 : 0])] : []),
    Buffer.from('venue hints, links and credits, none of which is read'),
  ])
}

/** The nine string tables, in `CacheReadStrings` order. */
const STRING_TABLES = [
  ['Some Song', 'Packed Song', 'Con Song'],
  ['<i>Some</i> Artist'],
  ['An Album'],
  ['Rock'],
  [''],
  ['1984 (remaster)'],
  ['A Charter'],
  ['A Playlist'],
  ['rb3dlc'],
]

/*
 * The fixtures' directories, in the host's own spelling.
 *
 * A real `songcache.bin` holds whatever the machine that wrote it writes, and
 * `resolveRelative` joins the parts back together with that machine's rules —
 * which is right, because YARG writes the file on the machine that reads it.
 * A fixture pinned to `C:\charts` therefore only describes reality on Windows:
 * on Linux those become one long filename that `join` hangs off the working
 * directory, and the containment check has no separators to reason about.
 *
 * So the shape is asserted on both platforms and the spelling is the host's.
 */
const WINDOWS = process.platform === 'win32'
const CHARTS_DIR = WINDOWS ? 'C:\\charts' : '/charts'
const PACK_DIR = WINDOWS ? 'C:\\packs\\pack_con' : '/packs/pack_con'
/** A relative path that climbs out of its group — the thing being refused. */
const ESCAPING_PATH = WINDOWS ? '..\\..\\Windows\\System32' : '../../etc/shadow'

/**
 * Every version the reader accepts, oldest first.
 *
 * `BASE_VERSION` is what the tests that are not about the layout build with —
 * the oldest is the simplest, and any of them would do. `GUID_VERSION` is
 * named separately because it is the one whose shape differs.
 */
const CACHE_VERSIONS = [...SUPPORTED_CACHE_VERSIONS.keys()]
const BASE_VERSION = CACHE_VERSIONS[0]!
const CLEAN_VOCALS_VERSION = 26_08_12_00
const GUID_VERSION = 26_08_21_00
const CHART_FILE_NAME_VERSION = 26_10_28_00
const SIX_LANE_KEYS_VERSION = 26_12_01_01

interface CachePatches {
  /** An update section whose count promises more than its slice holds. */
  corruptUpdate?: boolean
  /** Make the unpacked chart an UltraStar one, alone or merged with a duet. */
  ultraStar?: 'solo' | 'duet'
  /** The unpacked chart's `SixLaneKeys`, on the layouts that have the slot. */
  sixLaneKeys?: [number, number]
}

/** The unpacked chart's format byte and file name, and what UltraStar adds. */
function chartFileFields(layout: CacheEntryLayout, ultraStar: CachePatches['ultraStar']) {
  const format = ultraStar ? 3 : 0
  const name = ultraStar ? 'Some Artist - Some Song.txt' : 'notes.mid'

  return {
    head: [Buffer.from([format]), ...(layout.chartFileName ? [dotnetString(name)] : [])],
    afterTimestamps:
      layout.chartFileName && ultraStar
        ? [
            ...(ultraStar === 'duet'
              ? [dotnetString('Some Artist - Some Song (Duet).txt'), dotnetDate(INI_WRITTEN, 'local')]
              : [dotnetString('')]),
            dotnetDate(INI_WRITTEN, 'local'), // the folder
          ]
        : [],
  }
}

/**
 * A minimal but structurally faithful cache file.
 *
 * Built from the *writer's* order in `CacheHandler.Serialize`, so this doubles
 * as an executable statement of the layout — including the parts of it that
 * depend on the version, which is why the layout is looked up here rather than
 * passed in. Building a file whose bytes disagree with its own version stamp
 * would test nothing the parser will ever see.
 */
function buildCacheFile(version: number, patches: CachePatches = {}): Buffer {
  const layout = SUPPORTED_CACHE_VERSIONS.get(version) ?? SUPPORTED_CACHE_VERSIONS.get(BASE_VERSION)!

  const stringTables = Buffer.concat(
    STRING_TABLES.map((table) =>
      lengthPrefixed(Buffer.concat([int32(table.length), ...table.map(dotnetString)])),
    ),
  )

  const chartFile = chartFileFields(layout, patches.ultraStar)
  const iniEntry = Buffer.concat([
    dotnetString('Some Artist - Some Song'),
    ...chartFile.head,
    dotnetDate(INI_WRITTEN, 'local'), // chart last write
    Buffer.from([0]), // no song.ini timestamp
    ...chartFile.afterTimestamps,
    Buffer.from(HASH_A, 'hex'),
    metadata(layout, {
      indices: [0, 0, 0, 0, 0, 0, 0, 0, 0],
      albumTrack: 3,
      lengthMs: 197_500n,
      rating: 2,
      cleanVocals: true,
      parts: {
        [BAND]: [1, 4],
        [FIVE_FRET_GUITAR]: [31, 2],
        // Two harmony voices charted, which is what `VocalsCount` reads.
        [HARMONY_VOCALS]: [0b011, 0],
        [SIX_LANE_KEYS]: patches.sixLaneKeys ?? [0, -1],
      },
    }),
  ])

  const sngEntry = Buffer.concat([
    dotnetString('Packed.sng'),
    dotnetDate(SNG_WRITTEN, 'utc'),
    int32(1), // sng version
    Buffer.from([0]), // chart format
    Buffer.from(HASH_B, 'hex'),
    metadata(layout, {
      indices: [1, 0, 0, 0, 0, 0, 0, 0, 0],
      isMaster: false,
      // Never charted a track number, and a part that exists but is untiered.
      parts: { [FIVE_FRET_GUITAR]: [31, -1], [LEAD_VOCALS]: [1, 3] },
    }),
  ])

  const iniGroup = Buffer.concat([
    dotnetString(CHARTS_DIR),
    loopable([iniEntry]),
    loopable([sngEntry]),
  ])

  const conEntry = Buffer.concat([
    dotnetString('dtanode'),
    Buffer.from([0]), // index byte
    dotnetString('shortname'),
    Buffer.from(HASH_A, 'hex'),
    metadata(layout, { indices: [2, 0, 0, 0, 0, 0, 0, 0, 0] }),
  ])

  const conGroup = Buffer.concat([
    dotnetString(PACK_DIR),
    dotnetDate(CON_WRITTEN, 'local'), // root last write
    int32(0), // PackedCONEntry
    loopable([conEntry]),
  ])

  const updateDirectory = patches.corruptUpdate
    ? // A count promising more than the slice holds.
      Buffer.concat([dotnetString('updates'), int64(0n), int32(5)])
    : Buffer.concat([
        dotnetString('updates'),
        dotnetDate(CON_WRITTEN, 'local'), // songs_updates.dta
        int32(1),
        dotnetString('dtanode'),
        Buffer.from([1]),
        dotnetDate(UPDATE_MIDI_WRITTEN, 'local'),
      ])

  const unpackedUpgrades = Buffer.concat([
    dotnetString('upgrades'),
    dotnetDate(CON_WRITTEN, 'local'), // upgrades.dta
    int32(1),
    dotnetString('dtanode'),
    dotnetDate(UPGRADE_WRITTEN, 'local'),
  ])

  return Buffer.concat([
    int32(version),
    Buffer.from([0]), // fullDirectoryPlaylists
    stringTables,
    loopable([updateDirectory]),
    loopable([unpackedUpgrades]),
    loopable([]), // packed upgrades
    loopable([iniGroup]),
    loopable([conGroup]),
  ])
}

describe('songcache.bin', () => {
  it('reads ini, sng and CON entries out of a well-formed file', () => {
    const { songs } = parseSongCache(buildCacheFile(BASE_VERSION))

    assert.equal(songs.length, 3)

    assert.deepEqual(songs[0]?.ref, {
      hash: HASH_A,
      format: 'Ini',
      // The group's base directory joined to the entry's relative path.
      path: join(CHARTS_DIR, 'Some Artist - Some Song'),
    })

    assert.deepEqual(songs[1]?.ref, {
      hash: HASH_B,
      format: 'Sng',
      path: join(CHARTS_DIR, 'Packed.sng'),
    })

    assert.deepEqual(songs[2]?.ref, {
      hash: HASH_A,
      format: 'CON',
      path: PACK_DIR,
      subName: 'shortname',
      dtaName: 'dtanode',
    })
  })

  it('resolves each entry against the shared string tables', () => {
    const { songs } = parseSongCache(buildCacheFile(BASE_VERSION))

    // Three entries, three different titles, one artist string between them —
    // which is the whole reason the tables exist.
    assert.deepEqual(
      songs.map((song) => song.meta.name),
      ['Some Song', 'Packed Song', 'Con Song'],
    )
    for (const song of songs) {
      assert.equal(song.meta.artist, '<i>Some</i> Artist')
      assert.equal(song.meta.album, 'An Album')
      assert.equal(song.meta.year, '1984 (remaster)')
      assert.equal(song.meta.source, 'rb3dlc')
    }
  })

  it('reads the scalar metadata after the string indices', () => {
    const [ini, sng] = parseSongCache(buildCacheFile(BASE_VERSION)).songs

    assert.equal(ini?.meta.albumTrack, 3)
    assert.equal(ini?.meta.lengthMs, 197_500)
    assert.equal(ini?.meta.rating, 2)
    assert.equal(ini?.meta.isMaster, true)

    // An unset track number stays the sentinel here; `core/library.ts` is what
    // decides that means "no track", not this file.
    assert.equal(sng?.meta.albumTrack, INT_MAX)
    assert.equal(sng?.meta.isMaster, false)
  })

  it('reads both bytes of every part, absent and untiered being different', () => {
    const [ini, sng] = parseSongCache(buildCacheFile(BASE_VERSION)).songs

    assert.deepEqual(ini?.meta.parts.fiveFretGuitar, { subTracks: 31, intensity: 2 })
    assert.deepEqual(ini?.meta.parts.bandDifficulty, { subTracks: 1, intensity: 4 })
    assert.deepEqual(ini?.meta.parts.harmonyVocals, { subTracks: 0b011, intensity: 0 })
    // Absent: no subtracks at all.
    assert.deepEqual(ini?.meta.parts.proKeys, { subTracks: 0, intensity: -1 })
    // Charted but never given a tier — the case an `intensity`-only read loses.
    assert.deepEqual(sng?.meta.parts.fiveFretGuitar, { subTracks: 31, intensity: -1 })
  })

  it('skips the metadata tail it does not understand', () => {
    // Every entry above carries trailing junk after `SongRating`. The whole
    // premise of the parser is that the length prefix makes that safe, and the
    // entry after it still lands in the right place.
    const { songs } = parseSongCache(buildCacheFile(BASE_VERSION))
    assert.equal(songs[0]?.ref.hash, HASH_A)
    assert.equal(songs[1]?.ref.hash, HASH_B)
  })

  it("reads each entry's last write the way GetLastWriteTime does", () => {
    const [ini, sng, con] = parseSongCache(buildCacheFile(BASE_VERSION)).songs

    // Local and UTC kinds of the same file time land on the same instant.
    assert.equal(ini?.lastWrite, INI_WRITTEN)
    assert.equal(sng?.lastWrite, SNG_WRITTEN)
    // The latest of the package, its update's MIDI and its pro upgrade.
    assert.equal(con?.lastWrite, UPDATE_MIDI_WRITTEN)
  })

  it('loses only the date when a patch section is malformed', () => {
    const { songs } = parseSongCache(buildCacheFile(BASE_VERSION, { corruptUpdate: true }))

    assert.equal(songs.length, 3)
    // The upgrade section after the broken slice is still read.
    assert.equal(songs[2]?.lastWrite, UPGRADE_WRITTEN)
  })

  it('refuses a version it has not been checked against', () => {
    assert.throws(() => parseSongCache(buildCacheFile(19_990_101)), CacheFormatError)
  })

  it('accepts every version on the verified list', () => {
    for (const version of CACHE_VERSIONS) {
      const { songs, version: reported } = parseSongCache(buildCacheFile(version))
      assert.equal(reported, version)
      assert.equal(songs.length, 3)
    }
  })

  it('reads the same metadata either side of the field 26_08_21_00 inserted', () => {
    // The regression this file exists for. `YargGuid` sits between the `Source`
    // index and `IsMaster`, so every scalar after it moves — and none of them is
    // a value a reader could sanity-check. Wrong here means a library of wrong
    // durations and wrong track numbers, presented with total confidence.
    const before = parseSongCache(buildCacheFile(CLEAN_VOCALS_VERSION)).songs
    const after = parseSongCache(buildCacheFile(GUID_VERSION)).songs

    assert.deepEqual(after, before)
  })

  it('reads CleanVocals only from the versions that write it', () => {
    const [ini, sng] = parseSongCache(buildCacheFile(CLEAN_VOCALS_VERSION)).songs
    assert.equal(ini?.meta.cleanVocals, true)
    assert.equal(sng?.meta.cleanVocals, false)
    // Everything else in the run is unmoved by the byte after it.
    assert.equal(ini?.meta.rating, 2)

    // Before `26_08_12_00` the byte after `SongRating` is the start of the tail,
    // and a non-zero one at that. Reading it would call every chart clean.
    const [old] = parseSongCache(buildCacheFile(BASE_VERSION)).songs
    assert.equal(old?.meta.cleanVocals, false)
  })

  it('reports the layout it read, which is what says YARG can censor', () => {
    assert.equal(parseSongCache(buildCacheFile(BASE_VERSION)).layout.cleanVocals, false)
    assert.equal(parseSongCache(buildCacheFile(CLEAN_VOCALS_VERSION)).layout.cleanVocals, true)
  })

  it('reads past a YargGuid rather than off the end of it', () => {
    // The same file read as the version before the guid existed: the reader
    // takes the guid's first byte as `IsMaster`, its length as `AlbumTrack`,
    // and so on down. Nothing here throws — which is exactly why the version
    // stamp has to be the thing that decides, and not a heuristic.
    const guided = buildCacheFile(GUID_VERSION)
    guided.writeInt32LE(BASE_VERSION, 0)

    const [misread] = parseSongCache(guided).songs
    assert.notEqual(misread?.meta.lengthMs, 197_500)
  })

  it('reads the same songs from every layout since CleanVocals', () => {
    // Each layout change after it — the chart file name, the second `VideoLoop`
    // byte, the `SixLaneKeys` slot — moves something this reader reads, and
    // none of them throws when missed. The hash, the parts and the scalars all
    // have to come out the same.
    const reference = parseSongCache(buildCacheFile(CLEAN_VOCALS_VERSION)).songs

    for (const version of CACHE_VERSIONS.filter((v) => v >= CLEAN_VOCALS_VERSION)) {
      assert.deepEqual(parseSongCache(buildCacheFile(version)).songs, reference, `version ${version}`)
    }
  })

  it('skips the UltraStar fields between the timestamps and the hash', () => {
    // A duet's name is followed by its timestamp only when it is non-empty, so
    // both shapes are exercised: missing either one misplaces the hash.
    for (const version of CACHE_VERSIONS.filter((v) => v >= CHART_FILE_NAME_VERSION)) {
      const plain = parseSongCache(buildCacheFile(version)).songs
      for (const ultraStar of ['solo', 'duet'] as const) {
        const { songs } = parseSongCache(buildCacheFile(version, { ultraStar }))
        assert.deepEqual(songs, plain, `${ultraStar} at version ${version}`)
      }
    }
  })

  it('reads SixLaneKeys from the slot 26_12_01_01 inserted, and only there', () => {
    const [ini] = parseSongCache(buildCacheFile(SIX_LANE_KEYS_VERSION, { sixLaneKeys: [15, 3] })).songs
    assert.deepEqual(ini?.meta.parts.sixLaneKeys, { subTracks: 15, intensity: 3 })
    // Its neighbours either side are still themselves.
    assert.deepEqual(ini?.meta.parts.sixFretCoopGuitar, { subTracks: 0, intensity: -1 })
    assert.deepEqual(ini?.meta.parts.fourLaneDrums, { subTracks: 0, intensity: -1 })
    assert.deepEqual(ini?.meta.parts.harmonyVocals, { subTracks: 0b011, intensity: 0 })

    const [older] = parseSongCache(buildCacheFile(CHART_FILE_NAME_VERSION)).songs
    assert.deepEqual(older?.meta.parts.sixLaneKeys, { subTracks: 0, intensity: -1 })
  })

  it('refuses a relative path that escapes its group directory', () => {
    const escaping = Buffer.concat([
      dotnetString(ESCAPING_PATH),
      Buffer.from([0]),
      int64(0n),
      Buffer.from([0]),
      Buffer.from(HASH_A, 'hex'),
    ])

    const group = Buffer.concat([
      dotnetString(CHARTS_DIR),
      loopable([escaping]),
      loopable([]),
    ])

    const file = Buffer.concat([
      int32(BASE_VERSION),
      Buffer.from([0]),
      Buffer.concat(Array.from({ length: 9 }, () => lengthPrefixed(int32(0)))),
      loopable([]),
      loopable([]),
      loopable([]),
      loopable([group]),
      loopable([]),
    ])

    assert.deepEqual(parseSongCache(file).songs, [])
  })

  it('fails loudly rather than reading past the end of a truncated entry', () => {
    const truncated = buildCacheFile(BASE_VERSION).subarray(0, 120)
    assert.throws(() => parseSongCache(truncated), CacheFormatError)
  })
})

// --- The SNG mask ------------------------------------------------------------

describe('SNG mask', () => {
  /** `mask[i] = keys[i % 16] ^ i` — `SngMask.LoadMask`. */
  function buildMask(keys: Buffer): Buffer {
    const mask = Buffer.alloc(256)
    for (let i = 0; i < 256; i++) mask[i] = keys[i % 16]! ^ i
    return mask
  }

  it('derives 256 bytes from 16 keys', () => {
    const keys = Buffer.from(Array.from({ length: 16 }, (_, i) => i * 7 + 3))
    const mask = buildMask(keys)

    assert.equal(mask.length, 256)
    // Index 0 is the key untouched, because 0 XOR anything is that thing.
    assert.equal(mask[0], keys[0])
    assert.equal(mask[1], keys[1]! ^ 1)
    assert.equal(mask[16], keys[0]! ^ 16)
    assert.equal(mask[255], keys[15]! ^ 255)
  })

  it('round-trips a payload, with the mask restarting at each listing', () => {
    const keys = Buffer.from(Array.from({ length: 16 }, (_, i) => 0xa0 + i))
    const mask = buildMask(keys)

    const plain = Buffer.from('notes.mid contents, longer than the 256-byte mask '.repeat(8))
    const cipher = Buffer.from(plain)
    for (let i = 0; i < cipher.length; i++) cipher[i] = cipher[i]! ^ mask[i & 0xff]!

    assert.notDeepEqual(cipher, plain)

    const back = Buffer.from(cipher)
    for (let i = 0; i < back.length; i++) back[i] = back[i]! ^ mask[i & 0xff]!

    assert.deepEqual(back, plain)
  })
})

// --- The .yargsong cipher ----------------------------------------------------

describe('.yargsong key derivation', () => {
  const set = Buffer.from([3, 141, 59, 26, 53, 89, 79, 32, 38, 46, 26, 43, 38, 32, 79])

  it('is stable for a given seed and set', () => {
    const first = deriveYargSongKey(200, set)
    const second = deriveYargSongKey(200, set)

    assert.notEqual(first, null)
    assert.deepEqual(first, second)
  })

  it('produces different keys for different seeds', () => {
    const a = deriveYargSongKey(1, set)
    const b = deriveYargSongKey(2, set)

    assert.notEqual(a, null)
    assert.notEqual(b, null)
    assert.notDeepEqual(a, b)
  })

  it('keeps every value inside int32', () => {
    // The C# is `unchecked`, so the values wrap rather than growing. A JS number
    // that has drifted past 2^31 is the exact bug this file exists to prevent.
    for (const seed of [0, 1, 127, 128, 200, 251, 255]) {
      const key = deriveYargSongKey(seed, set)
      assert.notEqual(key, null, `seed ${seed}`)

      for (const value of [key!.a, key!.b, key!.c]) {
        assert.ok(Number.isInteger(value), `seed ${seed}: ${value} is not an integer`)
        assert.equal(value, value | 0, `seed ${seed}: ${value} escaped int32`)
      }
    }
  })

  it('matches the reference values from a real file header', () => {
    /*
     * Taken from an actual `.yargsong` in the YARG setlist: seed `0xFB` with
     * the fifteen bytes that follow it. The expected values were confirmed by
     * decrypting that file and finding a valid SNG package behind them.
     *
     * This is the vector that catches a 64-bit slip: the arithmetic overflows
     * several times on the way here, and any of those going unwrapped changes
     * `a`, `b` and `c` together.
     */
    const header = Buffer.from('4fd60f3ed859de6aebaf187f34bef2', 'hex')
    assert.deepEqual(deriveYargSongKey(0xfb, header), { a: 3451, b: -3211, c: 3115 })
  })

  it('round-trips a payload through the stream cipher', () => {
    const key = { a: 3451, b: -3211, c: 3115 }

    const plain = Buffer.from('SNGPKG\u0001\u0000\u0000\u0000 and then some payload bytes')
    const cipher = Buffer.from(plain)

    // Encrypting is the inverse of `decipherYargSong`: `(plain ^ a) + p*c + b`.
    for (let i = 0; i < cipher.length; i++) {
      cipher[i] = (((cipher[i]! ^ key.a) + Math.imul(i, key.c) + key.b) | 0) & 0xff
    }

    assert.deepEqual(decipherYargSong(Buffer.from(cipher), 0, key), plain)
  })

  it('is position-dependent, so a chunked read must pass its offset', () => {
    const key = { a: 11, b: -7, c: 5 }
    const bytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])

    // A fresh copy per call: `decipherYargSong` works in place, and a
    // `subarray` is a view — deciphering one would corrupt the others.
    const whole = decipherYargSong(Buffer.from(bytes), 0, key)
    const tailAtZero = decipherYargSong(Buffer.from(bytes.subarray(4)), 0, key)
    const tailAtFour = decipherYargSong(Buffer.from(bytes.subarray(4)), 4, key)

    // Deciphering the second half as though it were the first is the bug this
    // guards: same length, wrong bytes, no error anywhere.
    assert.notDeepEqual(tailAtZero, whole.subarray(4))
    assert.deepEqual(tailAtFour, whole.subarray(4))
  })

  it('declines a short cipher set rather than reading past it', () => {
    assert.equal(deriveYargSongKey(200, Buffer.from([1, 2, 3])), null)
  })
})

// --- STFS block addressing ---------------------------------------------------

describe('calculateBlockLocation', () => {
  const FIRST = 0xc000
  const BLOCK = 0x1000

  it('places the first blocks straight after the header', () => {
    assert.equal(calculateBlockLocation(0, 0), FIRST)
    assert.equal(calculateBlockLocation(1, 0), FIRST + BLOCK)
    assert.equal(calculateBlockLocation(169, 0), FIRST + 169 * BLOCK)
  })

  it('skips the hash blocks that precede each section', () => {
    /*
     * The adjustment is `(blockNum / 170) + 1` — a running count of the hash
     * blocks passed, not one per section boundary. At block 170 that is two,
     * which reads as off-by-one until you notice `0xC000` already accounts for
     * the tables in front of the *first* data block.
     *
     * Stated as literals rather than re-deriving the formula, so that a change
     * to the implementation has to be argued with rather than mirrored.
     */
    assert.equal(calculateBlockLocation(170, 0), FIRST + (170 + 2) * BLOCK)

    // `shift` 1 means two hash tables everywhere the entry ID says so, which
    // doubles the adjustment rather than adding to it.
    assert.equal(calculateBlockLocation(170, 1), FIRST + (170 + 4) * BLOCK)
  })

  it('adds a second skip at the 170-squared boundary', () => {
    const squared = 170 * 170

    // 171 level-one tables passed, plus 2 for the level-two boundary.
    assert.equal(calculateBlockLocation(squared, 0), FIRST + (squared + 171 + 2) * BLOCK)
    assert.equal(calculateBlockLocation(squared, 1), FIRST + (squared + 342 + 4) * BLOCK)
  })

  it('is monotonic, so the blocks of a file never address backwards', () => {
    let previous = -1
    for (const block of [0, 1, 169, 170, 171, 339, 340, 28_900, 28_901, 60_000]) {
      const location = calculateBlockLocation(block, 1)
      assert.ok(location > previous, `block ${block} went backwards`)
      previous = location
    }
  })
})

// --- .png_xbox ---------------------------------------------------------------

/** A synthetic `.png_xbox` header plus `payload` bytes. */
function dxtFile(width: number, height: number, dxt1: boolean, payload: Buffer): Buffer {
  const header = Buffer.alloc(32)
  header[1] = dxt1 ? 0x04 : 0x08
  header.writeInt32LE(dxt1 ? 0x08 : 0x00, 2)
  header.writeInt16LE(width, 7)
  header.writeInt16LE(height, 9)
  return Buffer.concat([header, payload])
}

describe('.png_xbox header', () => {
  it('reads the unaligned width and height', () => {
    assert.deepEqual(readDxtHeader(dxtFile(512, 256, false, Buffer.alloc(0))), {
      width: 512,
      height: 256,
      dxt1: false,
    })
  })

  it('calls it DXT1 only when both marker fields agree', () => {
    assert.equal(readDxtHeader(dxtFile(64, 64, true, Buffer.alloc(0)))?.dxt1, true)
    assert.equal(readDxtHeader(dxtFile(64, 64, false, Buffer.alloc(0)))?.dxt1, false)

    // Right bits-per-pixel, wrong format word: DXT5, per `TransferDXT`.
    const mixed = dxtFile(64, 64, true, Buffer.alloc(0))
    mixed.writeInt32LE(0x09, 2)
    assert.equal(readDxtHeader(mixed)?.dxt1, false)
  })

  it('computes the mip-0 payload size from the block count', () => {
    assert.equal(expectedPayloadBytes({ width: 256, height: 256, dxt1: true }), 64 * 64 * 8)
    assert.equal(expectedPayloadBytes({ width: 512, height: 512, dxt1: false }), 128 * 128 * 16)
    // Non-multiples of four round up to a whole block.
    assert.equal(expectedPayloadBytes({ width: 5, height: 5, dxt1: true }), 2 * 2 * 8)
  })

  it('declines a header that is too short or claims no size', () => {
    assert.equal(readDxtHeader(Buffer.alloc(8)), null)
    assert.equal(readDxtHeader(dxtFile(0, 64, true, Buffer.alloc(0))), null)
  })

  it('declines a payload too short for the size it claims', () => {
    assert.equal(decodeDxt(dxtFile(256, 256, true, Buffer.alloc(16))), null)
  })

  it('decodes a solid DXT1 block, undoing the Xbox byte order', () => {
    // One 4x4 block of pure red. 0xF800 is 5-6-5 red; the payload is written
    // byte-swapped because that is how the Xbox stores it.
    const block = Buffer.alloc(8)
    block.writeUInt16LE(0xf800, 0)
    block.writeUInt16LE(0xf800, 2)
    // Indices all zero: every texel takes colour 0.

    const swapped = Buffer.from(block)
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const t = swapped[i]!
      swapped[i] = swapped[i + 1]!
      swapped[i + 1] = t
    }

    const image = decodeDxt(dxtFile(4, 4, true, swapped))
    assert.notEqual(image, null)
    assert.equal(image!.rgba.length, 4 * 4 * 4)

    for (let texel = 0; texel < 16; texel++) {
      const at = texel * 4
      assert.equal(image!.rgba[at], 255, 'red')
      assert.equal(image!.rgba[at + 1], 0, 'green')
      assert.equal(image!.rgba[at + 2], 0, 'blue')
      assert.equal(image!.rgba[at + 3], 255, 'alpha is opaque for DXT1')
    }
  })
})

// --- songs.dta ---------------------------------------------------------------

describe('songs.dta', () => {
  const sample = `
    ;a comment about the pack
    (betteroffalone
       (name "Better Off Alone")
       (song
         (name "songs/betteroffalone/betteroffalone")
         (pans (-1.0  1.0  -1.0 1.0))
         (vols (-0.5 -0.5   0.0 0.0))
         (crowd_channels (2 3))
       )
       (song_length 218400)
       (preview 89352 119352)
    )
    ('quoted-name'
       (song (name "songs/other/other"))
       (preview 1000 2000)
    )
  `

  it('finds a song by its plain shortname', () => {
    const node = findSongNode(parseDta(sample), 'betteroffalone')
    assert.notEqual(node, null)
  })

  it("finds a song whose name is written as a quoted symbol", () => {
    // Real packages write `'miku'`, and keeping the quotes in the token meant
    // those songs never matched their own subName.
    assert.notEqual(findSongNode(parseDta(sample), 'quoted-name'), null)
  })

  it('skips a leading byte-order mark', () => {
    assert.notEqual(findSongNode(parseDta(`\ufeff${sample}`), 'betteroffalone'), null)
  })

  it('reads the preview window, pans, vols and crowd channels', () => {
    const node = findSongNode(parseDta(sample), 'betteroffalone')!
    const audio = readSongAudio(node)

    assert.deepEqual(audio.preview, { start: 89352, end: 119352 })
    assert.deepEqual(audio.pans, [-1, 1, -1, 1])
    assert.deepEqual(audio.vols, [-0.5, -0.5, 0, 0])
    assert.deepEqual(audio.crowdChannels, [2, 3])
  })

  it('ignores comments, including ones that follow a value', () => {
    const withComments = '(song (preview 100 200) ;(preview 999 999)\n)'
    assert.deepEqual(getNumbers(parseDta(withComments)[0] as string[], 'preview'), [100, 200])
  })

  it('does not throw on an unterminated list', () => {
    assert.doesNotThrow(() => parseDta('(song (name "x"'))
  })

  it('does not throw on a stray closing paren', () => {
    assert.doesNotThrow(() => parseDta('))))(song)'))
  })
})

describe('mogg downmix', () => {
  it('places channels by constant power and applies the volume in dB', () => {
    const filter = buildPanFilter([-1, 1], [0, 0])
    assert.match(filter!, /^pan=stereo\|c0=/)
    // Hard left contributes only to c0, hard right only to c1.
    assert.match(filter!, /c0=1\.0000\*c0/)
    assert.match(filter!, /c1=1\.0000\*c1/)
  })

  it('leaves the crowd track out', () => {
    const filter = buildPanFilter([-1, 1, -1, 1], [0, 0, 0, 0], [2, 3])
    assert.ok(!filter!.includes('c2'), 'crowd channel 2 leaked into the mix')
    assert.ok(!filter!.includes('c3'), 'crowd channel 3 leaked into the mix')
  })

  it('has nothing to say about a mogg with no pan data', () => {
    assert.equal(buildPanFilter([], []), null)
  })
})

// --- The preview window ------------------------------------------------------

describe('previewWindow', () => {
  // Every branch of `PreviewContext.Create`, which is what decides whether a
  // preview starts where the charter meant it to.

  it('defaults to 0:20-0:50 when neither bound is usable', () => {
    assert.deepEqual(previewWindow({ startMs: -1, endMs: -1, lengthSeconds: 240 }), {
      start: 20,
      duration: 30,
    })
  })

  it('centres a 30s window in a song too short for 0:50', () => {
    assert.deepEqual(previewWindow({ startMs: -1, endMs: -1, lengthSeconds: 40 }), {
      start: 5,
      duration: 30,
    })
  })

  it('takes the whole song when it is shorter than 30s', () => {
    assert.deepEqual(previewWindow({ startMs: -1, endMs: -1, lengthSeconds: 22 }), {
      start: 0,
      duration: 22,
    })
  })

  it('honours a usable start, running 30s from it', () => {
    assert.deepEqual(previewWindow({ startMs: 60_000, endMs: -1, lengthSeconds: 240 }), {
      start: 60,
      duration: 30,
    })
  })

  it('honours an explicit start and end', () => {
    assert.deepEqual(previewWindow({ startMs: 89_352, endMs: 119_352, lengthSeconds: 218.4 }), {
      start: 89.352,
      duration: 30,
    })
  })

  it('clamps an end past the song to the song', () => {
    assert.deepEqual(previewWindow({ startMs: 230_000, endMs: 300_000, lengthSeconds: 240 }), {
      start: 230,
      duration: 10,
    })
  })

  it('substitutes 30s for an end that does not follow its start', () => {
    assert.deepEqual(previewWindow({ startMs: 60_000, endMs: 30_000, lengthSeconds: 240 }), {
      start: 60,
      duration: 30,
    })
  })

  it('backs up 30s from an end given on its own', () => {
    assert.deepEqual(previewWindow({ startMs: -1, endMs: 100_000, lengthSeconds: 240 }), {
      start: 70,
      duration: 30,
    })
  })

  it('does not back up past the start of the song', () => {
    assert.deepEqual(previewWindow({ startMs: -1, endMs: 10_000, lengthSeconds: 240 }), {
      start: 0,
      duration: 10,
    })
  })

  it('falls back to the default when the start is past the end of the song', () => {
    // A charter's typo — `preview_start_time` in samples rather than ms, say.
    assert.deepEqual(previewWindow({ startMs: 9_000_000, endMs: -1, lengthSeconds: 240 }), {
      start: 20,
      duration: 30,
    })
  })
})

describe('chooseAudio', () => {
  /** A chart folder holding exactly these files. */
  const chart = (...names: string[]) => {
    const files = new Set(names)
    return (name: string) => files.has(name)
  }

  /** Every file name that matters, in the shape In Bloom ships plus the rest. */
  const everything = chart(
    'preview.ogg',
    'preview_clean.ogg',
    'song.opus',
    'song_clean.opus',
    'guitar.opus',
    'vocals.opus',
    'vocals_1.opus',
    'vocals_clean.opus',
    'vocals_explicit.opus',
    'crowd.ogg',
    'crowd_clean.ogg',
    'crowd_explicit.ogg',
  )

  it('plays a pre-YARG-censorship chart exactly as before', () => {
    // The release-channel regression check: a `legacy` mix must ignore every
    // `_clean` and `_explicit` file, because the YARG playing it does.
    assert.deepEqual(chooseAudio(everything, 'legacy'), { preview: 'preview.ogg' })

    const stems = chart('song.opus', 'vocals.opus', 'vocals_clean.opus', 'vocals_explicit.opus', 'crowd.ogg')
    assert.deepEqual(chooseAudio(stems, 'legacy'), { stems: ['song.opus', 'vocals.opus'] })
  })

  it('uses the clean preview file, and only that one, when censoring', () => {
    assert.deepEqual(chooseAudio(everything, 'censored'), { preview: 'preview_clean.ogg' })
    assert.deepEqual(chooseAudio(everything, 'uncensored'), { preview: 'preview.ogg' })
  })

  it('mixes stems rather than trust an unlabelled preview when censoring', () => {
    // YARG cannot know `preview.ogg` is clean, so it does not use it.
    const choice = chooseAudio(chart('preview.ogg', 'song.opus', 'vocals_clean.opus'), 'censored')
    assert.deepEqual(choice, { stems: ['vocals_clean.opus', 'song.opus'] })
  })

  it('replaces a whole stem group with its clean stem', () => {
    // `vocals_clean` loads as `SongStem.Vocals`, which is what `vocals`,
    // `vocals_1` and `vocals_2` load as too — so all three give way to it.
    const stems = chart(
      'song.opus',
      'song_clean.opus',
      'guitar.opus',
      'vocals.opus',
      'vocals_1.opus',
      'vocals_2.opus',
      'vocals_clean.opus',
      'crowd_clean.ogg',
    )
    assert.deepEqual(chooseAudio(stems, 'censored'), {
      stems: ['song_clean.opus', 'vocals_clean.opus', 'guitar.opus'],
    })
  })

  it('leaves a group alone when it has no clean stem', () => {
    // In Bloom's shape: clean vocals, an ordinary backing track.
    const stems = chart('song.opus', 'guitar.opus', 'vocals.opus', 'vocals_clean.opus')
    assert.deepEqual(chooseAudio(stems, 'censored'), {
      stems: ['vocals_clean.opus', 'song.opus', 'guitar.opus'],
    })
    // And the same chart uncensored is the explicit take, `vocals_clean` unused.
    assert.deepEqual(chooseAudio(stems, 'uncensored'), {
      stems: ['song.opus', 'guitar.opus', 'vocals.opus'],
    })
  })

  it('layers the explicit stems on top when not censoring', () => {
    const stems = chart('song.opus', 'vocals.opus', 'vocals_explicit.opus', 'vocals_2_explicit.ogg')
    assert.deepEqual(chooseAudio(stems, 'uncensored'), {
      stems: ['song.opus', 'vocals.opus', 'vocals_explicit.opus', 'vocals_2_explicit.ogg'],
    })
    assert.deepEqual(chooseAudio(stems, 'censored'), { stems: ['song.opus', 'vocals.opus'] })
  })

  it('never mixes the crowd, in any of its variants', () => {
    const crowd = chart('song.opus', 'crowd.ogg', 'crowd_clean.ogg', 'crowd_explicit.ogg')
    for (const mix of ['legacy', 'uncensored', 'censored'] as const) {
      assert.deepEqual(chooseAudio(crowd, mix), { stems: ['song.opus'] })
    }
  })

  it('takes the first extension present for each stem, as TryLoadStem does', () => {
    const stems = chart('vocals_clean.ogg', 'vocals_clean.mp3', 'vocals_clean.opus')
    assert.deepEqual(chooseAudio(stems, 'censored'), { stems: ['vocals_clean.opus'] })
  })

  it('has nothing to offer a chart with no audio', () => {
    assert.equal(chooseAudio(chart('notes.mid', 'song.ini'), 'censored'), null)
  })
})

describe('previewVariant', () => {
  it('keeps the original file name wherever the mix cannot differ', () => {
    // An install that never runs a censoring YARG keeps its whole cache.
    assert.equal(previewVariant('Ini', 'legacy'), 'base')
    assert.equal(previewVariant('Sng', 'legacy'), 'base')
    // A mogg sounds the same under any mix, and extracting it twice is the
    // most expensive preview there is.
    assert.equal(previewVariant('CON', 'censored'), 'base')
    assert.equal(previewVariant('ExCON', 'uncensored'), 'base')
  })

  it('gives each censorship-aware mix its own file', () => {
    assert.equal(previewVariant('Ini', 'uncensored'), 'full')
    assert.equal(previewVariant('Sng', 'censored'), 'clean')
  })
})

// --- HTTP range --------------------------------------------------------------

describe('parseRange', () => {
  // iOS Safari will not play an <audio> source from a server that ignores
  // these, which makes this the difference between previews working on a phone
  // and not.

  it('ignores a request with no range', () => {
    assert.equal(parseRange(undefined, 1000), null)
    assert.equal(parseRange('', 1000), null)
  })

  it('reads a bounded range', () => {
    assert.deepEqual(parseRange('bytes=0-1023', 5000), { start: 0, end: 1023 })
    assert.deepEqual(parseRange('bytes=100-199', 5000), { start: 100, end: 199 })
  })

  it('reads an open-ended range as running to the last byte', () => {
    assert.deepEqual(parseRange('bytes=100-', 5000), { start: 100, end: 4999 })
  })

  it('reads a suffix range as the final N bytes', () => {
    assert.deepEqual(parseRange('bytes=-500', 5000), { start: 4500, end: 4999 })
    // Longer than the file: the whole file, not a negative offset.
    assert.deepEqual(parseRange('bytes=-9000', 5000), { start: 0, end: 4999 })
  })

  it('clamps an end past the file', () => {
    assert.deepEqual(parseRange('bytes=4000-9999', 5000), { start: 4000, end: 4999 })
  })

  it('reports a start past the file as unsatisfiable', () => {
    assert.equal(parseRange('bytes=5000-', 5000), 'unsatisfiable')
    assert.equal(parseRange('bytes=6000-7000', 5000), 'unsatisfiable')
  })

  it('reports a backwards range as unsatisfiable', () => {
    assert.equal(parseRange('bytes=900-100', 5000), 'unsatisfiable')
  })

  it('ignores a multi-range request rather than answering it wrongly', () => {
    // Legal, and would need a multipart body. No browser sends one for media
    // playback; answering with the whole file is a valid response.
    assert.equal(parseRange('bytes=0-99,200-299', 5000), null)
  })

  it('ignores a unit it does not speak', () => {
    assert.equal(parseRange('items=0-10', 5000), null)
  })
})
