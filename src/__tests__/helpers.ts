// Shared test helpers (not a test file). Everything here sits at a module boundary: mock ProtectSource, mock
// FfmpegRunner, a fake clock, config builders, and HAP request builders. Nothing reaches into implementation internals.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
  H264Level,
  H264Profile,
  HAPStatus,
  HapStatusError,
  SRTPCryptoSuites,
  StreamRequestTypes,
  VideoCodecPacketizationMode,
  VideoCodecType,
} from '@homebridge/hap-nodejs'
import type {
  PrepareStreamRequest,
  StartStreamRequest,
  StopStreamRequest,
} from '@homebridge/hap-nodejs'
import { loadConfig } from '../config.ts'
import type { Config } from '../config.ts'
import type { ExitInfo, FfmpegProcess, FfmpegRunner } from '../media/ffmpeg-runner.ts'
import { ProtectUnavailableError } from '../protect/types.ts'
import type {
  Bootstrap,
  CameraInfo,
  ChannelInfo,
  ProtectSource,
  ProtectStatus,
  ProtectUpdate,
} from '../protect/types.ts'

// ---------------------------------------------------------------------------------------------------------------------
// Temp dirs

const tempDirs: string[] = []

export function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'homekit-protect-test-'))
  tempDirs.push(dir)
  return dir
}

