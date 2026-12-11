/**
 * Source resolution tests, one rule of `SongSources.cs` each.
 *
 * The registry here is a miniature of OpenSource's shape, not a copy: what is
 * under test is the precedence between layers, and every case needs to be able
 * to say which layer an answer came from.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { SourceIconOverrides } from '@shared/types'
import { buildSourceResolver, type BundledRegistry } from './sourceTable'

const BUNDLED: BundledRegistry = {
  sources: [
    { ids: ['$DEFAULT$'], names: { 'en-US': 'Custom/Unknown' }, icon: 'custom', type: 'custom' },
    { ids: ['rb3', 'rb3dlc'], names: { 'en-US': 'Rock Band 3' }, icon: 'rb3', type: 'rb' },
    { ids: ['gh2'], names: { 'en-US': 'Guitar Hero II' }, icon: 'gh2', type: 'gh' },
  ],
  icons: { custom: '/b/custom.png', rb3: '/b/rb3.png', gh2: '/b/gh2.png', generic: '/b/generic.png' },
}

const overrides = (partial: Partial<SourceIconOverrides>): SourceIconOverrides => ({
  index: null,
  icons: {},
  loose: [],
  ...partial,
})

describe('buildSourceResolver — bundled registry alone', () => {
  const resolve = buildSourceResolver(BUNDLED, null)

  it('resolves every id of an entry, ignoring case', () => {
    assert.deepEqual(resolve('RB3DLC'), { name: 'Rock Band 3', iconUrl: '/b/rb3.png' })
  })

  it('draws an unclaimed id as $DEFAULT$, not a generic badge', () => {
    const fallback = { name: 'Custom/Unknown', iconUrl: '/b/custom.png' }
    assert.deepEqual(resolve('fnfestival'), fallback)
    assert.deepEqual(resolve('Unknown Source'), fallback)
    assert.deepEqual(resolve(''), fallback)
  })
})

describe('buildSourceResolver — a custom index.json', () => {
  it('names sources the registry does not have', () => {
    const resolve = buildSourceResolver(
      BUNDLED,
      overrides({
        index: [{ ids: ['fnfestival'], names: { 'en-US': 'Fortnite Festival' }, icon: 'fnfestival', type: 'game' }],
        icons: { fnfestival: '/c/fn.png' },
        loose: ['fnfestival'],
      }),
    )
    assert.deepEqual(resolve('fnfestival'), { name: 'Fortnite Festival', iconUrl: '/c/fn.png' })
  })

  it('wins an id over the registry', () => {
    const resolve = buildSourceResolver(
      BUNDLED,
      overrides({ index: [{ ids: ['RB3'], names: { 'en-US': 'Mine' }, icon: 'gh2', type: 'custom' }] }),
    )
    assert.deepEqual(resolve('rb3'), { name: 'Mine', iconUrl: '/b/gh2.png' })
    assert.equal(resolve('rb3dlc').name, 'Rock Band 3')
  })

  it('switches loose PNGs off as sources', () => {
    const resolve = buildSourceResolver(BUNDLED, overrides({ index: [], loose: ['stagetour'] }))
    assert.equal(resolve('stagetour').name, 'Custom/Unknown')
  })

  it('still lets a top-level PNG replace an icon by name', () => {
    const resolve = buildSourceResolver(BUNDLED, overrides({ index: [], icons: { rb3: '/c/rb3.png' } }))
    assert.equal(resolve('rb3dlc').iconUrl, '/c/rb3.png')
  })

  it('can replace the fallback itself', () => {
    const resolve = buildSourceResolver(BUNDLED, overrides({ index: [], icons: { custom: '/c/custom.png' } }))
    assert.equal(resolve('nobody').iconUrl, '/c/custom.png')
  })
})

describe('buildSourceResolver — loose PNGs without an index.json', () => {
  it('makes each one a source named after its file', () => {
    const resolve = buildSourceResolver(
      BUNDLED,
      overrides({ icons: { stagetour: '/c/st.png' }, loose: ['stagetour'] }),
    )
    assert.deepEqual(resolve('StageTour'), { name: 'stagetour', iconUrl: '/c/st.png' })
  })

  it('repoints every id of an existing entry at a PNG named after one of them', () => {
    const resolve = buildSourceResolver(
      BUNDLED,
      overrides({ icons: { rb3dlc: '/c/dlc.png' }, loose: ['rb3dlc'] }),
    )
    assert.deepEqual(resolve('rb3'), { name: 'Rock Band 3', iconUrl: '/c/dlc.png' })
  })

  it('registers a nested PNG whose art YARG cannot then find', () => {
    const resolve = buildSourceResolver(BUNDLED, overrides({ loose: ['nested'] }))
    assert.deepEqual(resolve('nested'), { name: 'nested', iconUrl: null })
  })

  it('leaves the shared registry untouched for the next build', () => {
    buildSourceResolver(BUNDLED, overrides({ loose: ['rb3dlc'] }))
    assert.equal(buildSourceResolver(BUNDLED, null)('rb3').iconUrl, '/b/rb3.png')
  })
})
