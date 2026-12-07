import { ProtectAuthError, ProtectAuthorizationError, ProtectClient } from 'unifi-protect'
import type { Camera, Chime, ConnectOptions, ConnectionState, ProtectNvrLiveviewConfig, Sensor } from 'unifi-protect'
import type { Config } from '../config.ts'
import { errorMessage } from '../errors.ts'
import { createGatedAgent } from './gated-dispatcher.ts'
import { LoginGate, LoginRefusedError } from './login-gate.ts'
import { createRealtimeMapper } from './realtime.ts'
import { SerialQueue } from './queue.ts'
import { ProtectUnavailableError, RECORDING_MODES, silentLog } from './types.ts'
import type {
  Bootstrap,
  CameraInfo,
  ChimeInfo,
  DoorbellMessage,
  LiveviewInfo,
  Log,
  ProtectSource,
  ProtectState,
  ProtectStatus,
  ProtectUpdate,
  RecordingMode,
  SensorInfo,
  TalkbackChannel,
} from './types.ts'

export type { Bootstrap, CameraInfo, ProtectSource, ProtectStatus, ProtectUpdate } from './types.ts'

/** UniFi OS serves camera RTSPS on 7441 (SRTP-secured when `enableSrtp` is set). */
const RTSPS_PORT = 7441

export interface UnifiProtectSourceOptions {
  protect: Config['protect']
  gate: LoginGate
  queue?: SerialQueue
  log?: Log
  /** Test seam: replaces `ProtectClient.connect`. */
  connect?: (opts: ConnectOptions) => Promise<ProtectClient>
}

/**
 * The only module that touches `unifi-protect` (B2). Logins are gated (see login-gate.ts) and REST traffic is
 * serialised: our own calls through `queue`, the library's internal calls (refresh, relogin) through the
 * single-connection dispatcher.
 */
export class UnifiProtectSource implements ProtectSource {
  readonly #opts: UnifiProtectSourceOptions
  readonly #queue: SerialQueue
  readonly #log: Log
  readonly #statusListeners = new Set<(status: ProtectStatus) => void>()
  readonly #updateListeners = new Set<(update: ProtectUpdate) => void>()
  readonly #abort = new AbortController()
  #client: ProtectClient | undefined
  #state: ProtectState = 'connecting'

  constructor(opts: UnifiProtectSourceOptions) {
    this.#opts = opts
    this.#queue = opts.queue ?? new SerialQueue()
    this.#log = opts.log ?? silentLog
  }

  status(): ProtectStatus {
    if (this.#state === 'cooldown') {
      const gate = this.#opts.gate.status()
      if (gate.allowed) return { state: 'connecting', cooldownSeconds: 0 }
      return { state: 'cooldown', cooldownSeconds: gate.retryAfterSeconds }
    }
    return { state: this.#state, cooldownSeconds: 0 }
  }

  onStatus(cb: (status: ProtectStatus) => void): () => void {
    this.#statusListeners.add(cb)
    return () => this.#statusListeners.delete(cb)
  }

  onUpdate(cb: (update: ProtectUpdate) => void): () => void {
    this.#updateListeners.add(cb)
    return () => this.#updateListeners.delete(cb)
  }

  async bootstrap(): Promise<Bootstrap> {
    const client = await this.#queue.run(() => this.#ensureClient())
    return {
      cameras: client.cameras.map(toCameraInfo),
      sensors: client.sensors.map(toSensorInfo),
      liveviews: client.liveviews.map(toLiveviewInfo),
      chimes: client.chimes.map(toChimeInfo),
      doorbellMessages: (client.nvr.config.doorbellSettings?.allMessages ?? []).map((m) => ({ type: m.type, text: m.text })),
    }
  }

  async rtspUrl(cameraId: string, channelId: number): Promise<string> {
    const camera = this.#camera(cameraId)
    const channel = camera.config.channels.find((c) => c.id === channelId)
    if (!channel) throw new Error(`camera ${camera.name} has no channel ${channelId}`)

    if (!channel.isRtspEnabled) {
      this.#log.info(`${camera.name}: enabling RTSP on channel ${channelId} (needs a Protect role that can edit cameras)`)
      const channels = camera.config.channels.map((c) => ({ ...c, ...(c.id === channelId && { isRtspEnabled: true }) }))
      await this.#queue.run(() => camera.update({ channels }))
    }
    const host = this.#opts.protect.host.replace(/:\d+$/, '')
    return `rtsps://${host}:${RTSPS_PORT}/${channel.rtspAlias}?enableSrtp`
  }

  async snapshot(cameraId: string, width: number, height: number): Promise<Buffer> {
    const camera = this.#camera(cameraId)
    return this.#queue.run(() => camera.snapshot({ width, height }))
  }

  async lux(cameraId: string): Promise<number> {
    const camera = this.#camera(cameraId)
    return this.#queue.run(() => camera.lux())
  }

  async setRecordingMode(cameraId: string, mode: RecordingMode): Promise<void> {
    const camera = this.#camera(cameraId)
    await this.#queue.run(() => camera.update({ recordingSettings: { mode } }))
  }

  async setStatusLight(cameraId: string, enabled: boolean): Promise<void> {
    const camera = this.#camera(cameraId)
    await this.#queue.run(() => camera.update({ ledSettings: { isEnabled: enabled } }))
  }

  async setLcdMessage(cameraId: string, message: DoorbellMessage | null): Promise<void> {
    const camera = this.#camera(cameraId)
    // Clearing sends an empty message object: the doorbell goes back to its default screen.
    const lcdMessage = message ? { type: message.type, text: message.text, resetAt: null } : {}
    await this.#queue.run(() => camera.update({ lcdMessage }))
  }

  async setChimeVolume(chimeId: string, volume: number): Promise<void> {
    const chime = this.#chime(chimeId)
    // Protect plays a doorbell's ring at the per-camera ring setting, so the volume is written to both places.
    const ringSettings = chime.config.ringSettings.map((r) => ({ ...r, volume }))
    await this.#queue.run(() => chime.update({ volume, ringSettings }))
  }

  async playChime(chimeId: string, sound: 'speaker' | 'buzzer'): Promise<void> {
    const chime = this.#chime(chimeId)
    await this.#queue.run(() => (sound === 'buzzer' ? chime.playBuzzer() : chime.playSpeaker()))
  }

  async openTalkback(cameraId: string): Promise<TalkbackChannel> {
    const camera = this.#camera(cameraId)
    const session = await this.#queue.run(() => camera.talkback({ audio: 'aac', signal: this.#abort.signal }))
    return {
      samplingRate: session.samplingRate,
      send: (source) => session.send(source),
      close: () => session.close(),
    }
  }

  async close(): Promise<void> {
    this.#abort.abort()
    const client = this.#client
    this.#client = undefined
    if (client) await client[Symbol.asyncDispose]()
  }

  #camera(cameraId: string): Camera {
    const camera = this.#client?.camera(cameraId)
    if (!camera) throw new ProtectUnavailableError(this.status(), `camera ${cameraId} is not available (${this.status().state})`)
    return camera
  }