/** Call from `after(cleanupTempDirs)` in every test file that creates temp dirs. */
export function cleanupTempDirs(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------------------------------------------------
// Async helpers

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Poll until `predicate` is truthy; throws a descriptive error on timeout. */
export async function waitFor(
  predicate: () => unknown,
  opts: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 3000
  const intervalMs = opts.intervalMs ?? 10
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(intervalMs)
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${opts.what ?? 'condition'}`)
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(err: unknown): void
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// ---------------------------------------------------------------------------------------------------------------------
// Fake clock

export interface FakeClock {
  now: () => number
  advance(ms: number): void
  set(ms: number): void
}

export const SECOND = 1000
export const MINUTE = 60 * SECOND

export function fakeClock(start: number = Date.UTC(2026, 0, 1, 12, 0, 0)): FakeClock {
  let t = start
  return {
    now: () => t,
    advance(ms: number) {
      t += ms
    },
    set(ms: number) {
      t = ms
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Camera fixtures

function channels(specs: Array<[number, number, number]>, aliasPrefix: string): ChannelInfo[] {
  return specs.map(([width, height, bitrate], id) => ({
    id,
    width,
    height,
    fps: 30,
    bitrate,
    isRtspEnabled: true,
    rtspAlias: `${aliasPrefix}${id}`,
  }))
}

export function makeCamera(overrides: Partial<CameraInfo> & Pick<CameraInfo, 'id' | 'mac' | 'name'>): CameraInfo {
  return {
    model: 'G3 Instant',
    firmware: '4.72.1',
    isOnline: true,
    videoCodec: 'h264',
    hasSpeaker: false,
    channels: channels(
      [
        [1920, 1080, 4_000_000],
        [1280, 720, 1_500_000],
        [640, 360, 500_000],
      ],
      'alias',
    ),
    ...overrides,
  }
}

export const loftG3Instant: CameraInfo = makeCamera({
  id: 'cam-loft',
  mac: 'AA:BB:CC:00:00:01',
  name: 'Loft',
  model: 'G3 Instant',
  firmware: '4.72.1',
  channels: channels(
    [
      [1920, 1080, 4_000_000],
      [1280, 720, 1_500_000],
      [640, 360, 500_000],
    ],
    'loftalias',
  ),
})

export const g5Pro: CameraInfo = makeCamera({
  id: 'cam-driveway',
  mac: 'AA:BB:CC:00:00:02',
  name: 'Driveway',
  model: 'G5 Pro',
  firmware: '4.73.2',
  hasSpeaker: true,
  channels: channels(
    [
      [3840, 2160, 8_000_000],
      [1920, 1080, 3_000_000],
      [640, 360, 600_000],
    ],
    'drivealias',
  ),
})

/** A G5 Pro whose Protect-reported codec is HEVC, forcing a transcode for HomeKit. */
export const hevcCamera: CameraInfo = {
  ...g5Pro,
  id: 'cam-backyard',
  mac: 'AA:BB:CC:00:00:03',
  name: 'Backyard',
  videoCodec: 'h265',
}

export const garageG3Flex: CameraInfo = makeCamera({
  id: 'cam-garage',
  mac: 'AA:BB:CC:00:00:04',
  name: 'Garage',
  model: 'G3 Flex',
  firmware: '4.70.9',
  channels: channels(
    [
      [1920, 1080, 4_000_000],
      [1280, 720, 1_500_000],
      [640, 360, 500_000],
    ],
    'garagealias',
  ),
})

export const allFixtureCameras: CameraInfo[] = [loftG3Instant, g5Pro, hevcCamera, garageG3Flex]

export function channelByWidth(camera: CameraInfo, width: number): ChannelInfo {
  const found = camera.channels.find((c) => c.width === width)
  if (!found) throw new Error(`fixture ${camera.name} has no ${width}-wide channel`)
  return found
}

// ---------------------------------------------------------------------------------------------------------------------
// Mock ProtectSource

export function rtspUrlFor(cameraId: string, channelId: number): string {
  return `rtsps://unifi.test:7441/${cameraId}-ch${channelId}?enableSrtp`
}

export function unreachableError(): ProtectUnavailableError {
  return new ProtectUnavailableError({ state: 'unreachable', cooldownSeconds: 0 })
}

export function cooldownError(seconds: number): ProtectUnavailableError {
  return new ProtectUnavailableError({ state: 'cooldown', cooldownSeconds: seconds })
}

export function authFailedError(): ProtectUnavailableError {
  return new ProtectUnavailableError({ state: 'auth_failed', cooldownSeconds: 0 })
}

export interface MockSource extends ProtectSource {
  bootstrapCalls: number
  closeCalls: number
  snapshotCalls: Array<{ cameraId: string; width: number; height: number }>
  rtspCalls: Array<{ cameraId: string; channelId: number }>
  /** What the NEXT (and later) bootstrap() calls produce. An Error makes bootstrap reject. */
  setBootstrap(result: Bootstrap | Error): void
  setRtspError(err: Error | undefined): void
  setSnapshotError(err: Error | undefined): void
  emitUpdate(update: ProtectUpdate): void
  emitStatus(status: ProtectStatus): void
}

/**
 * Mirrors the real source's observable behaviour: a successful bootstrap flips status to "ok"; a
 * ProtectUnavailableError rejection flips status to the error's status. Status changes are broadcast to subscribers.
 */
export function mockSource(
  opts: { bootstrap?: Bootstrap | Error; status?: ProtectStatus } = {},
): MockSource {
  let bootstrapResult: Bootstrap | Error = opts.bootstrap ?? { cameras: [] }
  let current: ProtectStatus = opts.status ?? { state: 'connecting', cooldownSeconds: 0 }
  let rtspError: Error | undefined
  let snapshotError: Error | undefined
  let snapshotCounter = 0
  const statusSubs = new Set<(s: ProtectStatus) => void>()
  const updateSubs = new Set<(u: ProtectUpdate) => void>()

  function setStatus(next: ProtectStatus): void {
    const changed = next.state !== current.state || next.cooldownSeconds !== current.cooldownSeconds
    current = next
    if (changed) for (const cb of [...statusSubs]) cb(next)
  }

  const source: MockSource = {
    bootstrapCalls: 0,
    closeCalls: 0,
    snapshotCalls: [],
    rtspCalls: [],
    setBootstrap(result) {
      bootstrapResult = result
    },
    setRtspError(err) {
      rtspError = err
    },
    setSnapshotError(err) {
      snapshotError = err
    },
    emitUpdate(update) {
      for (const cb of [...updateSubs]) cb(update)
    },
    emitStatus(status) {
      setStatus(status)
    },
    status: () => current,
    onStatus(cb) {
      statusSubs.add(cb)
      return () => {
        statusSubs.delete(cb)
      }
    },
    async bootstrap() {
      source.bootstrapCalls++
      await Promise.resolve()
      if (bootstrapResult instanceof Error) {
        if (bootstrapResult instanceof ProtectUnavailableError) setStatus(bootstrapResult.status)
        throw bootstrapResult
      }
      setStatus({ state: 'ok', cooldownSeconds: 0 })
      return bootstrapResult
    },
    onUpdate(cb) {
      updateSubs.add(cb)
      return () => {
        updateSubs.delete(cb)
      }
    },
    async rtspUrl(cameraId, channelId) {
      source.rtspCalls.push({ cameraId, channelId })
      await Promise.resolve()
      if (rtspError) throw rtspError
      return rtspUrlFor(cameraId, channelId)
    },
    async snapshot(cameraId, width, height) {
      source.snapshotCalls.push({ cameraId, width, height })
      await Promise.resolve()
      if (snapshotError) throw snapshotError
      snapshotCounter++
      // JPEG SOI marker + a per-call payload so tests can tell responses apart.
      return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`snapshot-${snapshotCounter}`)])
    },
    async close() {
      source.closeCalls++
    },
  }
  return source
}

// ---------------------------------------------------------------------------------------------------------------------
// Mock FfmpegRunner

export interface MockProcess extends FfmpegProcess {
  readonly args: string[]
  stopCalls: number
  exited: boolean
  /** Simulate the ffmpeg child exiting on its own (or finishing after stop). */
  exit(info?: Partial<ExitInfo>): void
}

export interface MockRunner extends FfmpegRunner {
  readonly started: MockProcess[]
  readonly running: MockProcess[]
}

