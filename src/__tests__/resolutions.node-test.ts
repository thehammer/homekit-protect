// Which video modes a camera offers HomeKit. The standard set always; plus the camera's own channel sizes (so a 4:3
// doorbell can show its native 1600x1200) as long as they are not wider than the cap.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { advertisedResolutions } from '../media/resolutions.ts'
import { createProtectBridge } from '../hap/bridge.ts'
import type { CameraInfo, ChannelInfo } from '../protect/types.ts'
import {
  advertisedVideoModes,
  frontDoorG4Doorbell,
  g5Pro,
  loftG3Instant,
  makeCamera,
  makeConfig,
  mockRunner,
  mockSource,
} from './helpers.ts'

const STANDARD: Array<[number, number, number]> = [
  [320, 180, 30],
  [320, 240, 15],
  [320, 240, 30],
  [480, 270, 30],
  [480, 360, 30],
  [640, 360, 30],
  [640, 480, 30],
  [1280, 720, 30],
  [1280, 960, 30],
  [1920, 1080, 30],
]

function channel(id: number, width: number, height: number, fps = 30): ChannelInfo {
  return { id, width, height, fps, bitrate: 1_000_000, isRtspEnabled: true, rtspAlias: `alias${id}` }
}

function withChannels(...channels: ChannelInfo[]): CameraInfo {
  return makeCamera({ id: 'cam-x', mac: 'AA:BB:CC:00:00:99', name: 'X', channels })
}

describe('advertisedResolutions', () => {
  it('is exactly the standard set for a camera whose channels are all standard sizes', () => {
    assert.deepEqual(advertisedResolutions(loftG3Instant), STANDARD)
  })

  it('offers the G4 Doorbell\'s native 1600x1200, in sorted position', () => {
    const modes = advertisedResolutions(frontDoorG4Doorbell)
    assert.ok(modes.some(([w, h, fps]) => w === 1600 && h === 1200 && fps === 30))
    assert.equal(modes.length, STANDARD.length + 1)
    const at = modes.findIndex(([w]) => w === 1600)
    assert.deepEqual(modes[at - 1], [1280, 960, 30])
    assert.deepEqual(modes[at + 1], [1920, 1080, 30])
  })

  it('does not offer a channel wider than the default cap (a 4K channel)', () => {
    const modes = advertisedResolutions(g5Pro)
    assert.ok(g5Pro.channels.some((c) => c.width === 3840), 'fixture sanity: it has a 4K channel')
    assert.ok(modes.every(([w]) => w <= 1920))
    assert.deepEqual(modes, STANDARD)
  })

  it('caps every advertised mode at maxWidth', () => {
    const modes = advertisedResolutions(frontDoorG4Doorbell, { maxWidth: 1280 })
    assert.ok(modes.length > 0)
    assert.ok(modes.every(([w]) => w <= 1280), `found a mode wider than 1280: ${JSON.stringify(modes)}`)
    assert.ok(!modes.some(([w]) => w === 1600))
    assert.ok(modes.some(([w, h]) => w === 1280 && h === 720), 'the cap is inclusive')
  })

  it('includes a channel exactly as wide as maxWidth', () => {
    const camera = withChannels(channel(0, 1600, 1200), channel(1, 640, 480))
    assert.ok(advertisedResolutions(camera, { maxWidth: 1600 }).some(([w, h]) => w === 1600 && h === 1200))
  })

  it('can raise the cap to offer a wider channel', () => {
    const camera = withChannels(channel(0, 2560, 1440))
    assert.ok(!advertisedResolutions(camera).some(([w]) => w === 2560))
    assert.ok(advertisedResolutions(camera, { maxWidth: 2560 }).some(([w, h]) => w === 2560 && h === 1440))
  })

  it('caps the advertised frame rate at 30 and respects slower channels', () => {
    const fast = advertisedResolutions(withChannels(channel(0, 1600, 1200, 60)))
    assert.deepEqual(fast.find(([w]) => w === 1600), [1600, 1200, 30])
    const slow = advertisedResolutions(withChannels(channel(0, 1600, 1200, 15)))
    assert.deepEqual(slow.find(([w]) => w === 1600), [1600, 1200, 15])
  })

  it('lists a channel size once even when several channels share it', () => {
    const modes = advertisedResolutions(withChannels(channel(0, 1600, 1200), channel(1, 1600, 1200)))
    assert.equal(modes.filter(([w, h]) => w === 1600 && h === 1200).length, 1)
  })

  it('does not repeat a standard size that a channel also has', () => {
    const modes = advertisedResolutions(withChannels(channel(0, 1280, 720), channel(1, 1920, 1080)))
    assert.equal(modes.filter(([w, h]) => w === 1280 && h === 720).length, 1)
    assert.equal(modes.filter(([w, h]) => w === 1920 && h === 1080).length, 1)
  })

  it('is sorted ascending by width, then height', () => {
    const modes = advertisedResolutions(withChannels(channel(0, 1600, 1200), channel(1, 1440, 1080), channel(2, 1024, 768)))
    for (let i = 1; i < modes.length; i++) {
      const [pw, ph] = modes[i - 1]!
      const [w, h] = modes[i]!
      assert.ok(pw < w || (pw === w && ph <= h), `${pw}x${ph} should not come before ${w}x${h}`)
    }
  })

  it('falls back to the standard set for a camera with no channels', () => {
    assert.deepEqual(advertisedResolutions(withChannels()), STANDARD)
  })

  it('does not mutate the camera it is given', () => {
    const before = JSON.stringify(frontDoorG4Doorbell)
    advertisedResolutions(frontDoorG4Doorbell, { maxWidth: 1280 })
    assert.equal(JSON.stringify(frontDoorG4Doorbell), before)
  })
})

describe('what a HomeKit controller is told', () => {
  function accessoryFor(camera: CameraInfo, file?: unknown) {
    const bridge = createProtectBridge({
      config: makeConfig({ ...(file !== undefined && { file }) }),
      source: mockSource(),
      runner: mockRunner(),
      publish: async () => {},
    })
    bridge.syncCameras([camera])
    return bridge.cameraAccessories()[0]!
  }

  it('advertises the doorbell\'s native 1600x1200 in its supported video stream configuration', () => {
    const modes = advertisedVideoModes(accessoryFor(frontDoorG4Doorbell))
    assert.ok(modes.some(([w, h]) => w === 1600 && h === 1200), JSON.stringify(modes))
  })

  it('advertises only the standard set for a camera with only standard channels', () => {
    assert.deepEqual(advertisedVideoModes(accessoryFor(loftG3Instant)), STANDARD)
  })

  it('does not advertise 4K for a 4K camera', () => {
    assert.ok(advertisedVideoModes(accessoryFor(g5Pro)).every(([w]) => w <= 1920))
  })

  it('honours a per-camera maxWidth', () => {
    const modes = advertisedVideoModes(accessoryFor(frontDoorG4Doorbell, { cameras: { 'Front Door': { maxWidth: 1280 } } }))
    assert.ok(modes.length > 0)
    assert.ok(modes.every(([w]) => w <= 1280))
  })

  it('with wholeMacroblocksOnly, offers no size whose height needs cropping (1080p stays)', () => {
    const modes = advertisedResolutions(loftG3Instant, { wholeMacroblocksOnly: true })
    assert.ok(modes.length > 0)
    for (const [, height] of modes) assert.ok(height % 16 === 0 || height === 1080, `${height} should not be offered`)
    assert.ok(modes.some(([w, h]) => w === 640 && h === 480), 'a small size is still offered')
  })
})