  #chime(chimeId: string): Chime {
    const chime = this.#client?.chime(chimeId)
    if (!chime) throw new ProtectUnavailableError(this.status(), `chime ${chimeId} is not available (${this.status().state})`)
    return chime
  }

  async #ensureClient(): Promise<ProtectClient> {
    if (this.#client) return this.#client

    // Cheap pre-check so a refused gate never even builds a client; the dispatcher enforces it again on the wire.
    const gate = this.#opts.gate.status()
    if (!gate.allowed && gate.reason !== 'in_flight') {
      this.#setState('cooldown')
      throw new ProtectUnavailableError({ state: 'cooldown', cooldownSeconds: gate.retryAfterSeconds })
    }

    this.#setState('connecting')
    const { protect, gate: loginGate } = this.#opts
    const connect = this.#opts.connect ?? ((o: ConnectOptions) => ProtectClient.connect(o))
    try {
      const client = await connect({
        host: protect.host,
        username: protect.username,
        password: protect.password,
        verifyTls: protect.verifyTls,
        dispatcher: createGatedAgent(loginGate, { rejectUnauthorized: protect.verifyTls }),
        log: this.#log,
        signal: this.#abort.signal,
      })
      this.#client = client
      this.#setState('ok')
      this.#watch(client)
      return client
    } catch (err) {
      const status = this.#classify(err)
      this.#setState(status.state)
      this.#log.warn(`could not connect to UniFi Protect: ${errorMessage(err)}`)
      throw new ProtectUnavailableError(status)
    }
  }

  #classify(err: unknown): ProtectStatus {
    // Walk the cause chain: the dispatcher's refusal surfaces wrapped in the library's request error.
    for (let e: unknown = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
      if (e instanceof LoginRefusedError) return { state: 'cooldown', cooldownSeconds: e.retryAfterSeconds }
      if (e instanceof ProtectAuthError || e instanceof ProtectAuthorizationError) return { state: 'auth_failed', cooldownSeconds: 0 }
    }
    return { state: 'unreachable', cooldownSeconds: 0 }
  }

  #setState(state: ProtectState): void {
    if (this.#state === state) return
    this.#state = state
    const status = this.status()
    for (const cb of this.#statusListeners) cb(status)
  }

  /** Mirror connection health and camera config changes out of the client until close(). */
  #watch(client: ProtectClient): void {
    const signal = this.#abort.signal
    void (async () => {
      try {
        for await (const transition of client.connection.observe({ signal })) this.#setState(fromConnection(transition.to))
      } catch (err) {
        if (!signal.aborted) this.#log.warn(`connection watcher stopped: ${errorMessage(err)}`)
      }
    })()

    // One loop for every realtime event (motion, smart detect, device add/remove/patch). The library applies each event
    // to its store before yielding it, so the mapper reads post-event camera state straight from the client.
    const mapEvent = createRealtimeMapper({
      camera: (id) => {
        const camera = client.camera(id)
        return camera ? toCameraInfo(camera) : undefined
      },
      sensor: (id) => {
        const sensor = client.sensor(id)
        return sensor ? toSensorInfo(sensor) : undefined
      },
      liveviews: () => client.liveviews.map(toLiveviewInfo),
      chime: (id) => {
        const chime = client.chime(id)
        return chime ? toChimeInfo(chime) : undefined
      },
      log: this.#log,
    })
    void (async () => {
      try {
        for await (const event of client.events({ signal })) {
          let update: ProtectUpdate | null
          try {
            update = mapEvent(event)
          } catch (err) {
            this.#log.warn(`could not map a realtime event: ${errorMessage(err)}`)
            continue
          }
          if (update) this.#emit(update)
        }
      } catch (err) {
        if (!signal.aborted) this.#log.warn(`realtime event stream stopped: ${errorMessage(err)}`)
      }
    })()
  }

  #emit(update: ProtectUpdate): void {
    for (const cb of this.#updateListeners) {
      try {
        cb(update)
      } catch (err) {
        this.#log.error(`update listener failed: ${errorMessage(err)}`)
      }
    }
  }
}

