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
  /** Smart-detect object types the model supports (bootstrap `featureFlags.smartDetectTypes`): person, vehicle, animal, package, ... */
  smartDetectTypes: string[]
  /** Bootstrap `featureFlags.hasTamperDetection`. */
  hasTamperDetection: boolean
  /** Bootstrap `featureFlags.hasLuxCheck`: the camera can report ambient light. */
  hasLuxCheck: boolean
  channels: ChannelInfo[]
}

export interface Bootstrap {
  cameras: CameraInfo[]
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
  /** Release sockets and timers. */
  close(): Promise<void>
}
