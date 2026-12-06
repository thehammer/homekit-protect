import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { selectStream } from '../media/channel-select.ts'
import { g5Pro, hevcCamera, loftG3Instant, makeCamera } from './helpers.ts'

const loft = loftG3Instant // 1920 / 1280 / 640, h264
const base = { transcodeAvailable: true }

describe('selectStream', () => {
  describe('h264 camera with 1920 / 1280 / 640 channels (G3 Instant)', () => {
    it('picks the channel that matches the requested width and copies it', () => {
      const plan = selectStream({ ...base, channels: loft.channels, videoCodec: 'h264', requestedWidth: 1280 })
      assert.equal(plan.channel.width, 1280)
      assert.equal(plan.mode, 'copy')
    })

    it('picks the 1920 channel for a 1920 request', () => {
      const plan = selectStream({ ...base, channels: loft.channels, videoCodec: 'h264', requestedWidth: 1920 })
      assert.equal(plan.channel.width, 1920)
      assert.equal(plan.mode, 'copy')
    })

    it('picks the smallest channel that is at least as wide as the request', () => {
      const plan = selectStream({ ...base, channels: loft.channels, videoCodec: 'h264', requestedWidth: 1000 })
      assert.equal(plan.channel.width, 1280)
    })

    it('picks the smallest channel for a tiny request', () => {
      const plan = selectStream({ ...base, channels: loft.channels, videoCodec: 'h264', requestedWidth: 320 })
      assert.equal(plan.channel.width, 640)
      assert.equal(plan.mode, 'copy')
    })

    it('is independent of the order the channels are listed in', () => {
      const shuffled = [loft.channels[2]!, loft.channels[0]!, loft.channels[1]!]
      const plan = selectStream({ ...base, channels: shuffled, videoCodec: 'h264', requestedWidth: 1280 })
      assert.equal(plan.channel.width, 1280)
    })

    it('returns one of the camera channels (so its id can be used to fetch an RTSPS URL)', () => {
      const plan = selectStream({ ...base, channels: loft.channels, videoCodec: 'h264', requestedWidth: 1280 })
      assert.ok(loft.channels.some((c) => c.id === plan.channel.id && c.width === plan.channel.width))
    })
  })

  describe('4K camera with 3840 / 1920 / 640 channels (G5 Pro)', () => {
    it('never picks the 4K channel for a 1280 request: uses 1920', () => {
      const plan = selectStream({ ...base, channels: g5Pro.channels, videoCodec: 'h264', requestedWidth: 1280 })
      assert.equal(plan.channel.width, 1920)
      assert.equal(plan.mode, 'copy')
    })

    it('caps a 4K request at 1920', () => {
      const plan = selectStream({ ...base, channels: g5Pro.channels, videoCodec: 'h264', requestedWidth: 3840 })
      assert.equal(plan.channel.width, 1920)
      assert.equal(plan.mode, 'copy')
    })

    it('uses the smallest channel for a small request', () => {
      const plan = selectStream({ ...base, channels: g5Pro.channels, videoCodec: 'h264', requestedWidth: 480 })
      assert.equal(plan.channel.width, 640)
    })
  })

  describe('per-camera width cap', () => {
    it('respects a lower maxWidth override', () => {
      const plan = selectStream({
        ...base,
        channels: loft.channels,
        videoCodec: 'h264',
        requestedWidth: 1920,
        maxWidth: 1280,
      })
      assert.equal(plan.channel.width, 1280)
    })

    it('falls to the largest channel under the cap when nothing under the cap is wide enough', () => {
      const plan = selectStream({
        ...base,
        channels: g5Pro.channels,
        videoCodec: 'h264',
        requestedWidth: 1280,
        maxWidth: 1280,
      })
      assert.equal(plan.channel.width, 640)
    })

    it('can raise the cap above the default', () => {
      const plan = selectStream({
        ...base,
        channels: g5Pro.channels,
        videoCodec: 'h264',
        requestedWidth: 3840,
        maxWidth: 3840,
      })
      assert.equal(plan.channel.width, 3840)
    })

    it('uses the smallest channel overall when every channel is above the cap', () => {
      const big = makeCamera({
        id: 'big',
        mac: 'AA:BB:CC:00:09:09',
        name: 'Big',
        channels: [
          { id: 0, width: 3840, height: 2160, fps: 30, bitrate: 1, isRtspEnabled: true, rtspAlias: 'a' },
          { id: 1, width: 2560, height: 1440, fps: 30, bitrate: 1, isRtspEnabled: true, rtspAlias: 'b' },
        ],
      })
      const plan = selectStream({ ...base, channels: big.channels, videoCodec: 'h264', requestedWidth: 1280 })
      assert.equal(plan.channel.width, 2560)
    })
  })

  describe('transcoding', () => {
    it('transcodes an HEVC camera, from the 1920 channel (never the 4K one)', () => {
      const plan = selectStream({ ...base, channels: hevcCamera.channels, videoCodec: 'h265', requestedWidth: 1280 })
      assert.equal(plan.mode, 'transcode')
      assert.equal(plan.channel.width, 1920)
    })

    it('transcodes when forced, even for an h264 camera', () => {
      const plan = selectStream({
        ...base,
        channels: loft.channels,
        videoCodec: 'h264',
        requestedWidth: 1280,
        forceTranscode: true,
      })
      assert.equal(plan.mode, 'transcode')
    })

    it('falls back to copying the lowest-width channel when HEVC cannot be transcoded', () => {
      const plan = selectStream({
        channels: hevcCamera.channels,
        videoCodec: 'h265',
        requestedWidth: 1280,
        transcodeAvailable: false,
      })
      assert.equal(plan.mode, 'copy')
      assert.equal(plan.channel.width, 640)
    })

    it('falls back to copying the lowest-width channel when a forced transcode is unavailable', () => {
      const plan = selectStream({
        channels: loft.channels,
        videoCodec: 'h264',
        requestedWidth: 1920,
        forceTranscode: true,
        transcodeAvailable: false,
      })
      assert.equal(plan.mode, 'copy')
      assert.equal(plan.channel.width, 640)
    })

    it('does not transcode an h264 camera that was not forced, even if transcoding is available', () => {
      const plan = selectStream({ ...base, channels: loft.channels, videoCodec: 'h264', requestedWidth: 1280 })
      assert.equal(plan.mode, 'copy')
    })
  })

  it('does not require RTSP to already be enabled on the chosen channel (Protect enables it on demand)', () => {
    const disabled = loft.channels.map((c) => ({ ...c, isRtspEnabled: false }))
    const plan = selectStream({ ...base, channels: disabled, videoCodec: 'h264', requestedWidth: 1280 })
    assert.equal(plan.channel.width, 1280)
  })
})
