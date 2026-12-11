/**
 * Source id → name and icon, by YARG's rules.
 *
 * A port of `ReadSources` and `LoadSprite` in YARG's `Assets/Script/Song/SongSources.cs`,
 * kept apart from `sources.ts` so it runs without Vite and can be tested. Two
 * layers go in: OpenSource as the client ships it, and the player's own
 * `custom/icons` folder as the server reads it.
 *
 * The rules, in the order YARG applies them. Each one is visible in the result:
 *
 *  1. The custom `index.json`, if any, is read first, and the first entry to
 *     claim an id keeps it. Ids are compared ignoring case.
 *  2. Then OpenSource, `base` before `extra`.
 *  3. Only when there is **no** custom `index.json`, every PNG in the folder,
 *     subfolders included, is a source in its own right: id, name and icon all
 *     the file's name. A PNG named after an id that already exists does not
 *     replace that source. It repoints the source's icon at itself, and YARG
 *     shares one object among all of an entry's ids, so `rb3.png` repaints
 *     `rb3dlc` too.
 *  4. An icon is looked up by name in the custom folder's top level first, then
 *     OpenSource's. So a custom PNG named after an icon replaces it everywhere,
 *     whether or not there is a custom `index.json`.
 *  5. An id nobody claimed is `$DEFAULT$`, which OpenSource defines as
 *     "Custom/Unknown". That includes the `Unknown Source` YARG writes for a
 *     chart that names none.
 *
 * An icon that cannot be found is `null`, and YARG draws nothing in its place.
 */

import type { SourceIconOverrides, SourceRegistryEntry } from '@shared/types'

export interface SongSource {
  /** Human-readable name, e.g. `Rock Band 3 DLC`. */
  name: string
  /** Icon URL, or null when the source has no art anywhere. */
  iconUrl: string | null
}

export interface BundledRegistry {
  /** `base` entries, then `extra`. */
  sources: readonly SourceRegistryEntry[]
  /** Icon name → URL, `base` winning over `extra` as YARG's search order does. */
  icons: Readonly<Record<string, string>>
}

export type SourceResolver = (raw: string) => SongSource

const DEFAULT_KEY = '$default$'

interface Parsed {
  names: Record<string, string>
  icon: string
}

export function buildSourceResolver(
  bundled: BundledRegistry,
  overrides: SourceIconOverrides | null,
): SourceResolver {
  const byId = new Map<string, Parsed>()

  const claim = (entries: readonly SourceRegistryEntry[]) => {
    for (const entry of entries) {
      const parsed: Parsed = { names: entry.names, icon: entry.icon }
      for (const id of entry.ids) {
        const key = id.toLowerCase()
        if (!byId.has(key)) byId.set(key, parsed)
      }
    }
  }

  if (overrides?.index) claim(overrides.index)
  claim(bundled.sources)

  if (overrides !== null && overrides.index === null) {
    for (const name of overrides.loose) {
      const existing = byId.get(name.toLowerCase())
      if (existing !== undefined) existing.icon = name
      else byId.set(name.toLowerCase(), { names: { 'en-US': name }, icon: name })
    }
  }

  const iconUrl = (icon: string): string | null =>
    overrides?.icons[icon.toLowerCase()] ?? bundled.icons[icon] ?? null

  const toSource = (parsed: Parsed): SongSource => ({
    // YARG reads `en-US` and nothing else; the registry requires it.
    name: parsed.names['en-US'] ?? Object.values(parsed.names)[0] ?? parsed.icon,
    iconUrl: iconUrl(parsed.icon),
  })

  const resolved = new Map<string, SongSource>()

  return (raw) => {
    const key = raw.toLowerCase()
    const cached = resolved.get(key)
    if (cached !== undefined) return cached

    const parsed = byId.get(key) ?? byId.get(DEFAULT_KEY)
    const source = parsed !== undefined ? toSource(parsed) : { name: raw, iconUrl: null }
    resolved.set(key, source)
    return source
  }
}
