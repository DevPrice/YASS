/**
 * Reading `custom/icons`. The precedence rules are tested where they live, in
 * `client/src/lib/sourceTable.test.ts`; this is only what the server hands over.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { loadSourceIcons, NO_SOURCE_ICONS, parseLenientJson } from './sourceIcons.js'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe('loadSourceIcons', () => {
  let dir = ''

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'yass-icons-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('reads a missing folder as no overrides', async () => {
    assert.equal(await loadSourceIcons(join(dir, 'absent')), NO_SOURCE_ICONS)
  })

  it('serves top-level PNGs by digest, keyed by lowercased name', async () => {
    await writeFile(join(dir, 'FnFestival.png'), PNG)

    const loaded = await loadSourceIcons(dir)
    const url = loaded.overrides.icons['fnfestival'] ?? ''
    assert.ok(url.startsWith('/api/source-icons/'))
    assert.deepEqual(loaded.files.get(url.slice('/api/source-icons/'.length)), PNG)
    assert.deepEqual(loaded.overrides.loose, ['FnFestival'])
    assert.equal(loaded.overrides.index, null)
  })

  it('lists nested PNGs as names only', async () => {
    await mkdir(join(dir, 'packs'))
    await writeFile(join(dir, 'packs', 'nested.png'), PNG)
    await writeFile(join(dir, 'top.png'), PNG)

    const loaded = await loadSourceIcons(dir)
    assert.deepEqual(loaded.overrides.loose, ['top', 'nested'])
    assert.deepEqual(Object.keys(loaded.overrides.icons), ['top'])
  })

  it('reads index.json, dropping entries YARG could not use', async () => {
    await writeFile(
      join(dir, 'index.json'),
      JSON.stringify({
        type: 'extra',
        sources: [
          { ids: ['stagetour'], names: { 'en-US': 'Stage Tour' }, icon: 'stagetour', type: 'game' },
          { names: { 'en-US': 'No ids' }, icon: 'x' },
        ],
      }),
    )

    const { overrides } = await loadSourceIcons(dir)
    assert.deepEqual(overrides.index?.map((entry) => entry.ids), [['stagetour']])
  })

  it('reads a broken index.json as present and empty', async () => {
    await writeFile(join(dir, 'index.json'), '{ "sources": [')
    assert.deepEqual((await loadSourceIcons(dir)).overrides.index, [])
  })

  it('moves the fingerprint when an icon is replaced', async () => {
    await writeFile(join(dir, 'a.png'), PNG)
    const before = await loadSourceIcons(dir)
    await writeFile(join(dir, 'a.png'), Buffer.concat([PNG, PNG]))
    assert.notEqual((await loadSourceIcons(dir)).fingerprint, before.fingerprint)
  })
})

describe('parseLenientJson', () => {
  it('accepts what Newtonsoft does: a BOM, comments and trailing commas', () => {
    const text = '﻿{ // note\n "a": [1, 2,], /* gone */ "b": "x // y", }'
    assert.deepEqual(parseLenientJson(text), { a: [1, 2], b: 'x // y' })
  })

  it('leaves commas inside strings alone', () => {
    assert.deepEqual(parseLenientJson('["a, ]", "b,}",]'), ['a, ]', 'b,}'])
  })
})
