// Two-way audio. Three layers, all behavioural:
//   1. the pure helpers (RTCP detection, AAC-ELD config, SDP, ffmpeg args),
//   2. TalkbackRelay: HomeKit's return RTP in, Protect talkback out, with the mocks at the boundaries (ProtectSource,
//      FfmpegRunner, the UDP socket, the PortAllocator is real),
//   3. the streaming delegate wiring: when a relay exists, and that every way a live view ends leaves no process,
//      socket or port behind.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { AudioStreamingCodecType, AudioStreamingSamplerate } from '@homebridge/hap-nodejs'
import type { PrepareStreamResponse, StartStreamRequest } from '@homebridge/hap-nodejs'
import { PortAllocator } from '../media/ports.ts'
import { ProtectStreamingDelegate, TranscodeBudget } from '../media/stream-delegate.ts'
import { aacEldConfig, buildTalkbackArgs, buildTalkbackSdp, isRtcp, TalkbackRelay } from '../media/talkback.ts'
import { SnapshotCache } from '../protect/snapshot-cache.ts'
import type { CameraInfo } from '../protect/types.ts'
import {
  HOMEKIT_TARGET_ADDRESS,
  fakeUdpFactory,
  frontDoorG4Doorbell,
  garageG3Flex,
  hasFlagValue,
  mockRunner,
  mockSource,
  prepareRequest,
  rtcpPacket,
  rtpPacket,
  startRequest,
  stopRequest,
  unreachableError,
  valuesAfter,
  waitFor,
} from './helpers.ts'
import type { FakeUdpSocket, MockPipedProcess } from './helpers.ts'

const PORT_MIN = 40000
const PORT_MAX = 40100
const SRTP = { key: Buffer.alloc(16, 0x33), salt: Buffer.alloc(14, 0x44) }

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers

