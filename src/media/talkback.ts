import { createSocket } from 'node:dgram'
import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { CameraInfo, Log, ProtectSource, TalkbackChannel } from '../protect/types.ts'
import type { FfmpegPipedProcess, FfmpegRunner } from './ffmpeg-runner.ts'
import type { PortAllocator } from './ports.ts'

/*
 * HomeKit two-way audio: the Home app sends AAC-ELD over SRTP to the "return" port we announced in the stream setup
 * answer, multiplexed with RTCP on the same port. The relay
 *
 *   UDP return port --(drop RTCP)--> ffmpeg (SDP on stdin, decodes AAC-ELD with libfdk_aac, encodes ADTS AAC)
 *                                       --stdout--> Protect talkback channel (unifi-protect) --> camera speaker
 *
 * The RTP/RTCP demultiplexing (RFC 5761: second byte 192-223 is RTCP) and the SDP-on-stdin ffmpeg input follow the
 * approach of homebridge-plugin-utils' RTP demuxer and homebridge-unifi-protect's talkback pipeline (ISC, hjdhjd). B5:
 * nothing is imported from those packages; this is our own small implementation of the same wire contract.
 */

/** The slice of `dgram.Socket` the relay uses; tests inject a fake. */
export interface UdpSocketLike {
  bind(port: number, cb?: () => void): void
  on(event: 'message', cb: (msg: Buffer, rinfo: { address: string }) => void): this
  on(event: 'error', cb: (err: Error) => void): this
  send(msg: Buffer, port: number, address: string): void
  close(): void
}

export function createUdpSocket(): UdpSocketLike {
  return createSocket('udp4') as unknown as UdpSocketLike
}

const RTCP_FIRST = 192
const RTCP_LAST = 223
const MAX_BUFFERED_PACKETS = 50
const LOCALHOST = '127.0.0.1'

/** RTP and RTCP both carry version 2 in the top two bits of the first byte; anything else is not ours. */
function isRtpVersion2(packet: Buffer): boolean {
  return packet.length >= 12 && packet[0]! >> 6 === 2
}

/** RFC 5761: an RTP-version-2 packet whose second byte is 192-223 is RTCP (payload types 72-95 are reserved so they never collide). */
export function isRtcp(packet: Buffer): boolean {
  return packet.length >= 2 && packet[1]! >= RTCP_FIRST && packet[1]! <= RTCP_LAST
}

/** AudioSpecificConfig for AAC-ELD, mono: object type 39, sampling-frequency index, one channel, then the fixed ELD GASpecificConfig. */
export function aacEldConfig(sampleRateKHz: number): string {
  switch (sampleRateKHz) {
    case 16:
      return 'F8F0212C00BC00'
    case 24:
      return 'F8EC212C00BC00'
    default:
      throw new Error(`unsupported AAC-ELD sample rate ${sampleRateKHz} kHz`)
  }
}

export interface TalkbackSdpOptions {
  localPort: number
  payloadType: number
  sampleRateKHz: number
  srtp: { key: Buffer; salt: Buffer }
}

export function buildTalkbackSdp(opts: TalkbackSdpOptions): string {
  const { localPort, payloadType: pt, sampleRateKHz } = opts
  return [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=Talk',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    `m=audio ${localPort} RTP/AVP ${pt}`,
    `a=rtpmap:${pt} MPEG4-GENERIC/${sampleRateKHz * 1000}/1`,
    `a=fmtp:${pt} profile-level-id=1;mode=AAC-hbr;sizelength=13;indexlength=3;indexdeltalength=3;config=${aacEldConfig(sampleRateKHz)}`,
    `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${Buffer.concat([opts.srtp.key, opts.srtp.salt]).toString('base64')}`,
    '',
  ].join('\n')
}

/** Decode the SRTP AAC-ELD from stdin's SDP; encode AAC-LC ADTS (what Protect's talkback channel takes) at the camera's rate. */
export function buildTalkbackArgs(opts: { samplingRate: number }): string[] {
  return [
    '-hide_banner',
    '-nostats',
    '-loglevel',
    'warning',
    '-protocol_whitelist',
    'pipe,udp,rtp,file,crypto',
    '-f',
    'sdp',
    '-c:a',
    'libfdk_aac',
    '-i',
    'pipe:0',
    '-vn',
    '-map',
    '0:a:0',
    '-c:a',
    'libfdk_aac',
    '-profile:a',
    'aac_low',
    '-ar',
    String(opts.samplingRate),
    '-ac',
    '1',
    '-f',
    'adts',
    'pipe:1',
  ]
}

export interface TalkbackDeps {
  camera: () => CameraInfo
  source: ProtectSource
  runner: FfmpegRunner
  ports: PortAllocator
  createSocket?: () => UdpSocketLike
  log?: Log
}

export interface TalkbackParams {
  returnPort: number
  srtp: { key: Buffer; salt: Buffer }
  payloadType: number
  sampleRateKHz: number
  /**
   * The HomeKit controller's address from the stream setup. Datagrams from anywhere else are dropped, so a stray or
   * hostile sender on the LAN cannot open a Protect talkback channel or feed the camera speaker.
   */
  peerAddress?: string
  /** Called once when talkback ended on its own (Protect down, ffmpeg died, channel closed); never after `stop()`. */
  onEnded?: () => void
}