function fromConnection(state: ConnectionState): ProtectState {
  switch (state) {
    case 'healthy':
      return 'ok'
    default:
      return 'unreachable' // degraded / reconnecting / lost / throttled: the library is probing; accessories show No Response meanwhile
  }
}

export function toCameraInfo(camera: Camera): CameraInfo {
  const c = camera.config
  return {
    id: camera.id,
    mac: c.mac,
    name: camera.name,
    model: c.marketName ?? c.type ?? 'Camera',
    firmware: c.firmwareVersion ?? 'unknown',
    isOnline: camera.isOnline,
    videoCodec: c.videoCodec,
    hasSpeaker: c.hasSpeaker,
    isDoorbell: c.featureFlags.isDoorbell === true,
    lcdMessage: c.lcdMessage?.type ? { type: c.lcdMessage.type, text: c.lcdMessage.text ?? '' } : null,
    smartDetectTypes: [...(c.featureFlags.smartDetectTypes ?? [])],
    hasTamperDetection: c.featureFlags.hasTamperDetection === true,
    hasLuxCheck: c.featureFlags.hasLuxCheck === true,
    recordingMode: toRecordingMode(c.recordingSettings?.mode),
    statusLightEnabled: c.ledSettings?.isEnabled === true,
    channels: c.channels.map((ch) => ({
      id: ch.id,
      width: ch.width,
      height: ch.height,
      fps: ch.fps,
      bitrate: ch.bitrate,
      isRtspEnabled: ch.isRtspEnabled,
      rtspAlias: ch.rtspAlias,
    })),
  }
}

export function toSensorInfo(sensor: Sensor): SensorInfo {
  const c = sensor.config
  return {
    id: sensor.id,
    mac: c.mac,
    name: sensor.name,
    model: c.marketName ?? c.type ?? 'UP Sense',
    firmware: c.firmwareVersion ?? 'unknown',
    isOnline: sensor.isOnline,
    mountType: c.mountType,
    isOpened: c.isOpened ?? null,
    isMotionEnabled: c.motionSettings?.isEnabled === true,
    isMotionDetected: c.isMotionDetected === true,
    temperature: c.stats?.temperature?.value ?? null,
    humidity: c.stats?.humidity?.value ?? null,
    light: c.stats?.light?.value ?? null,
    batteryPercent: c.batteryStatus?.percentage ?? null,
    batteryLow: c.batteryStatus?.isLow === true,
    tamperedAt: c.tamperingDetectedAt ?? null,
  }
}

/** Anything Protect reports that we do not model (older firmware's "motion", "schedule", ...) is treated as "never". */
function toRecordingMode(mode: string | undefined): RecordingMode {
  return RECORDING_MODES.find((m) => m === mode) ?? 'never'
}

export function toLiveviewInfo(liveview: ProtectNvrLiveviewConfig): LiveviewInfo {
  const cameraIds = [...new Set(liveview.slots.flatMap((slot) => slot.cameras))]
  return { id: liveview.id, name: liveview.name, cameraIds }
}

export function toChimeInfo(chime: Chime): ChimeInfo {
  const c = chime.config
  return {
    id: chime.id,
    mac: c.mac,
    name: chime.name,
    model: c.marketName ?? c.type ?? 'Chime',
    firmware: c.firmwareVersion ?? 'unknown',
    isOnline: chime.isOnline,
    volume: c.volume,
  }
}
