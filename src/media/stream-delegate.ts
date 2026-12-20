import { randomBytes } from 'node:crypto'
import { AudioStreamingCodecType, StreamRequestTypes } from '@homebridge/hap-nodejs'
import type {
  CameraStreamingDelegate,
  PrepareStreamCallback,
  PrepareStreamRequest,
  SnapshotRequest,
  SnapshotRequestCallback,
  StartStreamRequest,
  StreamRequestCallback,
  StreamingRequest,
} from '@homebridge/hap-nodejs'
import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { CameraInfo, Log, ProtectSource } from '../protect/types.ts'
import type { SnapshotCache } from '../protect/snapshot-cache.ts'
import { selectStream } from './channel-select.ts'
import type { StreamPlan } from './channel-select.ts'
import { buildFfmpegArgs } from './ffmpeg-args.ts'
import type { FfmpegProcess, FfmpegRunner } from './ffmpeg-runner.ts'
import type { PortAllocator } from './ports.ts'
import { MediaRelay, ReturnPortListener } from './return-ports.ts'
import { fetchSnapshot } from './snapshot.ts'
import { TalkbackRelay } from './talkback.ts'
import type { UdpSocketLike } from './talkback.ts'

/** B6: hard cap on concurrent CPU transcodes, shared by every camera. */
export class TranscodeBudget {
  readonly #max: number
  #active = 0

  constructor(max: number) {
    this.#max = max
  }

  get active(): number {
    return this.#active
  }

  get available(): boolean {
    return this.#active < this.#max
  }

  tryAcquire(): boolean {
    if (!this.available) return false
    this.#active++
    return true
  }

  release(): void {
    if (this.#active > 0) this.#active--
  }
}

export interface StreamDelegateDeps {
  camera: () => CameraInfo
  source: ProtectSource
  runner: FfmpegRunner
  ports: PortAllocator
  transcodes: TranscodeBudget
  snapshots: SnapshotCache
  options?: { maxWidth?: number; forceTranscode?: boolean; padToRequestedSize?: boolean; mainProfileOnly?: boolean }
  /** Test seam: the UDP socket two-way audio listens on. */
  createUdpSocket?: () => UdpSocketLike
  /** Socket factory for the RTCP return-port listeners (separate from talkback's so each can be faked independently). */
  createReturnSocket?: () => UdpSocketLike
  /** Called when ffmpeg dies on its own, so the controller can tell the Home app the stream ended. */
  onUnexpectedStop?: (sessionId: string) => void
  log?: Log
}

interface PreparedSession {
  address: string
  videoPort: number
  audioPort: number
  videoSsrc: number
  audioSsrc: number
  videoSrtp: { key: Buffer; salt: Buffer }
  audioSrtp: { key: Buffer; salt: Buffer }
  videoReturnPort: number
  audioReturnPort: number
}

interface LiveSession {
  prepared: PreparedSession
  process?: FfmpegProcess
  talkback?: TalkbackRelay
  /** Keeps the announced return ports bound so the controller's RTCP is not bounced with ICMP port unreachable. */
  returnPorts?: ReturnPortListener
  relay?: MediaRelay
  relayPort?: number
  transcoding: boolean
  cancelled: boolean
}

export class ProtectStreamingDelegate implements CameraStreamingDelegate {
  readonly #deps: StreamDelegateDeps
  readonly #log: Log
  readonly #prepared = new Map<string, PreparedSession>()
  readonly #live = new Map<string, LiveSession>()

  constructor(deps: StreamDelegateDeps) {
    this.#deps = deps
    this.#log = deps.log ?? silentLog
  }

  get activeStreams(): number {
    return this.#live.size
  }

  handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback): void {
    const camera = this.#deps.camera()
    this.#deps.snapshots
      .get(camera.id, () => fetchSnapshot(this.#deps, camera, request.width, request.height))
      .then((jpeg) => callback(undefined, jpeg))
      .catch((err: unknown) => {
        this.#log.warn(`${camera.name}: snapshot failed: ${errorMessage(err)}`)
        callback(asError(err))
      })
  }

  prepareStream(request: PrepareStreamRequest, callback: PrepareStreamCallback): void {
    const { ports } = this.#deps
    let videoReturnPort: number | undefined
    try {
      videoReturnPort = ports.allocate()
      const audioReturnPort = ports.allocate()
      const prepared: PreparedSession = {
        address: request.targetAddress,
        videoPort: request.video.port,
        audioPort: request.audio.port,
        videoSsrc: ssrc(),
        audioSsrc: ssrc(),
        videoSrtp: { key: request.video.srtp_key, salt: request.video.srtp_salt },
        audioSrtp: { key: request.audio.srtp_key, salt: request.audio.srtp_salt },
        videoReturnPort,
        audioReturnPort,
      }
      this.#prepared.set(request.sessionID, prepared)
      callback(undefined, {
        // Echoing the controller's SRTP parameters is the proven pattern: both directions share one key.
        video: { port: videoReturnPort, ssrc: prepared.videoSsrc, srtp_key: prepared.videoSrtp.key, srtp_salt: prepared.videoSrtp.salt },
        audio: { port: audioReturnPort, ssrc: prepared.audioSsrc, srtp_key: prepared.audioSrtp.key, srtp_salt: prepared.audioSrtp.salt },
      })
    } catch (err) {
      if (videoReturnPort !== undefined) ports.release(videoReturnPort)
      this.#log.warn(`${this.#deps.camera().name}: preparing a live view failed: ${errorMessage(err)}`)
      callback(asError(err))
    }
  }

  handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback): void {
    switch (request.type) {
      case StreamRequestTypes.START:
        void this.#start(request, callback)
        return
      case StreamRequestTypes.STOP:
        this.#log.info(`${this.#deps.camera().name}: HomeKit stopped the live view`)
        this.#stop(request.sessionID)
        callback()
        return
      default:
        callback() // RECONFIGURE: the Home app adapts to the stream we send; nothing to do for copy/fixed transcode
    }
  }

  /** Kills every ffmpeg child and frees ports and transcode slots (shutdown, bridge unpublish). */
  stopAll(): void {
    for (const id of [...this.#live.keys()]) this.#stop(id)
    for (const id of [...this.#prepared.keys()]) this.#releasePrepared(id)
  }

  async #start(request: StartStreamRequest, callback: StreamRequestCallback): Promise<void> {
    const { source, runner, transcodes, options } = this.#deps
    const prepared = this.#prepared.get(request.sessionID)
    if (!prepared) return callback(new Error(`no prepared session ${request.sessionID}`))
    if (this.#live.has(request.sessionID)) return callback(new Error(`session ${request.sessionID} already started`))

    const camera = this.#deps.camera()
    const live: LiveSession = { prepared, transcoding: false, cancelled: false }
    this.#live.set(request.sessionID, live)

    try {
      let plan = this.#plan(camera, request.video.width, transcodes.available)
      if (plan.mode === 'transcode') {
        if (transcodes.tryAcquire()) live.transcoding = true
        else plan = this.#plan(camera, request.video.width, false)
      }

      const input = await source.rtspUrl(camera.id, plan.channel.id)
      if (live.cancelled) return callback()

      // What the controller negotiated (no keys): invaluable when a live view spins on a device we cannot see.
      this.#log.info(
        `${camera.name}: HomeKit start request video=${JSON.stringify(request.video)} audio=${JSON.stringify(request.audio)} ` +
          `(announced ssrc video=${prepared.videoSsrc} audio=${prepared.audioSsrc}; client ${prepared.address}, ports ${prepared.videoPort}/${prepared.audioPort})`,
      )

      this.#log.info(
        `${camera.name}: live view ${plan.mode} of channel ${plan.channel.id} (${plan.channel.width}x${plan.channel.height}) ` +
          `for ${request.video.width}x${request.video.height}`,
      )
      // Open the return ports before media flows. Two-way audio (a camera with a speaker) already owns the audio return port.
      const hasTalkback = camera.hasSpeaker && request.audio.codec === AudioStreamingCodecType.AAC_ELD
      const socketDeps = {
        label: camera.name,
        log: this.#log,
        ...(this.#deps.createReturnSocket && { createSocket: this.#deps.createReturnSocket }),
      }
      // Video leaves from the announced port (see MediaRelay); if the relay cannot be set up, fall back to ffmpeg sending directly.
      let videoVia: { address: string; port: number } | undefined
      const listenOn = hasTalkback ? [] : [prepared.audioReturnPort]
      try {
        live.relayPort = this.#deps.ports.allocate()
        const relay = new MediaRelay(
          {
            announcedPort: prepared.videoReturnPort,
            localPort: live.relayPort,
            destination: { address: prepared.address, port: prepared.videoPort },
          },
          socketDeps,
        )
        if (relay.start()) {
          live.relay = relay
          videoVia = { address: '127.0.0.1', port: live.relayPort }
        } else listenOn.push(prepared.videoReturnPort)
      } catch (err) {
        this.#log.warn(`${camera.name}: media relay unavailable, sending video directly: ${errorMessage(err)}`)
        listenOn.push(prepared.videoReturnPort)
      }
      live.returnPorts = new ReturnPortListener(listenOn, socketDeps)
      live.returnPorts.start()
      const args = sessionFfmpegArgs(input, plan, prepared, request, videoVia, this.#deps.options?.padToRequestedSize === true)
      live.process = runner.start(args, {
        onExit: (info) => {
          if (!this.#live.has(request.sessionID)) return // we stopped it
          this.#log.warn(
            `${camera.name}: ffmpeg ended unexpectedly (code ${info.code}, signal ${info.signal})${info.stderrTail ? `\n${info.stderrTail}` : ''}`,
          )
          this.#cleanup(request.sessionID)
          this.#deps.onUnexpectedStop?.(request.sessionID)
        },
      })
      if (hasTalkback) {
        live.talkback = this.#startTalkback(request, prepared)
      }
      callback()
    } catch (err) {
      this.#log.warn(`${camera.name}: live view failed to start: ${errorMessage(err)}`)
      this.#cleanup(request.sessionID)
      callback(asError(err))
    }
  }

  /** Two-way audio rides the same HomeKit session: the Home app sends its voice to the audio return port we announced. */
  #startTalkback(request: StartStreamRequest, prepared: PreparedSession): TalkbackRelay {
    const { camera, source, runner, ports, createUdpSocket } = this.#deps
    const relay = new TalkbackRelay(
      { camera, source, runner, ports, log: this.#log, ...(createUdpSocket && { createSocket: createUdpSocket }) },
      {
        returnPort: prepared.audioReturnPort,
        srtp: prepared.audioSrtp,
        payloadType: request.audio.pt,
        sampleRateKHz: request.audio.sample_rate,
        peerAddress: prepared.address,
      },
    )
    relay.start()
    return relay
  }

  #plan(camera: CameraInfo, requestedWidth: number, transcodeAvailable: boolean): StreamPlan {
    return selectStream({
      channels: camera.channels,
      videoCodec: camera.videoCodec,
      requestedWidth,
      transcodeAvailable,
      ...(this.#deps.options?.maxWidth !== undefined && { maxWidth: this.#deps.options.maxWidth }),
      // Reference default: always re-encode to exactly what HomeKit asked for. Copying the camera's own stream is opt-in
      // per camera with `forceTranscode: false`; it has not played reliably on iOS (see the wedge 2 hardware findings).
      forceTranscode: this.#deps.options?.forceTranscode ?? true,
    })
  }

  #stop(sessionId: string): void {
    const live = this.#live.get(sessionId)
    if (live) {
      live.cancelled = true
      live.process?.stop()
    }
    this.#cleanup(sessionId)
  }

  /** Forget a session: free its slot and ports. Idempotent. */
  #cleanup(sessionId: string): void {
    const live = this.#live.get(sessionId)
    if (live) {
      this.#live.delete(sessionId)
      live.returnPorts?.stop() // before the ports they hold go back to the pool
      live.relay?.stop()
      if (live.relayPort !== undefined) this.#deps.ports.release(live.relayPort)
      live.talkback?.stop() // before the return port it listens on goes back to the pool
      if (live.transcoding) this.#deps.transcodes.release()
    }
    this.#releasePrepared(sessionId)
  }

  #releasePrepared(sessionId: string): void {
    const prepared = this.#prepared.get(sessionId)
    if (!prepared) return
    this.#prepared.delete(sessionId)
    this.#deps.ports.release(prepared.videoReturnPort)
    this.#deps.ports.release(prepared.audioReturnPort)
  }
}

function sessionFfmpegArgs(
  input: string,
  plan: StreamPlan,
  prepared: PreparedSession,
  request: StartStreamRequest,
  videoVia?: { address: string; port: number },
  padToRequestedSize = false,
): string[] {
  return buildFfmpegArgs({
    input,
    plan,
    video: {
      target: {
        address: videoVia?.address ?? prepared.address,
        port: videoVia?.port ?? prepared.videoPort,
        // Like the reference pipeline, send the SSRC we announced in the setup answer (iOS picks its own and works either way).
        ssrc: prepared.videoSsrc,
        payloadType: request.video.pt,
        srtp: prepared.videoSrtp,
      },
      width: request.video.width,
      height: request.video.height,
      fps: request.video.fps,
      maxBitrateKbps: request.video.max_bit_rate,
      mtu: request.video.mtu,
      profile: request.video.profile,
      level: request.video.level,
      inputFps: plan.channel.fps,
      ...(padToRequestedSize && { padToRequested: true }),
    },
    ...(request.audio.codec === AudioStreamingCodecType.AAC_ELD && {
      audio: {
        target: {
          address: prepared.address,
          port: prepared.audioPort,
          ssrc: prepared.audioSsrc,
          payloadType: request.audio.pt,
          srtp: prepared.audioSrtp,
        },
        sampleRateKHz: request.audio.sample_rate,
        packetTimeMs: request.audio.packet_time,
        bitrateKbps: request.audio.max_bit_rate,
        channels: request.audio.channel,
      },
    }),
  })
}

function ssrc(): number {
  return randomBytes(4).readUInt32BE(0) >>> 1 // keep it positive; HAP wants a uint32
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}