export function mockRunner(): MockRunner {
  const started: MockProcess[] = []
  const runner: MockRunner = {
    started,
    get running() {
      return started.filter((p) => !p.exited && p.stopCalls === 0)
    },
    start(args, hooks) {
      const proc: MockProcess = {
        args: [...args],
        pid: 40000 + started.length,
        stopCalls: 0,
        exited: false,
        stop() {
          proc.stopCalls++
        },
        exit(info = {}) {
          if (proc.exited) return
          proc.exited = true
          hooks.onExit({ code: 1, signal: null, stderrTail: '', ...info })
        },
      }
      started.push(proc)
      return proc
    },
  }
  return runner
}

// ---------------------------------------------------------------------------------------------------------------------
// Config

export function validEnv(dataDir: string = '/tmp/homekit-protect-test'): Record<string, string> {
  return {
    PROTECT_HOST: '192.168.1.1',
    HOMEKIT_PROTECT_USERNAME: 'homekit-svc',
    HOMEKIT_PROTECT_PASSWORD: 'hunter2-not-a-real-password',
    HOMEKIT_PIN: '031-45-154',
    HOMEKIT_USERNAME: '0E:4A:B5:00:00:01',
    HOMEKIT_PORT: '0',
    HEALTH_PORT: '0',
    DATA_DIR: dataDir,
  }
}

export function makeConfig(
  overrides: { env?: Record<string, string | undefined>; file?: unknown; dataDir?: string } = {},
): Config {
  const dataDir = overrides.dataDir ?? makeTempDir()
  return loadConfig({ ...validEnv(dataDir), ...overrides.env }, overrides.file)
}

// ---------------------------------------------------------------------------------------------------------------------
// ffmpeg arg inspection (order-insensitive assertions)

/** All values that directly follow `flag` anywhere in the arg list. */
export function valuesAfter(args: string[], flag: string): string[] {
  const out: string[] = []
  args.forEach((a, i) => {
    if (a === flag && i + 1 < args.length) out.push(args[i + 1]!)
  })
  return out
}

export function hasFlagValue(args: string[], flag: string, value: string): boolean {
  return valuesAfter(args, flag).includes(value)
}

// ---------------------------------------------------------------------------------------------------------------------
// HAP request builders

export const HOMEKIT_VIDEO_PORT = 51000
export const HOMEKIT_AUDIO_PORT = 51002
export const HOMEKIT_TARGET_ADDRESS = '192.168.1.50'

export function prepareRequest(sessionID: string): PrepareStreamRequest {
  return {
    sessionID,
    sourceAddress: '192.168.1.10',
    targetAddress: HOMEKIT_TARGET_ADDRESS,
    addressVersion: 'ipv4',
    video: {
      port: HOMEKIT_VIDEO_PORT,
      srtpCryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
      srtp_key: Buffer.alloc(16, 0x11),
      srtp_salt: Buffer.alloc(14, 0x22),
    },
    audio: {
      port: HOMEKIT_AUDIO_PORT,
      srtpCryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
      srtp_key: Buffer.alloc(16, 0x33),
      srtp_salt: Buffer.alloc(14, 0x44),
    },
  }
}

export function startRequest(
  sessionID: string,
  video: Partial<StartStreamRequest['video']> = {},
): StartStreamRequest {
  return {
    sessionID,
    type: StreamRequestTypes.START,
    video: {
      codec: VideoCodecType.H264,
      profile: H264Profile.HIGH,
      level: H264Level.LEVEL4_0,
      packetizationMode: VideoCodecPacketizationMode.NON_INTERLEAVED,
      width: 1280,
      height: 720,
      fps: 30,
      pt: 99,
      ssrc: 1111,
      max_bit_rate: 299,
      rtcp_interval: 5,
      mtu: 1316,
      ...video,
    },
    audio: {
      codec: AudioStreamingCodecType.AAC_ELD,
      channel: 1,
      bit_rate: 24,
      sample_rate: AudioStreamingSamplerate.KHZ_16,
      packet_time: 30,
      pt: 110,
      ssrc: 2222,
      max_bit_rate: 24,
      rtcp_interval: 5,
      comfort_pt: 13,
      comfortNoiseEnabled: false,
    },
  }
}

export function stopRequest(sessionID: string): StopStreamRequest {
  return { sessionID, type: StreamRequestTypes.STOP }
}

// ---------------------------------------------------------------------------------------------------------------------
// HAP status extraction. hap-nodejs' Characteristic.handleGetRequest() rejects with either a bare HAPStatus number or
// a HapStatusError depending on the path taken; both mean the same thing to a HomeKit controller.

export function hapStatusOf(err: unknown): number | undefined {
  if (typeof err === 'number') return err
  if (err instanceof HapStatusError) return err.hapStatus
  return undefined
}

export function isServiceCommunicationFailure(err: unknown): boolean {
  return hapStatusOf(err) === HAPStatus.SERVICE_COMMUNICATION_FAILURE
}
