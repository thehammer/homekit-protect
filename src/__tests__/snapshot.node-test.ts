// Snapshots: Protect sometimes ignores the requested size and returns full resolution. fetchSnapshot downsizes such
// images with ffmpeg (the FfmpegRunner boundary is mocked); the streaming delegate serves them through a 15 s cache.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { fetchSnapshot, jpegSize } from '../media/snapshot.ts'
import { PortAllocator } from '../media/ports.ts'
import { ProtectStreamingDelegate, TranscodeBudget } from '../media/stream-delegate.ts'
import { SnapshotCache } from '../protect/snapshot-cache.ts'
import { ProtectUnavailableError } from '../protect/types.ts'
import {
  fakeClock,
  loftG3Instant,
  makeJpeg,
  mockRunner,
  mockSource,
  recordingLog,
  SECOND,
} from './helpers.ts'

function deps() {
  const source = mockSource()
  const runner = mockRunner()
  const log = recordingLog()
  return { source, runner, log, deps: { source, runner, log } }
}

describe('jpegSize', () => {
  it('reads the dimensions from a baseline JPEG', () => {
    assert.deepEqual(jpegSize(makeJpeg(1920, 1080)), { width: 1920, height: 1080 })
  })

  it('reads the dimensions from a progressive JPEG', () => {
    assert.deepEqual(jpegSize(makeJpeg(640, 360, { sof: 0xc2 })), { width: 640, height: 360 })
  })

  it('reads dimensions that need both bytes (over 255)', () => {
    assert.deepEqual(jpegSize(makeJpeg(3840, 2160)), { width: 3840, height: 2160 })
  })

  it('returns undefined for things that are not JPEGs', () => {
    assert.equal(jpegSize(Buffer.alloc(0)), undefined)
    assert.equal(jpegSize(Buffer.from('definitely not an image')), undefined)
    assert.equal(jpegSize(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), undefined)
  })

  it('returns undefined, without throwing, for a truncated JPEG', () => {
    const whole = makeJpeg(1280, 720)
    assert.equal(jpegSize(Buffer.from([0xff, 0xd8])), undefined)
    assert.doesNotThrow(() => jpegSize(whole.subarray(0, 12)))
    assert.equal(jpegSize(whole.subarray(0, 12)), undefined)
  })
})

describe('fetchSnapshot', () => {
  it('asks Protect for the requested size and returns the image untouched when it is the right size', async () => {
    const t = deps()
    const image = makeJpeg(1280, 720)
    t.source.setSnapshotImage(image)
    const result = await fetchSnapshot(t.deps, loftG3Instant, 1280, 720)
    assert.deepEqual(result, image)
    assert.deepEqual(t.source.snapshotCalls, [{ cameraId: loftG3Instant.id, width: 1280, height: 720 }])
    assert.equal(t.runner.convertCalls.length, 0)
  })

  it('leaves an image smaller than requested alone', async () => {
    const t = deps()
    const image = makeJpeg(640, 360)
    t.source.setSnapshotImage(image)
    assert.deepEqual(await fetchSnapshot(t.deps, loftG3Instant, 1280, 720), image)
    assert.equal(t.runner.convertCalls.length, 0)
  })

  it('tolerates an image up to 10% wider than requested', async () => {
    const t = deps()
    const image = makeJpeg(1100, 619)
    t.source.setSnapshotImage(image)
    assert.deepEqual(await fetchSnapshot(t.deps, loftG3Instant, 1000, 563), image)
    assert.equal(t.runner.convertCalls.length, 0)
  })

  it('downscales an image more than 10% wider than requested, via ffmpeg, to the requested width', async () => {
    const t = deps()
    const oversized = makeJpeg(1101, 619)
    const converted = makeJpeg(1000, 563, { tag: 'converted' })
    t.source.setSnapshotImage(oversized)
    t.runner.setConvertResult(converted)

    const result = await fetchSnapshot(t.deps, loftG3Instant, 1000, 563)

    assert.deepEqual(result, converted)
    assert.equal(t.runner.convertCalls.length, 1)
    assert.deepEqual(t.runner.convertCalls[0]!.input, oversized, 'ffmpeg is fed the image Protect returned')
    assert.ok(
      t.runner.convertCalls[0]!.args.some((a) => a.includes('scale=1000:-2')),
      `expected a scale=1000:-2 filter in ${JSON.stringify(t.runner.convertCalls[0]!.args)}`,
    )
  })

  it('downscales a full-resolution image when a small one was asked for', async () => {
    const t = deps()
    t.source.setSnapshotImage(makeJpeg(3840, 2160))
    t.runner.setConvertResult(Buffer.from('small'))
    assert.deepEqual(await fetchSnapshot(t.deps, loftG3Instant, 640, 360), Buffer.from('small'))
    assert.ok(t.runner.convertCalls[0]!.args.some((a) => a.includes('scale=640:-2')))
  })

  it('logs and returns the original when ffmpeg fails to convert', async () => {
    const t = deps()
    const oversized = makeJpeg(3840, 2160)
    t.source.setSnapshotImage(oversized)
    t.runner.setConvertResult(new Error('ffmpeg exited 1'))

    const result = await fetchSnapshot(t.deps, loftG3Instant, 640, 360)

    assert.deepEqual(result, oversized)
    assert.ok(t.log.messages.warn.length + t.log.messages.error.length >= 1, 'the failed conversion is reported')
  })

  it('returns an unparsable image untouched and never spawns ffmpeg', async () => {
    const t = deps() // the mock's default snapshot is JPEG-magic bytes with no frame header
    const result = await fetchSnapshot(t.deps, loftG3Instant, 640, 360)
    assert.deepEqual([...result.subarray(0, 3)], [0xff, 0xd8, 0xff])
    assert.equal(t.runner.convertCalls.length, 0)
  })

  it('works without a logger', async () => {
    const t = deps()
    t.source.setSnapshotImage(makeJpeg(3840, 2160))
    t.runner.setConvertResult(new Error('nope'))
    await assert.doesNotReject(fetchSnapshot({ source: t.source, runner: t.runner }, loftG3Instant, 640, 360))
  })

  it('lets a Protect failure reach the caller', async () => {
    const t = deps()
    const down = new ProtectUnavailableError({ state: 'unreachable', cooldownSeconds: 0 })
    t.source.setSnapshotError(down)
    await assert.rejects(fetchSnapshot(t.deps, loftG3Instant, 640, 360), (err) => err === down)
    assert.equal(t.runner.convertCalls.length, 0)
  })
})

