/**
 * Song sources: the raw id a chart declares → display name and icon.
 *
 * The song cache stores the chart's internal source id, so the library arrives
 * full of strings like `rb3dlc`, `gh2` and `RB4`. YARG resolves those through
 * **OpenSource**, a public-domain registry it downloads at runtime, and through
 * the player's own `custom/icons` folder ahead of it. YASS bakes OpenSource into
 * the bundle from the `vendor/opensource` submodule, and gets the custom folder
 * from the server (`server/src/core/sourceIcons.ts`). The rules that combine
 * the two are YARG's, ported in `sourceTable.ts`.
 *
 * Module state rather than React context, because the callers include pure
 * functions — grouping, the index rail, filter tokens — that run outside any
 * component. `useLibrary` applies the overrides before it hands out the library
 * they arrived with, so everything memoized on that library re-resolves.
 */

import type { SourceIconOverrides, SourceRegistryEntry } from '@shared/types'
import baseIndex from '@opensource/base/index.json'
import extraIndex from '@opensource/extra/index.json'
import { buildSourceResolver, type BundledRegistry, type SongSource } from './sourceTable'

export type { SongSource }

function iconUrls(modules: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(modules).map(([path, url]) => [
      path.slice(path.lastIndexOf('/') + 1).replace(/\.png$/, ''),
      url as string,
    ]),
  )
}

/**
 * Vite fingerprints each icon, so they inherit the year-long immutable cache the
 * server puts on `/assets/`. They are only fetched when a row actually renders
 * one.
 */
const BUNDLED: BundledRegistry = {
  sources: [...baseIndex.sources, ...extraIndex.sources] as SourceRegistryEntry[],
  icons: {
    ...iconUrls(
      import.meta.glob('@opensource/extra/icons/*.png', { eager: true, query: '?url', import: 'default' }),
    ),
    ...iconUrls(
      import.meta.glob('@opensource/base/icons/*.png', { eager: true, query: '?url', import: 'default' }),
    ),
  },
}

let resolver = buildSourceResolver(BUNDLED, null)

/** Layer the player's `custom/icons` over the bundled registry; null for none. */
export function applySourceOverrides(overrides: SourceIconOverrides | null): void {
  resolver = buildSourceResolver(BUNDLED, overrides)
}

/** Resolve a raw source id. Never fails: an unknown id resolves as YARG's `$DEFAULT$`. */
export function resolveSource(raw: string): SongSource {
  return resolver(raw)
}

/** Just the name, for places that have no room for a badge. */
export function sourceName(raw: string): string {
  return resolver(raw).name
}