export type TalkbackState = 'idle' | 'connecting' | 'live' | 'ended'

/**
 * One talkback relay per HomeKit live-view session of a camera with a speaker. It costs nothing until the user speaks:
 * the Protect talkback channel and ffmpeg start on the first RTP packet. It never retries; a new live view makes a new relay.
 */
export class TalkbackRelay {
  readonly #deps: TalkbackDeps
  readonly #params: TalkbackParams
  readonly #log: Log
  #state: TalkbackState = 'idle'
  #socket: UdpSocketLike | undefined
  #channel: TalkbackChannel | undefined
  #process: FfmpegPipedProcess | undefined
  #localPort: number | undefined
  #buffered: Buffer[] = []

  constructor(deps: TalkbackDeps, params: TalkbackParams) {
    this.#deps = deps
    this.#params = params
    this.#log = deps.log ?? silentLog
  }

  get state(): TalkbackState {
    return this.#state
  }

  start(): void {
    if (this.#socket || this.#state !== 'idle') return
    const socket = (this.#deps.createSocket ?? createUdpSocket)()
    this.#socket = socket
    socket.on('error', (err) => {
      this.#log.warn(`${this.#deps.camera().name}: talkback socket failed: ${errorMessage(err)}`)
      this.#end(true)
    })
    socket.on('message', (packet, rinfo) => {
      const { peerAddress } = this.#params
      if (peerAddress !== undefined && rinfo?.address !== peerAddress) return
      if (!isRtpVersion2(packet)) return
      this.#onPacket(packet)
    })
    try {
      socket.bind(this.#params.returnPort)
    } catch (err) {
      this.#log.warn(`${this.#deps.camera().name}: talkback could not listen on ${this.#params.returnPort}: ${errorMessage(err)}`)
      this.#end(true)
    }
  }

  /** Tears everything down. Idempotent; does not call `onEnded`. */
  stop(): void {
    this.#end(false)
  }

  #onPacket(packet: Buffer): void {
    if (this.#state === 'ended' || isRtcp(packet)) return
    if (this.#state === 'live') {
      this.#forward(packet)
      return
    }
    if (this.#state === 'connecting') {
      this.#buffered.push(packet)
      if (this.#buffered.length > MAX_BUFFERED_PACKETS) this.#buffered.shift()
      return
    }
    this.#state = 'connecting'
    this.#buffered = [packet]
    void this.#connect()
  }

  async #connect(): Promise<void> {
    const camera = this.#deps.camera()
    let channel: TalkbackChannel
    try {
      channel = await this.#deps.source.openTalkback(camera.id)
    } catch (err) {
      if (this.#state === 'ended') return
      this.#log.warn(`${camera.name}: talkback unavailable: ${errorMessage(err)}`)
      this.#end(true)
      return
    }
    if (this.#state === 'ended') {
      // stop() raced the negotiation: do not leave a Protect channel open.
      channel.close().catch(() => {})
      return
    }
    this.#channel = channel

    try {
      const localPort = this.#deps.ports.allocate()
      this.#localPort = localPort
      const sdp = buildTalkbackSdp({
        localPort,
        payloadType: this.#params.payloadType,
        sampleRateKHz: this.#params.sampleRateKHz,
        srtp: this.#params.srtp,
      })
      const proc = this.#deps.runner.startPiped(buildTalkbackArgs({ samplingRate: channel.samplingRate }), {
        stdin: sdp,
        onExit: (info) => {
          if (this.#state === 'ended') return
          this.#log.warn(`${camera.name}: talkback ffmpeg ended (code ${info.code}, signal ${info.signal})${info.stderrTail ? `\n${info.stderrTail}` : ''}`)
          this.#end(true)
        },
      })
      this.#process = proc
      this.#state = 'live'
      this.#log.info(`${camera.name}: two-way audio live (${channel.samplingRate} Hz)`)
      for (const packet of this.#buffered) this.#forward(packet)
      this.#buffered = []

      channel.send(proc.output).then(
        () => this.#end(true),
        (err: unknown) => {
          if (this.#state === 'ended') return
          this.#log.warn(`${camera.name}: talkback channel failed: ${errorMessage(err)}`)
          this.#end(true)
        },
      )
    } catch (err) {
      this.#log.warn(`${camera.name}: two-way audio failed to start: ${errorMessage(err)}`)
      this.#end(true)
    }
  }

  #forward(packet: Buffer): void {
    if (this.#localPort === undefined) return
    try {
      this.#socket?.send(packet, this.#localPort, LOCALHOST)
    } catch {
      // A datagram to a local port that is not (yet) listening: UDP, nothing to do.
    }
  }

  #end(notify: boolean): void {
    if (this.#state === 'ended') return
    this.#state = 'ended'
    this.#buffered = []
    this.#process?.stop()
    this.#process = undefined
    const channel = this.#channel
    this.#channel = undefined
    channel?.close().catch(() => {})
    const socket = this.#socket
    this.#socket = undefined
    try {
      socket?.close()
    } catch {
      // already closed
    }
    if (this.#localPort !== undefined) this.#deps.ports.release(this.#localPort)
    this.#localPort = undefined
    if (notify) this.#params.onEnded?.()
  }
}