describe('snapshots through the HomeKit streaming delegate', () => {
  function setup() {
    const clock = fakeClock()
    const source = mockSource()
    const runner = mockRunner()
    const delegate = new ProtectStreamingDelegate({
      camera: () => loftG3Instant,
      source,
      runner,
      ports: new PortAllocator({ min: 40000, max: 40100 }),
      transcodes: new TranscodeBudget(2),
      snapshots: new SnapshotCache({ now: clock.now }),
    })
    return {
      clock,
      source,
      runner,
      snapshot(width = 640, height = 360) {
        return new Promise<{ error?: Error | number; buffer?: Buffer }>((resolve) => {
          delegate.handleSnapshotRequest({ width, height }, (error, buffer) => {
            resolve({ ...(error !== undefined ? { error } : {}), ...(buffer ? { buffer } : {}) })
          })
        })
      },
    }
  }

  it('serves a second request inside the 15 s TTL without asking Protect again', async () => {
    const t = setup()
    const first = await t.snapshot()
    t.clock.advance(14 * SECOND)
    const second = await t.snapshot()
    assert.equal(t.source.snapshotCalls.length, 1)
    assert.deepEqual(second.buffer, first.buffer)
  })

  it('asks Protect again once the TTL has passed', async () => {
    const t = setup()
    const first = await t.snapshot()
    t.clock.advance(15 * SECOND + 1)
    const second = await t.snapshot()
    assert.equal(t.source.snapshotCalls.length, 2)
    assert.notDeepEqual(second.buffer, first.buffer)
  })

  it('surfaces a Protect failure to the HomeKit callback', async () => {
    const t = setup()
    t.source.setSnapshotError(new ProtectUnavailableError({ state: 'unreachable', cooldownSeconds: 0 }))
    const { error, buffer } = await t.snapshot()
    assert.ok(error !== undefined)
    assert.equal(buffer, undefined)
  })

  it('hands HomeKit a downscaled image when Protect ignored the requested size', async () => {
    const t = setup()
    t.source.setSnapshotImage(makeJpeg(3840, 2160))
    t.runner.setConvertResult(Buffer.from('downscaled'))
    const { error, buffer } = await t.snapshot(640, 360)
    assert.equal(error, undefined)
    assert.deepEqual(buffer, Buffer.from('downscaled'))
    assert.ok(t.runner.convertCalls[0]!.args.some((a) => a.includes('scale=640:-2')))
  })

  it('converts once per cache window, not once per request', async () => {
    const t = setup()
    t.source.setSnapshotImage(makeJpeg(3840, 2160))
    await t.snapshot(640, 360)
    await t.snapshot(640, 360)
    assert.equal(t.runner.convertCalls.length, 1)
  })

  it('falls back to the full-size image rather than failing when conversion breaks', async () => {
    const t = setup()
    const huge = makeJpeg(3840, 2160)
    t.source.setSnapshotImage(huge)
    t.runner.setConvertResult(new Error('ffmpeg missing'))
    const { error, buffer } = await t.snapshot(640, 360)
    assert.equal(error, undefined)
    assert.deepEqual(buffer, huge)
  })
})