describe('talkback helpers', () => {
  describe('isRtcp (RFC 5761 demultiplexing)', () => {
    it('recognises a sender report (200) and a receiver report (201)', () => {
      assert.equal(isRtcp(rtcpPacket(200)), true)
      assert.equal(isRtcp(rtcpPacket(201)), true)
    })

    it('treats the whole 192-223 range as RTCP', () => {
      assert.equal(isRtcp(rtcpPacket(192)), true)
      assert.equal(isRtcp(rtcpPacket(223)), true)
    })

    it('does not treat the edges just outside that range as RTCP', () => {
      assert.equal(isRtcp(rtcpPacket(191)), false)
      assert.equal(isRtcp(rtcpPacket(224)), false)
    })

    it('treats RTP with payload type 110 as RTP, with or without the marker bit', () => {
      const plain = rtpPacket({ pt: 110 })
      assert.equal(plain[1], 110)
      assert.equal(isRtcp(plain), false)
      const marked = Buffer.from(plain)
      marked[1] = 0x80 | 110 // 238
      assert.equal(marked[1], 238)
      assert.equal(isRtcp(marked), false)
    })

    it('treats other ordinary RTP payload types as RTP', () => {
      for (const pt of [0, 8, 96, 99, 111]) assert.equal(isRtcp(rtpPacket({ pt })), false, `pt ${pt}`)
    })

    it('does not throw on a datagram too short to classify', () => {
      assert.doesNotThrow(() => isRtcp(Buffer.alloc(0)))
      assert.doesNotThrow(() => isRtcp(Buffer.alloc(1)))
      assert.equal(isRtcp(Buffer.alloc(0)), false)
    })
  })

  describe('aacEldConfig', () => {
    it('gives the AAC-ELD AudioSpecificConfig for 16 kHz mono', () => {
      assert.equal(aacEldConfig(16), 'F8F0212C00BC00')
    })

    it('gives the AAC-ELD AudioSpecificConfig for 24 kHz mono', () => {
      assert.equal(aacEldConfig(24), 'F8EC212C00BC00')
    })

    it('refuses any other sample rate', () => {
      for (const rate of [0, 8, 32, 44, 16000]) assert.throws(() => aacEldConfig(rate as 16), `rate ${rate}`)
    })
  })

  describe('buildTalkbackSdp', () => {
    const sdp = (over: Partial<Parameters<typeof buildTalkbackSdp>[0]> = {}) =>
      buildTalkbackSdp({ localPort: 41234, payloadType: 110, sampleRateKHz: 16, srtp: SRTP, ...over })

    it('is a valid-looking SDP describing one audio stream on the local port', () => {
      const text = sdp()
      assert.ok(text.startsWith('v=0'))
      assert.match(text, /^m=audio 41234 RTP\/AVP 110\s*$/m)
    })

    it('declares the codec as MPEG4-GENERIC at the negotiated sample rate, mono', () => {
      assert.match(sdp({ sampleRateKHz: 16 }), /^a=rtpmap:110 MPEG4-GENERIC\/16000\/1\s*$/m)
      assert.match(sdp({ sampleRateKHz: 24 }), /^a=rtpmap:110 MPEG4-GENERIC\/24000\/1\s*$/m)
    })

    it('carries the AAC-ELD config for that rate in the fmtp line of the payload type', () => {
      assert.match(sdp({ sampleRateKHz: 16 }), /^a=fmtp:110 .*config=F8F0212C00BC00/m)
      assert.match(sdp({ sampleRateKHz: 24 }), /^a=fmtp:110 .*config=F8EC212C00BC00/m)
    })

    it('uses the negotiated payload type everywhere', () => {
      const text = sdp({ payloadType: 99 })
      assert.match(text, /RTP\/AVP 99/)
      assert.match(text, /a=rtpmap:99 /)
      assert.match(text, /a=fmtp:99 /)
      assert.doesNotMatch(text, /RTP\/AVP 110/)
    })

    it('hands ffmpeg the SRTP key and salt as base64 of key+salt', () => {
      const expected = Buffer.concat([SRTP.key, SRTP.salt]).toString('base64')
      assert.match(sdp(), new RegExp(`^a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${expected.replace(/[+/=]/g, '\\$&')}\\s*$`, 'm'))
    })
  })

  describe('buildTalkbackArgs', () => {
    it('lets ffmpeg read an SDP from stdin and use the udp, rtp and crypto protocols', () => {
      const args = buildTalkbackArgs({ samplingRate: 16000 })
      assert.ok(hasFlagValue(args, '-protocol_whitelist', 'pipe,udp,rtp,file,crypto'))
      assert.ok(hasFlagValue(args, '-f', 'sdp'))
      assert.ok(hasFlagValue(args, '-i', 'pipe:0'))
    })

    it('decodes the incoming AAC-ELD with libfdk_aac, as an input option', () => {
      const args = buildTalkbackArgs({ samplingRate: 16000 })
      const decoderAt = args.indexOf('libfdk_aac')
      assert.ok(decoderAt > 0, 'libfdk_aac is requested')
      assert.equal(args[decoderAt - 1], '-c:a')
      assert.ok(decoderAt < args.indexOf('-i'), 'the decoder is chosen before the input it applies to')
    })

    it('drops video and writes mono AAC ADTS to stdout at the camera sampling rate', () => {
      const args = buildTalkbackArgs({ samplingRate: 16000 })
      assert.ok(args.includes('-vn'))
      assert.ok(hasFlagValue(args, '-ar', '16000'))
      assert.ok(hasFlagValue(args, '-ac', '1'))
      assert.ok(hasFlagValue(args, '-f', 'adts'))
      assert.equal(args[args.length - 1], 'pipe:1')
    })

    it('follows the sampling rate the camera asks for', () => {
      assert.ok(hasFlagValue(buildTalkbackArgs({ samplingRate: 22050 }), '-ar', '22050'))
      assert.ok(hasFlagValue(buildTalkbackArgs({ samplingRate: 48000 }), '-ar', '48000'))
      assert.deepEqual(valuesAfter(buildTalkbackArgs({ samplingRate: 8000 }), '-ar'), ['8000'])
    })
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// TalkbackRelay

function relaySetup(opts: { camera?: CameraInfo; sampleRateKHz?: 16 | 24; payloadType?: number } = {}) {
  const camera = opts.camera ?? frontDoorG4Doorbell
  const source = mockSource()
  const runner = mockRunner()
  const ports = new PortAllocator({ min: PORT_MIN, max: PORT_MAX })
  const udp = fakeUdpFactory()
  const returnPort = ports.allocate() // owned by the caller (the stream session), never by the relay
  const baselinePorts = ports.inUse
  let ended = 0
  const relay = new TalkbackRelay(
    { camera: () => camera, source, runner, ports, createSocket: udp.create },
    {
      returnPort,
      srtp: SRTP,
      payloadType: opts.payloadType ?? 110,
      sampleRateKHz: opts.sampleRateKHz ?? 16,
      peerAddress: HOMEKIT_TARGET_ADDRESS,
      onEnded: () => {
        ended++
      },
    },
  )
  return {
    camera,
    source,
    runner,
    ports,
    udp,
    relay,
    returnPort,
    baselinePorts,
    get ended() {
      return ended
    },
    get socket(): FakeUdpSocket {
      assert.ok(udp.sockets[0], 'the relay created a socket')
      return udp.sockets[0]
    },
    get piped(): MockPipedProcess {
      assert.ok(runner.startedPiped[0], 'the relay started its ffmpeg')
      return runner.startedPiped[0]
    },
    /** start(), then the first RTP datagram, and wait until the relay is forwarding. */
    async goLive() {
      await relay.start()
      udp.sockets[0]!.emitMessage(rtpPacket({ seq: 1 }))
      await waitFor(() => relay.state === 'live', { what: 'the relay to go live' })
    },
  }
}

type RelayRig = ReturnType<typeof relaySetup>

const seqOf = (buf: Buffer) => buf.readUInt16BE(2)

/** Everything a finished relay must have released. */
function assertTornDown(t: RelayRig): void {
  assert.equal(t.relay.state, 'ended')
  assert.ok(t.socket.closeCalls >= 1, 'the UDP socket is closed')
  assert.equal(t.ports.inUse, t.baselinePorts, 'the local ffmpeg port is released')
  assert.equal(t.runner.running.length, 0, 'no ffmpeg left running')
  for (const channel of t.source.talkbackChannels) assert.ok(channel.closeCalls >= 1, 'the Protect channel is closed')
  for (const proc of t.runner.startedPiped) assert.ok(proc.stopCalls >= 1 || proc.exited, 'ffmpeg was stopped')
}

describe('TalkbackRelay', () => {
  describe('before anyone speaks', () => {
    it('listens on the return port and stays idle: no Protect call, no ffmpeg', async () => {
      const t = relaySetup()
      await t.relay.start()
      assert.equal(t.socket.bound, t.returnPort)
      assert.equal(t.relay.state, 'idle')
      assert.deepEqual(t.source.talkbackCalls, [])
      assert.equal(t.runner.started.length, 0)
      assert.equal(t.ports.inUse, t.baselinePorts)
    })

    it('drops RTCP without ever opening talkback', async () => {
      const t = relaySetup()
      await t.relay.start()
      for (const type of [200, 201, 192, 223]) t.socket.emitMessage(rtcpPacket(type))
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(t.relay.state, 'idle')
      assert.deepEqual(t.source.talkbackCalls, [])
      assert.equal(t.runner.started.length, 0)
      assert.equal(t.socket.sent.length, 0)
    })

    it('ignores datagrams from anyone but the HomeKit controller of this session', async () => {
      const t = relaySetup()
      await t.relay.start()
      t.socket.emitMessage(rtpPacket({ seq: 1 }), '192.168.1.66')
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(t.relay.state, 'idle')
      assert.deepEqual(t.source.talkbackCalls, [])
      assert.equal(t.runner.startedPiped.length, 0)
    })

    it('ignores datagrams that are not RTP version 2', async () => {
      const t = relaySetup()
      await t.relay.start()
      t.socket.emitMessage(Buffer.from('not rtp at all, just some bytes'))
      t.socket.emitMessage(Buffer.from([0x80, 110]))
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(t.relay.state, 'idle')
      assert.deepEqual(t.source.talkbackCalls, [])
    })
  })

  describe('the first RTP datagram', () => {
    it('opens Protect talkback for the camera, once', async () => {
      const t = relaySetup()
      await t.relay.start()
      t.socket.emitMessage(rtpPacket({ seq: 1 }))
      t.socket.emitMessage(rtpPacket({ seq: 2 }))
      t.socket.emitMessage(rtpPacket({ seq: 3 }))
      await waitFor(() => t.relay.state === 'live')
      assert.deepEqual(t.source.talkbackCalls, [t.camera.id])
    })

    it('is "connecting" while Protect is opening the channel, buffering what arrives meanwhile', async () => {
      const t = relaySetup()
      const gate = t.source.holdTalkback()
      await t.relay.start()
      t.socket.emitMessage(rtpPacket({ seq: 1 }))
      t.socket.emitMessage(rtpPacket({ seq: 2 }))
      await waitFor(() => t.source.talkbackCalls.length === 1)
      assert.equal(t.relay.state, 'connecting')
      assert.equal(t.runner.started.length, 0, 'no ffmpeg until the channel is open')
      assert.equal(t.socket.sent.length, 0)

      gate.resolve()
      await waitFor(() => t.relay.state === 'live')
      await waitFor(() => t.socket.sent.length === 2, { what: 'the buffered datagrams to be forwarded' })
      assert.deepEqual(t.socket.sent.map((s) => seqOf(s.buf)), [1, 2])
    })

    it('keeps only the newest 50 datagrams when many arrive while connecting', async () => {
      const t = relaySetup()
      const gate = t.source.holdTalkback()
      await t.relay.start()
      for (let seq = 1; seq <= 60; seq++) t.socket.emitMessage(rtpPacket({ seq }))
      await waitFor(() => t.source.talkbackCalls.length === 1)
      gate.resolve()
      await waitFor(() => t.relay.state === 'live')
      await waitFor(() => t.socket.sent.length >= 50)
      assert.equal(t.socket.sent.length, 50)
      assert.equal(seqOf(t.socket.sent[0]!.buf), 11, 'the oldest ten were dropped')
      assert.equal(seqOf(t.socket.sent[49]!.buf), 60)
    })

    it('does not buffer RTCP that arrives while connecting', async () => {
      const t = relaySetup()
      const gate = t.source.holdTalkback()
      await t.relay.start()
      t.socket.emitMessage(rtpPacket({ seq: 1 }))
      t.socket.emitMessage(rtcpPacket(200))
      await waitFor(() => t.source.talkbackCalls.length === 1)
      gate.resolve()
      await waitFor(() => t.relay.state === 'live')
      await waitFor(() => t.socket.sent.length >= 1)
      assert.deepEqual(t.socket.sent.map((s) => seqOf(s.buf)), [1])
    })
  })

  describe('live', () => {
    it('starts one piped ffmpeg decoding to the camera sampling rate, fed an SDP for a freshly allocated local port', async () => {
      const t = relaySetup()
      await t.goLive()
      assert.equal(t.runner.startedPiped.length, 1)
      assert.ok(hasFlagValue(t.piped.args, '-ar', '16000'))
      assert.equal(t.ports.inUse, t.baselinePorts + 1, 'one local port allocated for ffmpeg')

      const match = /^m=audio (\d+) RTP\/AVP 110\s*$/m.exec(t.piped.stdin)
      assert.ok(match, 'the SDP names the local port')
      const localPort = Number(match[1])
      assert.ok(localPort >= PORT_MIN && localPort <= PORT_MAX)
      assert.notEqual(localPort, t.returnPort)
    })

    it('uses the sampling rate the Protect channel reports', async () => {
      const t = relaySetup()
      t.source.setTalkbackSamplingRate(24000)
      await t.goLive()
      assert.ok(hasFlagValue(t.piped.args, '-ar', '24000'))
    })

    it('describes the negotiated stream in the SDP: payload type, sample rate and SRTP key', async () => {
      const t = relaySetup({ sampleRateKHz: 24, payloadType: 111 })
      await t.goLive()
      assert.match(t.piped.stdin, /RTP\/AVP 111/)
      assert.match(t.piped.stdin, /MPEG4-GENERIC\/24000\/1/)
      assert.ok(t.piped.stdin.includes(Buffer.concat([SRTP.key, SRTP.salt]).toString('base64')))
    })

    it('forwards the RTP to ffmpeg on localhost, the first datagram included, in order and unchanged', async () => {
      const t = relaySetup()
      await t.goLive()
      const localPort = Number(/^m=audio (\d+)/m.exec(t.piped.stdin)![1])
      const later = [rtpPacket({ seq: 2, payload: 'two' }), rtpPacket({ seq: 3, payload: 'three' })]
      for (const packet of later) t.socket.emitMessage(packet)
      await waitFor(() => t.socket.sent.length === 3)

      assert.deepEqual(t.socket.sent.map((s) => seqOf(s.buf)), [1, 2, 3])
      for (const sent of t.socket.sent) {
        assert.equal(sent.port, localPort)
        assert.equal(sent.address, '127.0.0.1')
      }
      assert.ok(t.socket.sent[2]!.buf.equals(later[1]!))
    })

    it('never forwards RTCP', async () => {
      const t = relaySetup()
      await t.goLive()
      const before = t.socket.sent.length
      t.socket.emitMessage(rtcpPacket(200))
      t.socket.emitMessage(rtcpPacket(201))
      t.socket.emitMessage(rtpPacket({ seq: 9 }))
      await waitFor(() => t.socket.sent.length === before + 1)
      assert.deepEqual(t.socket.sent.slice(before).map((s) => seqOf(s.buf)), [9])
    })

    it('sends what ffmpeg produces to Protect, in order', async () => {
      const t = relaySetup()
      await t.goLive()
      const channel = t.source.talkbackChannels[0]!
      t.piped.push(new Uint8Array([1, 2]))
      t.piped.push(new Uint8Array([3]))
      await waitFor(() => channel.received.length === 2, { what: 'the audio to reach the Protect channel' })
      assert.deepEqual(channel.received.map((c) => [...c]), [[1, 2], [3]])
      assert.equal(channel.sendCalls, 1)
    })

    it('is still live and open after a quiet moment', async () => {
      const t = relaySetup()
      await t.goLive()
      await new Promise((resolve) => setTimeout(resolve, 30))
      assert.equal(t.relay.state, 'live')
      assert.equal(t.ended, 0)
    })
  })

  describe('ending', () => {
    it('stop() tears everything down and does not report an unexpected end', async () => {
      const t = relaySetup()
      await t.goLive()
      t.relay.stop()
      assertTornDown(t)
      assert.equal(t.ended, 0)
    })

    it('stop() before anyone spoke closes the socket and never touches Protect', async () => {
      const t = relaySetup()
      await t.relay.start()
      t.relay.stop()
      assert.equal(t.relay.state, 'ended')
      assert.ok(t.socket.closeCalls >= 1)
      assert.deepEqual(t.source.talkbackCalls, [])
      assert.equal(t.runner.started.length, 0)
      assert.equal(t.ended, 0)
    })

    it('stop() is idempotent', async () => {
      const t = relaySetup()
      await t.goLive()
      t.relay.stop()
      assert.doesNotThrow(() => t.relay.stop())
      assertTornDown(t)
      assert.equal(t.ended, 0)
    })

    it('forwards nothing and opens nothing after it has ended', async () => {
      const t = relaySetup()
      await t.goLive()
      t.relay.stop()
      const sent = t.socket.sent.length
      t.socket.emitMessage(rtpPacket({ seq: 77 }))
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(t.socket.sent.length, sent)
      assert.equal(t.source.talkbackCalls.length, 1)
    })

    it('ends, reporting it once, when ffmpeg exits by itself', async () => {
      const t = relaySetup()
      await t.goLive()
      t.piped.exit({ code: 1 })
      await waitFor(() => t.relay.state === 'ended')
      assertTornDown(t)
      assert.equal(t.ended, 1)
    })

    it('ends, reporting it once, when the Protect channel breaks', async () => {
      const t = relaySetup()
      await t.goLive()
      t.source.talkbackChannels[0]!.failSend(new Error('camera hung up'))
      await waitFor(() => t.relay.state === 'ended')
      assertTornDown(t)
      assert.equal(t.ended, 1)
    })

    it('ends, reporting it once, when the Protect channel finishes on its own', async () => {
      const t = relaySetup()
      await t.goLive()
      t.source.talkbackChannels[0]!.endSend()
      await waitFor(() => t.relay.state === 'ended')
      assertTornDown(t)
      assert.equal(t.ended, 1)
    })

    it('reports an unexpected end only once even if several things fail together', async () => {
      const t = relaySetup()
      await t.goLive()
      t.source.talkbackChannels[0]!.failSend()
      t.piped.exit()
      await waitFor(() => t.relay.state === 'ended')
      t.relay.stop()
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(t.ended, 1)
    })

    it('ends cleanly, without ffmpeg and without retrying, when Protect is down', async () => {
      const t = relaySetup()
      t.source.setTalkbackError(unreachableError())
      await t.relay.start()
      t.socket.emitMessage(rtpPacket({ seq: 1 }))
      await waitFor(() => t.relay.state === 'ended', { what: 'the relay to give up' })

      assert.equal(t.runner.started.length, 0, 'ffmpeg was never started')
      assert.ok(t.socket.closeCalls >= 1)
      assert.equal(t.ports.inUse, t.baselinePorts)
      assert.equal(t.ended, 1)

      t.source.setTalkbackError(undefined)
      t.socket.emitMessage(rtpPacket({ seq: 2 }))
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(t.source.talkbackCalls.length, 1, 'a relay never retries')
      assert.equal(t.relay.state, 'ended')
    })

    it('ends cleanly for any other failure to open the channel', async () => {
      const t = relaySetup()
      t.source.setTalkbackError(new Error('speaker busy'))
      await t.relay.start()
      t.socket.emitMessage(rtpPacket({ seq: 1 }))
      await waitFor(() => t.relay.state === 'ended')
      assert.equal(t.runner.started.length, 0)
      assert.equal(t.ended, 1)
    })

    it('closes a channel that arrives after stop(), starts no ffmpeg for it, and reports nothing', async () => {
      const t = relaySetup()
      const gate = t.source.holdTalkback()
      await t.relay.start()
      t.socket.emitMessage(rtpPacket({ seq: 1 }))
      await waitFor(() => t.source.talkbackCalls.length === 1)

      t.relay.stop()
      assert.equal(t.relay.state, 'ended')
      gate.resolve()
      await waitFor(() => t.source.talkbackChannels.length === 1, { what: 'the late channel to be handed out' })
      await waitFor(() => t.source.talkbackChannels[0]!.closeCalls >= 1, { what: 'the late channel to be closed' })

      assert.equal(t.runner.started.length, 0)
      assert.equal(t.ports.inUse, t.baselinePorts)
      assert.equal(t.socket.sent.length, 0)
      assert.equal(t.ended, 0)
    })

    it('does not report an end for a failed open that stop() already pre-empted', async () => {
      const t = relaySetup()
      const gate = t.source.holdTalkback()
      await t.relay.start()
      t.socket.emitMessage(rtpPacket({ seq: 1 }))
      await waitFor(() => t.source.talkbackCalls.length === 1)
      t.relay.stop()
      gate.reject(unreachableError())
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(t.ended, 0)
      assert.equal(t.relay.state, 'ended')
    })
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Streaming delegate integration

function delegateSetup(camera: CameraInfo = frontDoorG4Doorbell) {
  const source = mockSource()
  const runner = mockRunner()
  const events: string[] = []
  class SpyPorts extends PortAllocator {
    override release(port: number): void {
      events.push(`release:${port}`)
      super.release(port)
    }
  }
  const ports = new SpyPorts({ min: PORT_MIN, max: PORT_MAX })
  const udp = fakeUdpFactory()
  const unexpectedStops: string[] = []
  const delegate = new ProtectStreamingDelegate({
    camera: () => camera,
    source,
    runner,
    ports,
    transcodes: new TranscodeBudget(2),
    snapshots: new SnapshotCache(),
    options: { forceTranscode: false },
    createReturnSocket: fakeUdpFactory().create, // RTCP return-port listeners: never real sockets in tests
    createUdpSocket: () => {
      const socket = udp.create()
      const close = socket.close.bind(socket)
      socket.close = () => {
        events.push(`socket-close:${socket.bound}`)
        close()
      }
      return socket
    },
    onUnexpectedStop: (id) => unexpectedStops.push(id),
  })

  const prepare = (sessionID: string) =>
    new Promise<PrepareStreamResponse>((resolve, reject) => {
      delegate.prepareStream(prepareRequest(sessionID), (error, response) => (error || !response ? reject(error) : resolve(response)))
    })
  const start = (request: StartStreamRequest) =>
    new Promise<Error | undefined>((resolve) => {
      delegate.handleStreamRequest(request, (error) => resolve(error))
    })
  const stop = (sessionID: string) =>
    new Promise<Error | undefined>((resolve) => {
      delegate.handleStreamRequest(stopRequest(sessionID), (error) => resolve(error))
    })
  return {
    camera,
    source,
    runner,
    ports,
    udp,
    delegate,
    events,
    unexpectedStops,
    prepare,
    start,
    stop,
    /** prepare + START; returns the response (its audio.port is where HomeKit's return audio arrives). */
    async open(sessionID: string, request: StartStreamRequest = startRequest(sessionID)) {
      const response = await prepare(sessionID)
      assert.equal(await start(request), undefined)
      return response
    },
    /** The live-view ffmpeg (the first process started). */
    get live() {
      return runner.started[0]!
    },
    /** Sends one RTP datagram into the session's audio return socket and waits for talkback to be live. */
    async speak(index = 0) {
      const socket = udp.sockets[index]
      assert.ok(socket, 'a talkback socket exists for this session')
      socket.emitMessage(rtpPacket({ seq: 1 }))
      await waitFor(() => runner.startedPiped.length > index, { what: 'the talkback ffmpeg' })
    },
  }
}

/** The UDP port announced to HomeKit for return audio. */
function audioPortOf(response: PrepareStreamResponse): number {
  return (response.audio as { port: number }).port
}

function assertNothingLeft(t: ReturnType<typeof delegateSetup>): void {
  assert.equal(t.ports.inUse, 0, 'every port released')
  assert.equal(t.runner.running.length, 0, 'no ffmpeg left running (the piped one included)')
  assert.equal(t.udp.open.length, 0, 'no socket left open')
  assert.equal(t.delegate.activeStreams, 0)
}

describe('talkback in a live view', () => {
  describe('when a relay is created', () => {
    it('listens on the audio return port that was announced to HomeKit, for a camera with a speaker', async () => {
      const t = delegateSetup()
      const response = await t.open('s1')
      assert.equal(t.udp.sockets.length, 1)
      assert.equal(t.udp.sockets[0]!.bound, audioPortOf(response))
      assert.deepEqual(t.source.talkbackCalls, [], 'Protect is not touched until HomeKit actually sends audio')
    })

    it('creates no relay and no socket for a camera without a speaker', async () => {
      const t = delegateSetup(garageG3Flex)
      await t.open('s1')
      assert.equal(t.udp.sockets.length, 0)
      assert.equal(t.runner.startedPiped.length, 0)
    })

    it('creates no relay when the negotiated audio codec is not AAC-ELD', async () => {
      const t = delegateSetup()
      const request = startRequest('s1')
      const opus = { ...request, audio: { ...request.audio, codec: AudioStreamingCodecType.OPUS } } as StartStreamRequest
      await t.open('s1', opus)
      assert.equal(t.udp.sockets.length, 0)
    })

    it('creates no socket for a session that was prepared but never started', async () => {
      const t = delegateSetup()
      await t.prepare('s1')
      assert.equal(t.udp.sockets.length, 0)
    })

    it('opens Protect talkback for the camera when HomeKit audio arrives, using the session SRTP key and negotiated format', async () => {
      const t = delegateSetup()
      await t.open('s1')
      await t.speak()
      assert.deepEqual(t.source.talkbackCalls, [t.camera.id])
      assert.equal(t.runner.started.length, 2, 'the live view plus the talkback ffmpeg')
      const stdin = t.runner.startedPiped[0]!.stdin
      assert.match(stdin, /RTP\/AVP 110/)
      assert.match(stdin, /MPEG4-GENERIC\/16000\/1/)
      assert.ok(stdin.includes(Buffer.concat([Buffer.alloc(16, 0x33), Buffer.alloc(14, 0x44)]).toString('base64')))
    })

    it('uses the negotiated sample rate (24 kHz)', async () => {
      const t = delegateSetup()
      const request = startRequest('s1')
      const at24 = { ...request, audio: { ...request.audio, sample_rate: AudioStreamingSamplerate.KHZ_24 } } as StartStreamRequest
      await t.open('s1', at24)
      await t.speak()
      assert.match(t.runner.startedPiped[0]!.stdin, /MPEG4-GENERIC\/24000\/1/)
    })

    it('gives each session its own relay', async () => {
      const t = delegateSetup()
      const first = await t.open('s1')
      const second = await t.open('s2')
      assert.equal(t.udp.sockets.length, 2)
      assert.notEqual(audioPortOf(first), audioPortOf(second))
    })
  })

  describe('every way a live view ends leaves nothing behind', () => {
    it('STOP with talkback live', async () => {
      const t = delegateSetup()
      await t.open('s1')
      await t.speak()
      assert.equal(await t.stop('s1'), undefined)
      assertNothingLeft(t)
      assert.ok(t.source.talkbackChannels[0]!.closeCalls >= 1)
      assert.ok(t.runner.startedPiped[0]!.stopCalls >= 1)
    })

    it('STOP with talkback idle', async () => {
      const t = delegateSetup()
      await t.open('s1')
      await t.stop('s1')
      assertNothingLeft(t)
    })

    it('STOP while talkback is still connecting', async () => {
      const t = delegateSetup()
      const gate = t.source.holdTalkback()
      await t.open('s1')
      t.udp.sockets[0]!.emitMessage(rtpPacket({ seq: 1 }))
      await waitFor(() => t.source.talkbackCalls.length === 1)
      await t.stop('s1')
      gate.resolve()
      await waitFor(() => t.source.talkbackChannels.length === 1)
      await waitFor(() => t.source.talkbackChannels[0]!.closeCalls >= 1)
      assertNothingLeft(t)
      assert.equal(t.runner.startedPiped.length, 0)
    })

    it('stopAll() with talkback live', async () => {
      const t = delegateSetup()
      await t.open('s1')
      await t.speak()
      t.delegate.stopAll()
      assertNothingLeft(t)
      assert.ok(t.source.talkbackChannels[0]!.closeCalls >= 1)
    })

    it('stopAll() with several sessions, some with talkback', async () => {
      const t = delegateSetup()
      await t.open('s1')
      await t.open('s2')
      await t.speak(0)
      t.delegate.stopAll()
      assertNothingLeft(t)
    })

    it('stopAll() for a session that was prepared but never started', async () => {
      const t = delegateSetup()
      await t.prepare('s1')
      t.delegate.stopAll()
      assertNothingLeft(t)
    })

    it('the live-view ffmpeg dying on its own', async () => {
      const t = delegateSetup()
      await t.open('s1')
      await t.speak()
      t.live.exit({ code: 1 })
      assertNothingLeft(t)
      assert.deepEqual(t.unexpectedStops, ['s1'])
      assert.ok(t.source.talkbackChannels[0]!.closeCalls >= 1)
    })

    it('stopping one session leaves the other session talking', async () => {
      const t = delegateSetup()
      await t.open('s1')
      await t.open('s2')
      await t.speak(0)
      await t.speak(1)
      await t.stop('s1')
      assert.equal(t.udp.open.length, 1)
      assert.equal(t.runner.startedPiped[1]!.stopCalls, 0)
      assert.equal(t.source.talkbackChannels[1]!.closeCalls, 0)
      await t.stop('s2')
      assertNothingLeft(t)
    })

    it('shuts the relay down before the audio return port is released, so the port is never reused while still bound', async () => {
      const t = delegateSetup()
      const response = await t.open('s1')
      await t.speak()
      await t.stop('s1')
      const closed = t.events.indexOf(`socket-close:${audioPortOf(response)}`)
      const released = t.events.indexOf(`release:${audioPortOf(response)}`)
      assert.ok(closed >= 0, 'the relay socket was closed')
      assert.ok(released >= 0, 'the return port was released')
      assert.ok(closed < released, `socket closed (${closed}) before the port was released (${released})`)
    })
  })

  describe('talkback ends on its own', () => {
    it('keeps the live view running when Protect is down: no forced stop, the audio port stays reserved until the session ends', async () => {
      const t = delegateSetup()
      t.source.setTalkbackError(unreachableError())
      await t.open('s1')
      const portsBefore = t.ports.inUse
      t.udp.sockets[0]!.emitMessage(rtpPacket({ seq: 1 }))
      await waitFor(() => t.udp.open.length === 0, { what: 'the relay to give up its socket' })

      assert.equal(t.delegate.activeStreams, 1)
      assert.equal(t.live.stopCalls, 0)
      assert.equal(t.live.exited, false)
      assert.deepEqual(t.unexpectedStops, [], 'the controller is not told the stream ended')
      assert.equal(t.ports.inUse, portsBefore, 'the audio return port is only released with the session')
      assert.equal(t.runner.startedPiped.length, 0)

      await t.stop('s1')
      assertNothingLeft(t)
    })

    it('keeps the live view running when the Protect channel breaks mid-conversation', async () => {
      const t = delegateSetup()
      await t.open('s1')
      await t.speak()
      t.source.talkbackChannels[0]!.failSend(new Error('camera hung up'))
      await waitFor(() => t.runner.startedPiped[0]!.stopCalls >= 1, { what: 'the talkback ffmpeg to be stopped' })

      assert.equal(t.delegate.activeStreams, 1)
      assert.equal(t.live.stopCalls, 0)
      assert.deepEqual(t.unexpectedStops, [])
      await t.stop('s1')
      assertNothingLeft(t)
    })

    it('does not start talking again for the rest of that session', async () => {
      const t = delegateSetup()
      t.source.setTalkbackError(unreachableError())
      await t.open('s1')
      t.udp.sockets[0]!.emitMessage(rtpPacket({ seq: 1 }))
      await waitFor(() => t.udp.open.length === 0)
      t.source.setTalkbackError(undefined)
      t.udp.sockets[0]!.emitMessage(rtpPacket({ seq: 2 }))
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(t.source.talkbackCalls.length, 1)
      await t.stop('s1')
      assertNothingLeft(t)
    })
  })

  describe('cameras without a speaker', () => {
    it('stop and stopAll still leave nothing behind', async () => {
      const t = delegateSetup(garageG3Flex)
      await t.open('s1')
      await t.stop('s1')
      assertNothingLeft(t)
    })
  })
})
