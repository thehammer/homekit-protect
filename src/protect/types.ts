// Shared domain types and the ProtectSource boundary. Everything outside src/protect/source.ts talks to
// UniFi Protect through these types only, which is also what tests mock.

export interface Log {
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

export const silentLog: Log = { debug() {}, info() {}, warn() {}, error() {} }

export interface ChannelInfo {
  id: number
  width: number
  height: number
  fps: number
  bitrate: number
  isRtspEnabled: boolean
  rtspAlias: string
}

/** Protect's `recordingSettings.mode`. */
export type RecordingMode = 'always' | 'detections' | 'never'

export const RECORDING_MODES: readonly RecordingMode[] = ['always', 'detections', 'never']

/** A saved Protect liveview: a named layout of cameras. Slots are flattened to the camera ids they show. */
export interface LiveviewInfo {
  id: string
  name: string
  cameraIds: string[]
}

/** A doorbell LCD message as Protect lists them (`nvr.doorbellSettings.allMessages`): e.g. DO_NOT_DISTURB, LEAVE_PACKAGE_AT_DOOR, CUSTOM_MESSAGE. */
export interface DoorbellMessage {
  type: string
  text: string
}

export interface ChimeInfo {
  id: string
  /** Device MAC (stable). The HomeKit accessory UUID derives from this. */
  mac: string
  name: string
  model: string
  firmware: string
  isOnline: boolean
  /** Ring volume, 0-100. */
  volume: number
}

export interface CameraInfo {
  /** Protect device id. Not stable across re-adoption: never derive HomeKit identity from it. */
  id: string
  /** Device MAC (stable). HomeKit accessory UUIDs derive from this. */
  mac: string
  name: string
  /** Marketing model, e.g. "G3 Instant". */
  model: string
  firmware: string
  isOnline: boolean
  /** Camera-wide video codec as reported by Protect: "h264" or "h265". */
  videoCodec: string
  hasSpeaker: boolean
  /** Bootstrap `featureFlags.isDoorbell`: the camera is a doorbell (G4 Doorbell): ring events, LCD messages. */
  isDoorbell: boolean
  /** The message currently on a doorbell's LCD, or null (the default screen). */
  lcdMessage: DoorbellMessage | null
  /** Smart-detect object types the model supports (bootstrap `featureFlags.smartDetectTypes`): person, vehicle, animal, package, ... */
  smartDetectTypes: string[]
  /** Bootstrap `featureFlags.hasTamperDetection`. */
  hasTamperDetection: boolean
  /** Bootstrap `featureFlags.hasLuxCheck`: the camera can report ambient light. */
  hasLuxCheck: boolean
  channels: ChannelInfo[]
  /** `recordingSettings.mode`; "never" also covers any mode string this bridge does not know. */
  recordingMode: RecordingMode
  /** `ledSettings.isEnabled`: the camera's status light. */
  statusLightEnabled: boolean
}

/** A UP Sense: contact / climate / light / battery sensor. Values are `null` when Protect has no reading. */
export interface SensorInfo {
  id: string
  /** Device MAC (stable). HomeKit accessory UUIDs derive from this. */
  mac: string
  name: string
  model: string
  firmware: string
  isOnline: boolean
  /** Protect mount type: "door", "window", "garage", "leak" or "none". */
  mountType: string
  /** `null` until the sensor has reported a contact state. */
  isOpened: boolean | null
  /** Motion is enabled on the device (`motionSettings.isEnabled`). */
  isMotionEnabled: boolean
  isMotionDetected: boolean
  /** Degrees Celsius. */
  temperature: number | null
  /** Percent relative humidity. */
  humidity: number | null
  /** Lux. */
  light: number | null
  /** 0-100. */
  batteryPercent: number | null
  /** Protect's own low-battery flag (`batteryStatus.isLow`). */
  batteryLow: boolean
  /** Epoch ms of the last tamper detection Protect knows about. */
  tamperedAt: number | null
}

export interface Bootstrap {
  cameras: CameraInfo[]
  /** Absent means "no sensors" (kept optional so camera-only bootstraps stay valid). */
  sensors?: SensorInfo[]
  /** Absent means "none known" (older callers and tests). */
  liveviews?: LiveviewInfo[]
  /** Absent means "no chimes". */
  chimes?: ChimeInfo[]
  /** Messages a doorbell can show (controller-wide). Absent means "none known". */
  doorbellMessages?: DoorbellMessage[]
}

/** Domain events from Protect's realtime stream (mapped in protect/realtime.ts). `at` is epoch milliseconds. */
export type ProtectUpdate =
  /** A known camera's config changed: rename, online/offline, firmware, channels. */
  | { kind: 'camera'; camera: CameraInfo }
  | { kind: 'cameraAdded'; camera: CameraInfo }
  | { kind: 'cameraRemoved'; cameraId: string }
  /** `detected: false` is Protect saying the motion ended. */
  | { kind: 'motion'; cameraId: string; detected: boolean; at: number }
  | { kind: 'smartDetect'; cameraId: string; objectTypes: string[]; at: number }
  | { kind: 'tamper'; cameraId: string; at: number }
  /** A sensor was added or any exposed value changed; carries its full current state. */
  | { kind: 'sensor'; sensor: SensorInfo }
  | { kind: 'sensorRemoved'; sensorId: string }
  /** The complete liveview list after any liveview was added, edited or removed. */
  | { kind: 'liveviews'; liveviews: LiveviewInfo[] }
  /** A doorbell button press (`doorbellRing`). */
  | { kind: 'ring'; cameraId: string; at: number }
  | { kind: 'chime'; chime: ChimeInfo }
  | { kind: 'chimeAdded'; chime: ChimeInfo }
  | { kind: 'chimeRemoved'; chimeId: string }

export type ProtectState = 'connecting' | 'ok' | 'cooldown' | 'auth_failed' | 'unreachable'

export interface ProtectStatus {
  state: ProtectState
  /** Seconds until the login gate allows another attempt; 0 unless state is "cooldown". */
  cooldownSeconds: number
}

/** Thrown by ProtectSource methods when Protect cannot be used right now. `status` says why. */
export class ProtectUnavailableError extends Error {
  readonly status: ProtectStatus
  constructor(status: ProtectStatus, message?: string) {
    super(message ?? `UniFi Protect unavailable: ${status.state}`)
    this.name = 'ProtectUnavailableError'
    this.status = status
  }
}

/**
 * A live two-way-audio channel to a camera's speaker. `send` drains an ADTS AAC stream (cut anywhere) at `samplingRate`
 * until the source ends; it rejects if the channel breaks. `close` is idempotent.
 */
export interface TalkbackChannel {
  /** Sampling rate in hertz the camera plays talkback at. */
  readonly samplingRate: number
  send(source: AsyncIterable<Uint8Array>): Promise<void>
  close(): Promise<void>
}

/**
 * The single boundary to UniFi Protect (B2). The real implementation wraps `unifi-protect`; tests inject a mock.
 * Every REST call behind it is serialised through one concurrency-1 queue, and every login goes through the LoginGate.
 */
export interface ProtectSource {
  /** Current connection status. Never throws. */
  status(): ProtectStatus
  /** Subscribe to status changes. Returns an unsubscribe function. */
  onStatus(cb: (status: ProtectStatus) => void): () => void
  /** Connect if needed and return the device list. Throws ProtectUnavailableError (never exits the process). */
  bootstrap(): Promise<Bootstrap>
  /** Realtime device updates. Returns an unsubscribe function. */
  onUpdate(cb: (update: ProtectUpdate) => void): () => void
  /** RTSPS URL (with SRTP) for a channel; enables RTSP on that channel first if Protect has it off. */
  rtspUrl(cameraId: string, channelId: number): Promise<string>
  /** JPEG snapshot. Callers should go through SnapshotCache. */
  snapshot(cameraId: string, width: number, height: number): Promise<Buffer>
  /** Ambient light in lux. Only for cameras with `hasLuxCheck`. One queued REST call: callers cache it. */
  lux(cameraId: string): Promise<number>
  /**
   * PATCH one camera's recording mode. One queued REST call; resolves when Protect accepted it. The new value reaches
   * us as a realtime `camera` update: callers must not assume it took effect before that.
   */
  setRecordingMode(cameraId: string, mode: RecordingMode): Promise<void>
  /** PATCH one camera's status light. Same contract as setRecordingMode. */
  setStatusLight(cameraId: string, enabled: boolean): Promise<void>
  /**
   * Show a message on a doorbell's LCD (`message`), or clear it (`null`). One queued REST call.
   * Throws ProtectUnavailableError when Protect cannot be used.
   */
  setLcdMessage(cameraId: string, message: DoorbellMessage | null): Promise<void>
  /** Set a chime's ring volume (integer 0-100). One queued REST call. */
  setChimeVolume(chimeId: string, volume: number): Promise<void>
  /** Play a chime's ringtone (`speaker`) or buzzer. One queued REST call. */
  playChime(chimeId: string, sound: 'speaker' | 'buzzer'): Promise<void>
  /** Open two-way audio to a camera (needs `hasSpeaker`). Throws ProtectUnavailableError when Protect is down. */
  openTalkback(cameraId: string): Promise<TalkbackChannel>
  /** Release sockets and timers. */
  close(): Promise<void>
}
