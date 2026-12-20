import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { ChartIndex } from './index.js'
import { MediaService } from './service.js'

describe('MediaService.ffmpeg', () => {
  const saved = process.env.YASS_FFMPEG

  beforeEach(() => {
    // Any existing file resolves; nothing here runs it.
    process.env.YASS_FFMPEG = process.execPath
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.YASS_FFMPEG
    else process.env.YASS_FFMPEG = saved
  })

  it('answers callers that arrive during a search with its result, not null', async () => {
    const media = new MediaService(new ChartIndex())

    const [first, second] = await Promise.all([media.ffmpeg(), media.ffmpeg()])

    assert.equal(first?.path, process.execPath)
    assert.equal(second?.path, process.execPath)
    assert.equal(media.status.ffmpeg, process.execPath)
  })

  it('finds ffmpeg again after an invalidation', async () => {
    const media = new MediaService(new ChartIndex())
    await media.ffmpeg()

    media.invalidateFfmpeg()

    assert.equal(media.status.ffmpeg, null)
    assert.equal((await media.ffmpeg())?.path, process.execPath)
  })
})
