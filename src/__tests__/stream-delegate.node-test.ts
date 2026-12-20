// Behavioural tests for the HomeKit streaming delegate. Boundaries are mocked (ProtectSource, FfmpegRunner); the
// delegate, port allocator, transcode budget and snapshot cache are the real implementations.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { PrepareStreamResponse } from '@homebridge/hap-nodejs'
import { PortAllocator } from '../media/ports.ts'
import { ProtectStreamingDelegate, TranscodeBudget } from '../media/stream-delegate.ts'
import { SnapshotCache } from '../protect/snapshot-cache.ts'
import { ProtectUnavailableError } from '../protect/types.ts'
import type { CameraInfo } from '../protect/types.ts'
import {
  channelByWidth,
  fakeUdpFactory,
  fakeUdpSocket,
  g5Pro,
  hasFlagValue,
  hevcCamera,
  HOMEKIT_TARGET_ADDRESS,
  HOMEKIT_VIDEO_PORT,
  loftG3Instant,
  mockRunner,
  mockSource,
  prepareRequest,
  rtspUrlFor,
  startRequest,
  stopRequest,
  waitFor,
} from './helpers.ts'

const PORT_MIN = 40000
const PORT_MAX = 40100

function setup(
  opts: {
    camera?: CameraInfo
    maxTranscodes?: number
    options?: { maxWidth?: number; forceTranscode?: boolean }
    udpFactory?: () => ReturnType<typeof fakeUdpSocket>
  } = {},
) {
  const camera = opts.camera ?? loftG3Instant
  const source = mockSource()
  const runner = mockRunner()
  const ports = new PortAllocator({ min: PORT_MIN, max: PORT_MAX })
  const transcodes = new TranscodeBudget(opts.maxTranscodes ?? 2)
  const snapshots = new SnapshotCache()
  const returnUdp = fakeUdpFactory() // RTCP return-port listeners
  const udp = fakeUdpFactory() // cameras with a speaker open a talkback return socket on START: never a real one in tests
  const delegate = new ProtectStreamingDelegate({
    camera: () => camera,
    source,
    runner,
    ports,
    transcodes,
    snapshots,
    createUdpSocket: udp.create,
    createReturnSocket: opts.udpFactory ?? returnUdp.create,
    // the production default is to re-encode; most tests here exercise the copy path, so opt out unless a test says otherwise
    options: { forceTranscode: false, ...opts.options },
  })

  return {
    camera,
    source,
    runner,
    ports,
    transcodes,
    delegate,
    udp,
    returnUdp,
    snapshot(width = 640, height = 360) {
      return new Promise<{ error?: Error | number; buffer?: Buffer }>((resolve) => {
        delegate.handleSnapshotRequest({ width, height }, (error, buffer) => {
          resolve({ ...(error !== undefined ? { error } : {}), ...(buffer ? { buffer } : {}) })
        })
      })
    },
    prepare(sessionID: string) {
      return new Promise<{ error?: Error; response?: PrepareStreamResponse }>((resolve) => {
        delegate.prepareStream(prepareRequest(sessionID), (error, response) => {
          resolve({ ...(error ? { error } : {}), ...(response ? { response } : {}) })
        })
      })
    },
    start(sessionID: string, video: Parameters<typeof startRequest>[1] = {}) {
      return new Promise<Error | undefined>((resolve) => {
        delegate.handleStreamRequest(startRequest(sessionID, video), (error) => resolve(error))
      })
    },
    stop(sessionID: string) {
      return new Promise<Error | undefined>((resolve) => {
        delegate.handleStreamRequest(stopRequest(sessionID), (error) => resolve(error))
      })
    },
    /** prepare + start; asserts both succeeded. */
    async open(sessionID: string, video: Parameters<typeof startRequest>[1] = {}) {
      const prepared = await this.prepare(sessionID)
      assert.equal(prepared.error, undefined)
      const err = await this.start(sessionID, video)
      assert.equal(err, undefined, `START failed: ${String(err)}`)
    },
  }
}

describe('TranscodeBudget', () => {
  it('hands out up to max slots, then refuses', () => {
    const budget = new TranscodeBudget(2)
    assert.equal(budget.available, true)
    assert.equal(budget.tryAcquire(), true)
    assert.equal(budget.tryAcquire(), true)
    assert.equal(budget.active, 2)
    assert.equal(budget.available, false)
    assert.equal(budget.tryAcquire(), false)
    assert.equal(budget.active, 2)
  })

  it('makes a slot available again after release', () => {
    const budget = new TranscodeBudget(1)
    assert.equal(budget.tryAcquire(), true)
    assert.equal(budget.tryAcquire(), false)
    budget.release()
    assert.equal(budget.active, 0)
    assert.equal(budget.available, true)
    assert.equal(budget.tryAcquire(), true)
  })

  it('with a budget of zero never allows a transcode', () => {
    const budget = new TranscodeBudget(0)
    assert.equal(budget.available, false)
    assert.equal(budget.tryAcquire(), false)
  })
})

describe('ProtectStreamingDelegate', () => {
  describe('snapshots', () => {
    it('returns the JPEG from Protect at the requested size', async () => {
      const t = setup()
      const { error, buffer } = await t.snapshot(640, 360)
      assert.equal(error, undefined)
      assert.ok(buffer)
      assert.deepEqual([...buffer.subarray(0, 3)], [0xff, 0xd8, 0xff], 'JPEG magic bytes')
      assert.deepEqual(t.source.snapshotCalls, [{ cameraId: loftG3Instant.id, width: 640, height: 360 }])
    })

    it('serves two requests inside the TTL from a single call to Protect', async () => {
      const t = setup()
      const first = await t.snapshot()
      const second = await t.snapshot()
      assert.equal(t.source.snapshotCalls.length, 1)
      assert.deepEqual(second.buffer, first.buffer)
    })

    it('reports a Protect failure through the callback instead of throwing', async () => {
      const t = setup()
      t.source.setSnapshotError(new ProtectUnavailableError({ state: 'unreachable', cooldownSeconds: 0 }))
      const { error, buffer } = await t.snapshot()
      assert.ok(error !== undefined, 'the controller must be told the snapshot failed')
      assert.equal(buffer, undefined)
    })

    it('recovers on the next request once Protect is back (failures are not cached)', async () => {
      const t = setup()
      t.source.setSnapshotError(new Error('boom'))
      assert.ok((await t.snapshot()).error !== undefined)
      t.source.setSnapshotError(undefined)
      const ok = await t.snapshot()
      assert.equal(ok.error, undefined)
      assert.ok(ok.buffer)
    })
  })

  describe('prepareStream', () => {
    it('answers with SRTP return ports, our keys and ssrcs for video and audio', async () => {
      const t = setup()
      const { error, response } = await t.prepare('session-1')
      assert.equal(error, undefined)
      assert.ok(response)

      for (const leg of [response.video, response.audio]) {
        assert.ok(leg, 'both legs are answered')
        assert.ok('port' in leg && 'ssrc' in leg, 'direct (non-proxied) answer')
        assert.ok(leg.port >= PORT_MIN && leg.port <= PORT_MAX, 'port comes from the allocator range')
        assert.equal(typeof leg.ssrc, 'number')
        assert.equal(leg.srtp_key?.length, 16)
        assert.equal(leg.srtp_salt?.length, 14)
      }
      assert.notEqual((response.video as { port: number }).port, (response.audio as { port: number }).port)
    })

    it('gives concurrent sessions different ports', async () => {
      const t = setup()
      const a = await t.prepare('session-a')
      const b = await t.prepare('session-b')
      const portsA = [(a.response!.video as { port: number }).port, (a.response!.audio as { port: number }).port]
      const portsB = [(b.response!.video as { port: number }).port, (b.response!.audio as { port: number }).port]
      assert.equal(new Set([...portsA, ...portsB]).size, 4)
    })

    it('does not start ffmpeg until the controller sends START', async () => {
      const t = setup()
      await t.prepare('session-1')
      assert.equal(t.runner.started.length, 0)
    })
  })

  describe('starting a stream (h264 camera)', () => {
    it('asks Protect for the RTSPS URL of the channel that matches the requested size', async () => {
      const t = setup()
      await t.open('s1', { width: 1280, height: 720 })
      assert.deepEqual(t.source.rtspCalls, [
        { cameraId: loftG3Instant.id, channelId: channelByWidth(loftG3Instant, 1280).id },
      ])
    })

    it('starts one ffmpeg that copies that channel to the controller', async () => {
      const t = setup()
      await t.open('s1', { width: 1280, height: 720 })

      assert.equal(t.runner.started.length, 1)
      const args = t.runner.started[0]!.args
      const channelId = channelByWidth(loftG3Instant, 1280).id
      assert.ok(args.includes(rtspUrlFor(loftG3Instant.id, channelId)), 'reads the RTSPS URL')
      assert.ok(hasFlagValue(args, '-c:v', 'copy'))
      assert.ok(!args.includes('libx264'))
      assert.ok(
        args.some((a) => /^srtp:\/\/127\.0\.0\.1:\d+\?/.test(a)),
        'sends to the local media relay, which forwards to the controller from the announced port',
      )
    })

    it('delivers the video to the controller address and port from the prepare request, from the announced video port', async () => {
      const t = setup()
      const { response } = await t.prepare('s1')
      await t.start('s1')

      const target = t.runner.started[0]!.args.find((a) => a.startsWith('srtp://'))!
      const relayPort = Number(/:(\d+)\?/.exec(target)![1])
      const rtp = Buffer.from([0x80, 0x63, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0xaa])
      t.returnUdp.open.find((s) => s.bound === relayPort)!.emitMessage(rtp, '127.0.0.1')

      const announcedSocket = t.returnUdp.open.find((s) => s.bound === (response as { video: { port: number } }).video.port)!
      assert.deepEqual(announcedSocket.sent, [{ buf: rtp, port: HOMEKIT_VIDEO_PORT, address: HOMEKIT_TARGET_ADDRESS }])
    })

    it('does not use a transcode slot for a copied stream', async () => {
      const t = setup()
      await t.open('s1')
      assert.equal(t.transcodes.active, 0)
    })

    it('tracks live sessions', async () => {
      const t = setup()
      assert.equal(t.delegate.activeStreams, 0)
      await t.open('s1')
      assert.equal(t.delegate.activeStreams, 1)
      await t.open('s2')
      assert.equal(t.delegate.activeStreams, 2)
    })

    it('caps the width at the per-camera maxWidth option', async () => {
      const t = setup({ options: { maxWidth: 1280 } })
      await t.open('s1', { width: 1920, height: 1080 })
      assert.equal(t.source.rtspCalls[0]!.channelId, channelByWidth(loftG3Instant, 1280).id)
    })

    it('transcodes an h264 camera when forceTranscode is set', async () => {
      const t = setup({ options: { forceTranscode: true } })
      await t.open('s1')
      assert.ok(hasFlagValue(t.runner.started[0]!.args, '-c:v', 'libx264'))
      assert.equal(t.transcodes.active, 1)
    })
  })

  describe('return ports', () => {
    const announced = (response: unknown): number[] => {
      const r = response as { video: { port: number }; audio: { port: number } }
      return [r.video.port, r.audio.port].sort()
    }
    const noSpeaker = { ...loftG3Instant, hasSpeaker: false }
    const withSpeaker = { ...loftG3Instant, hasSpeaker: true }

    it('keeps the announced video and audio return ports bound for a camera without a speaker', async () => {
      const t = setup({ camera: noSpeaker })
      const { response } = await t.prepare('s1')
      assert.equal(await t.start('s1'), undefined)

      const bound = t.returnUdp.open.map((s) => s.bound as number)
      for (const port of announced(response)) assert.ok(bound.includes(port), `announced port ${port} is listening, so the controller's RTCP is not bounced`)
      assert.equal(new Set(bound).size, bound.length, 'no port is bound twice')
    })

    it('binds each announced port exactly once when two-way audio already owns the audio port', async () => {
      const t = setup({ camera: withSpeaker })
      const { response } = await t.prepare('s1')
      assert.equal(await t.start('s1'), undefined)

      const bound = [...t.returnUdp.open, ...t.udp.open].map((s) => s.bound).sort()
      for (const port of announced(response)) assert.ok(bound.includes(port), `announced port ${port} is listening`)
      assert.equal(new Set(bound).size, bound.length, 'no port is bound twice')
    })

    it('closes the sockets before the ports return to the pool when the stream stops', async () => {
      const t = setup({ camera: noSpeaker })
      await t.prepare('s1')
      await t.start('s1')
      assert.ok(t.returnUdp.open.length > 0)

      assert.equal(await t.stop('s1'), undefined)

      assert.equal(t.returnUdp.open.length, 0)
      assert.equal(t.ports.inUse, 0)
    })

    it('closes them too when ffmpeg dies on its own', async () => {
      const t = setup({ camera: noSpeaker })
      await t.prepare('s1')
      await t.start('s1')

      t.runner.started[0]!.exit({ code: 1 })

      assert.equal(t.returnUdp.open.length, 0)
    })

    it('still starts the stream when a return port cannot be bound', async () => {
      const t = setup({
        camera: noSpeaker,
        udpFactory: () => {
          const socket = fakeUdpSocket()
          socket.bind = () => {
            throw new Error('EADDRINUSE')
          }
          return socket
        },
      })
      await t.prepare('s1')

      assert.equal(await t.start('s1'), undefined)
      assert.equal(t.runner.started.length, 1, 'ffmpeg still ran')
    })
  })

  describe('stopping a stream', () => {
    it('kills that session\'s ffmpeg and frees its slot and ports', async () => {
      const t = setup()
      await t.open('s1')
      assert.ok(t.ports.inUse > 0)

      const err = await t.stop('s1')
      assert.equal(err, undefined)
      assert.equal(t.runner.started[0]!.stopCalls, 1)
      assert.equal(t.delegate.activeStreams, 0)
      assert.equal(t.ports.inUse, 0)
    })

    it('leaves other sessions running', async () => {
      const t = setup()
      await t.open('s1')
      await t.open('s2')
      await t.stop('s1')
      assert.equal(t.runner.started[0]!.stopCalls, 1)
      assert.equal(t.runner.started[1]!.stopCalls, 0)
      assert.equal(t.delegate.activeStreams, 1)
    })

    it('treats STOP for an unknown session as a harmless no-op', async () => {
      const t = setup()
      const err = await t.stop('never-started')
      assert.equal(err, undefined)
      assert.equal(t.runner.started.length, 0)
    })

    it('does not leak ports when a prepared session is stopped before it ever started', async () => {
      const t = setup()
      await t.prepare('s1')
      await t.stop('s1')
      assert.equal(t.ports.inUse, 0)
    })
  })

  describe('ffmpeg exits by itself', () => {
    it('cleans the session up: no live stream, ports freed', async () => {
      const t = setup()
      await t.open('s1')
      t.runner.started[0]!.exit({ code: 1, stderrTail: 'Connection refused' })
      await waitFor(() => t.delegate.activeStreams === 0, { what: 'session cleanup' })
      assert.equal(t.ports.inUse, 0)
    })

    it('releases a transcode slot', async () => {
      const t = setup({ camera: hevcCamera })
      await t.open('s1')
      assert.equal(t.transcodes.active, 1)
      t.runner.started[0]!.exit({ code: 1 })
      await waitFor(() => t.transcodes.active === 0, { what: 'transcode slot release' })
    })
  })

  describe('Protect is down when a stream starts', () => {
    it('calls back with an error and starts no ffmpeg', async () => {
      const t = setup()
      await t.prepare('s1')
      t.source.setRtspError(new ProtectUnavailableError({ state: 'cooldown', cooldownSeconds: 600 }))

      const err = await t.start('s1')
      assert.ok(err instanceof Error)
      assert.equal(t.runner.started.length, 0)
      assert.equal(t.delegate.activeStreams, 0)
    })

    it('does not leak ports or a transcode slot', async () => {
      const t = setup({ camera: hevcCamera, maxTranscodes: 1 })
      await t.prepare('s1')
      t.source.setRtspError(new Error('protect down'))
      const err = await t.start('s1')
      assert.ok(err instanceof Error)
      assert.equal(t.transcodes.active, 0)
      assert.equal(t.ports.inUse, 0)
    })

    it('works again once Protect is back', async () => {
      const t = setup()
      t.source.setRtspError(new Error('protect down'))
      await t.prepare('s1')
      assert.ok((await t.start('s1')) instanceof Error)

      t.source.setRtspError(undefined)
      await t.open('s2')
      assert.equal(t.delegate.activeStreams, 1)
    })
  })

  describe('START without a prepared session', () => {
    it('calls back with an error and starts no ffmpeg', async () => {
      const t = setup()
      const err = await t.start('never-prepared')
      assert.ok(err instanceof Error)
      assert.equal(t.runner.started.length, 0)
    })
  })

  describe('HEVC camera and the transcode budget', () => {
    it('transcodes the first two concurrent streams with software x264', async () => {
      const t = setup({ camera: hevcCamera, maxTranscodes: 2 })
      await t.open('s1')
      await t.open('s2')

      for (const proc of t.runner.started) {
        assert.ok(hasFlagValue(proc.args, '-c:v', 'libx264'))
        assert.ok(hasFlagValue(proc.args, '-pix_fmt', 'yuv420p'))
      }
      assert.equal(t.transcodes.active, 2)
      // Transcodes read the 1920 channel, never the 4K one.
      assert.equal(t.source.rtspCalls[0]!.channelId, channelByWidth(g5Pro, 1920).id)
    })

    it('falls back to copying the lowest channel for the third concurrent stream', async () => {
      const t = setup({ camera: hevcCamera, maxTranscodes: 2 })
      await t.open('s1')
      await t.open('s2')
      await t.open('s3')

      const third = t.runner.started[2]!.args
      assert.ok(!third.includes('libx264'), 'no third transcode')
      assert.ok(hasFlagValue(third, '-c:v', 'copy'))
      assert.equal(t.source.rtspCalls[2]!.channelId, channelByWidth(hevcCamera, 640).id)
      assert.equal(t.transcodes.active, 2)
      assert.equal(t.delegate.activeStreams, 3)
    })

    it('lets the next stream transcode again once a transcoding session stops', async () => {
      const t = setup({ camera: hevcCamera, maxTranscodes: 2 })
      await t.open('s1')
      await t.open('s2')
      await t.stop('s1')
      assert.equal(t.transcodes.active, 1)

      await t.open('s3')
      assert.ok(hasFlagValue(t.runner.started[2]!.args, '-c:v', 'libx264'))
      assert.equal(t.transcodes.active, 2)
    })

    it('shares the budget across delegates (a budget is per host, not per camera)', async () => {
      const first = setup({ camera: hevcCamera, maxTranscodes: 1 })
      const otherRunner = mockRunner()
      const other = new ProtectStreamingDelegate({
        camera: () => hevcCamera,
        source: first.source,
        runner: otherRunner,
        ports: first.ports,
        transcodes: first.transcodes,
        snapshots: new SnapshotCache(),
        createReturnSocket: fakeUdpFactory().create,
        createUdpSocket: fakeUdpFactory().create, // hevcCamera has a speaker: never bind a real talkback socket in tests
      })
      await first.open('s1')
      await new Promise<void>((resolve) => other.prepareStream(prepareRequest('o1'), () => resolve()))
      const err = await new Promise<Error | undefined>((resolve) =>
        other.handleStreamRequest(startRequest('o1'), (e) => resolve(e)),
      )
      assert.equal(err, undefined)
      assert.ok(!otherRunner.started[0]!.args.includes('libx264'), 'budget exhausted by the first camera')
    })
  })

  describe('stopAll', () => {
    it('kills every ffmpeg child and frees all ports and transcode slots', async () => {
      const t = setup({ camera: hevcCamera, maxTranscodes: 2 })
      await t.open('s1')
      await t.open('s2')
      await t.open('s3')

      t.delegate.stopAll()

      for (const proc of t.runner.started) assert.ok(proc.stopCalls >= 1)
      assert.equal(t.delegate.activeStreams, 0)
      assert.equal(t.ports.inUse, 0)
      assert.equal(t.transcodes.active, 0)
    })

    it('is safe with nothing running', () => {
      const t = setup()
      assert.doesNotThrow(() => t.delegate.stopAll())
    })
  })
})
