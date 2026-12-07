// Shared test helpers (not a test file). Everything here sits at a module boundary: mock ProtectSource, mock
// FfmpegRunner, a fake clock, config builders, and HAP request builders. Nothing reaches into implementation internals.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Characteristic,
  Service,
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
  Accessory,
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
  ChimeInfo,
  DoorbellMessage,
  Log,
  RecordingMode,
  ProtectSource,
  ProtectStatus,
  ProtectUpdate,
  SensorInfo,
  TalkbackChannel,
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
    isDoorbell: false,
    lcdMessage: null,
    smartDetectTypes: ['person', 'vehicle'],
    hasTamperDetection: false,
    hasLuxCheck: false,
    recordingMode: 'detections',
    statusLightEnabled: true,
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
  hasSpeaker: true,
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
  // licensePlate is a smart-detect type Protect supports but HomeKit has no sensor for.
  smartDetectTypes: ['person', 'vehicle', 'animal', 'licensePlate'],
  hasTamperDetection: true,
  hasLuxCheck: true,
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

/** A G4 Doorbell: 4:3 sensor, so its best channel (1600x1200) is not in HomeKit's standard resolution list. */
export const frontDoorG4Doorbell: CameraInfo = makeCamera({
  id: 'cam-frontdoor',
  mac: 'AA:BB:CC:00:00:05',
  name: 'Front Door',
  model: 'G4 Doorbell',
  firmware: '4.69.5',
  hasSpeaker: true,
  isDoorbell: true,
  smartDetectTypes: ['person', 'vehicle', 'animal', 'package'],
  channels: channels(
    [
      [1600, 1200, 3_000_000],
      [1280, 960, 1_500_000],
      [640, 480, 500_000],
    ],
    'doorbellalias',
  ),
})

/** A G3 Instant like Hiro's Room: has a speaker (two-way audio) but is not a doorbell. */
export const hirosRoomG3Instant: CameraInfo = makeCamera({
  id: 'cam-hiro',
  mac: 'AA:BB:CC:00:00:06',
  name: "Hiro's Room",
  hasSpeaker: true,
})

/** A camera with no speaker (the Garage G3 Flex): HomeKit must not be offered two-way audio for it. */
export const noSpeakerCamera: CameraInfo = garageG3Flex

export const allFixtureCameras: CameraInfo[] = [loftG3Instant, g5Pro, hevcCamera, garageG3Flex]

// ---------------------------------------------------------------------------------------------------------------------
// Chime + doorbell message fixtures

export function makeChime(overrides: Partial<ChimeInfo> = {}): ChimeInfo {
  return {
    id: 'chime-1',
    mac: 'AA:BB:CC:00:01:01',
    name: 'Doorbell Chime',
    model: 'UniFi Protect Chime',
    firmware: '1.4.2',
    isOnline: true,
    volume: 50,
    ...overrides,
  }
}

export const chimeFixture: ChimeInfo = makeChime()

export const doorbellMessageFixtures: DoorbellMessage[] = [
  { type: 'LEAVE_PACKAGE_AT_DOOR', text: 'LEAVE PACKAGE AT DOOR' },
  { type: 'DO_NOT_DISTURB', text: 'DO NOT DISTURB' },
  { type: 'CUSTOM_MESSAGE', text: 'Back in 5 minutes' },
]

export function makeBootstrap(
  cameras: CameraInfo[] = [],
  extra: { chimes?: ChimeInfo[]; doorbellMessages?: DoorbellMessage[] } = {},
): Bootstrap {
  return { cameras, chimes: extra.chimes ?? [], doorbellMessages: extra.doorbellMessages ?? [] }
}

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
  luxCalls: string[]
  /** Every setRecordingMode() call, in order, including ones that were made to fail. */
  modeCalls: Array<{ cameraId: string; mode: RecordingMode }>
  /** Every setStatusLight() call, in order. */
  lightCalls: Array<{ cameraId: string; enabled: boolean }>
  /** Make recording-mode / status-light writes reject: a fixed error, or a function deciding per camera (undefined = succeed). */
  setWriteError(err: Error | ((cameraId: string) => Error | undefined) | undefined): void
  /** Every setLcdMessage / setChimeVolume / playChime / openTalkback call, in order (recorded even when they then fail). */
  lcdCalls: Array<{ cameraId: string; message: DoorbellMessage | null }>
  chimeVolumeCalls: Array<{ chimeId: string; volume: number }>
  chimePlayCalls: Array<{ chimeId: string; sound: 'speaker' | 'buzzer' }>
  talkbackCalls: string[]
  /** Every channel openTalkback() handed out, in order. */
  talkbackChannels: MockTalkbackChannel[]
  setLcdError(err: Error | undefined): void
  /** Makes setChimeVolume() and playChime() reject. */
  setChimeError(err: Error | undefined): void
  setTalkbackError(err: Error | undefined): void
  /** The next openTalkback() call waits on the returned deferred: resolve to let it open, reject to make it fail. */
  holdTalkback(): Deferred<void>
  /** The sampling rate of channels opened from now on (default 16000). */
  setTalkbackSamplingRate(hz: number): void
  /** What the NEXT (and later) bootstrap() calls produce. An Error makes bootstrap reject. */
  setBootstrap(result: Bootstrap | Error): void
  setRtspError(err: Error | undefined): void
  setSnapshotError(err: Error | undefined): void
  /** Make snapshot() return this exact image (undefined restores the default tiny non-JPEG-parsable payload). */
  setSnapshotImage(image: Buffer | undefined): void
  /** What lux() resolves to (default 120), or the error it rejects with. */
  setLux(result: number | Error): void
  emitUpdate(update: ProtectUpdate): void
  emitStatus(status: ProtectStatus): void
}

export interface MockTalkbackChannel extends TalkbackChannel {
  /** Every chunk drained from the source passed to send(). */
  received: Uint8Array[]
  sendCalls: number
  closeCalls: number
  /** Makes the (current or next) send() reject: the Protect-side channel broke. */
  failSend(err?: Error): void
  /** Makes the (current or next) send() resolve before its source ends: the camera side hung up. */
  endSend(): void
}

export function mockTalkbackChannel(samplingRate = 16000): MockTalkbackChannel {
  const control = deferred<void>()
  control.promise.catch(() => {}) // the race in send() observes it; this just keeps a failSend() before send() quiet
  const channel: MockTalkbackChannel = {
    samplingRate,
    received: [],
    sendCalls: 0,
    closeCalls: 0,
    failSend(err = new Error('talkback channel broke')) {
      control.reject(err)
    },
    endSend() {
      control.resolve()
    },
    send(source) {
      channel.sendCalls++
      const drain = (async () => {
        for await (const chunk of source) channel.received.push(chunk)
      })()
      drain.catch(() => {})
      return Promise.race([drain, control.promise])
    },
    async close() {
      channel.closeCalls++
    },
  }
  return channel
}

/**
 * Mirrors the real source's observable behaviour: a successful bootstrap flips status to "ok"; a
 * ProtectUnavailableError rejection flips status to the error's status. Status changes are broadcast to subscribers.
 */
export function mockSource(
  opts: { bootstrap?: Bootstrap | Error; status?: ProtectStatus } = {},
): MockSource {
  let bootstrapResult: Bootstrap | Error = opts.bootstrap ?? makeBootstrap()
  let current: ProtectStatus = opts.status ?? { state: 'connecting', cooldownSeconds: 0 }
  let rtspError: Error | undefined
  let snapshotError: Error | undefined
  let snapshotImage: Buffer | undefined
  let luxResult: number | Error = 120
  let writeError: Error | ((cameraId: string) => Error | undefined) | undefined
  let snapshotCounter = 0
  let lcdError: Error | undefined
  let chimeError: Error | undefined
  let talkbackError: Error | undefined
  let talkbackGate: Deferred<void> | undefined
  let talkbackRate = 16000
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
    luxCalls: [],
    modeCalls: [],
    lightCalls: [],
    setWriteError(err) {
      writeError = err
    },
    lcdCalls: [],
    chimeVolumeCalls: [],
    chimePlayCalls: [],
    talkbackCalls: [],
    talkbackChannels: [],
    setLcdError(err) {
      lcdError = err
    },
    setChimeError(err) {
      chimeError = err
    },
    setTalkbackError(err) {
      talkbackError = err
    },
    holdTalkback() {
      talkbackGate = deferred<void>()
      return talkbackGate
    },
    setTalkbackSamplingRate(hz) {
      talkbackRate = hz
    },
    setBootstrap(result) {
      bootstrapResult = result
    },
    setRtspError(err) {
      rtspError = err
    },
    setSnapshotError(err) {
      snapshotError = err
    },
    setSnapshotImage(image) {
      snapshotImage = image
    },
    setLux(result) {
      luxResult = result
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
      if (snapshotImage) return snapshotImage
      snapshotCounter++
      // JPEG SOI marker + a per-call payload so tests can tell responses apart.
      return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`snapshot-${snapshotCounter}`)])
    },
    async lux(cameraId) {
      source.luxCalls.push(cameraId)
      await Promise.resolve()
      if (luxResult instanceof Error) throw luxResult
      return luxResult
    },
    async setRecordingMode(cameraId, mode) {
      source.modeCalls.push({ cameraId, mode })
      await Promise.resolve()
      const err = typeof writeError === 'function' ? writeError(cameraId) : writeError
      if (err) throw err
    },
    async setStatusLight(cameraId, enabled) {
      source.lightCalls.push({ cameraId, enabled })
      await Promise.resolve()
      const err = typeof writeError === 'function' ? writeError(cameraId) : writeError
      if (err) throw err
    },
    async setLcdMessage(cameraId, message) {
      source.lcdCalls.push({ cameraId, message })
      await Promise.resolve()
      if (lcdError) throw lcdError
    },
    async setChimeVolume(chimeId, volume) {
      source.chimeVolumeCalls.push({ chimeId, volume })
      await Promise.resolve()
      if (chimeError) throw chimeError
    },
    async playChime(chimeId, sound) {
      source.chimePlayCalls.push({ chimeId, sound })
      await Promise.resolve()
      if (chimeError) throw chimeError
    },
    async openTalkback(cameraId) {
      source.talkbackCalls.push(cameraId)
      const gate = talkbackGate
      talkbackGate = undefined
      await (gate ? gate.promise : Promise.resolve())
      if (talkbackError) throw talkbackError
      const channel = mockTalkbackChannel(talkbackRate)
      source.talkbackChannels.push(channel)
      return channel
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

/** A process started with startPiped(): records the stdin text and exposes a controllable `output` stream. */
export interface MockPipedProcess extends MockProcess {
  /** The text handed to startPiped() as stdin (the SDP). */
  readonly stdin: string
  readonly output: AsyncIterable<Uint8Array>
  /** Make `chunk` available on the process's output. */
  push(chunk: Uint8Array): void
  /** End the output stream (EOF), without exiting the process. */
  endOutput(): void
}

export interface MockRunner extends FfmpegRunner {
  /** startPiped() as the real runner will expose it (declared here so the mock stands alone). */
  startPiped(args: string[], hooks: { stdin: string; onExit: (info: ExitInfo) => void }): MockPipedProcess
  readonly started: MockProcess[]
  /** The subset of `started` created by startPiped(). */
  readonly startedPiped: MockPipedProcess[]
  readonly running: MockProcess[]
  /** Every convert() call, in order. */
  readonly convertCalls: Array<{ args: string[]; input: Buffer }>
  /** What convert() resolves to (default: the bytes "converted"), or the error it rejects with. */
  setConvertResult(result: Buffer | Error): void
}

export function mockRunner(): MockRunner {
  const started: MockProcess[] = []
  const startedPiped: MockPipedProcess[] = []
  const convertCalls: Array<{ args: string[]; input: Buffer }> = []
  let convertResult: Buffer | Error = Buffer.from('converted')
  const runner: MockRunner = {
    started,
    startedPiped,
    convertCalls,
    setConvertResult(result) {
      convertResult = result
    },
    async convert(args, input) {
      convertCalls.push({ args: [...args], input })
      await Promise.resolve()
      if (convertResult instanceof Error) throw convertResult
      return convertResult
    },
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
    startPiped(args, hooks) {
      const chunks: Uint8Array[] = []
      let ended = false
      let wake: (() => void) | undefined
      const output: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<Uint8Array>> {
              for (;;) {
                if (chunks.length > 0) return { done: false, value: chunks.shift()! }
                if (ended) return { done: true, value: undefined }
                await new Promise<void>((resolve) => {
                  wake = resolve
                })
              }
            },
            async return(): Promise<IteratorResult<Uint8Array>> {
              ended = true
              return { done: true, value: undefined }
            },
          }
        },
      }
      const proc: MockPipedProcess = {
        args: [...args],
        stdin: hooks.stdin,
        output,
        pid: 40000 + started.length,
        stopCalls: 0,
        exited: false,
        stop() {
          proc.stopCalls++
          ended = true
          wake?.()
        },
        exit(info = {}) {
          if (proc.exited) return
          proc.exited = true
          ended = true
          wake?.()
          hooks.onExit({ code: 1, signal: null, stderrTail: '', ...info })
        },
        push(chunk) {
          chunks.push(chunk)
          wake?.()
        },
        endOutput() {
          ended = true
          wake?.()
        },
      }
      started.push(proc)
      startedPiped.push(proc)
      return proc
    },
  }
  return runner
}

// ---------------------------------------------------------------------------------------------------------------------
// Fake UDP socket (the talkback relay's return-port socket). Structurally a `UdpSocketLike`.

export interface FakeUdpSocket {
  /** The port bind() was called with (undefined until then). */
  bound: number | undefined
  /** Every send(): what the relay forwarded and where. */
  sent: Array<{ buf: Buffer; port: number; address: string }>
  closeCalls: number
  readonly closed: boolean
  bind(port: number, cb?: () => void): void
  on(event: 'message', listener: (msg: Buffer, rinfo: { address: string }) => void): FakeUdpSocket
  on(event: 'error', listener: (err: Error) => void): FakeUdpSocket
  send(msg: Buffer, port: number, address: string): void
  close(): void
  /**
   * A datagram arrives on the bound port, by default from the HomeKit controller (HOMEKIT_TARGET_ADDRESS). Ignored once
   * the socket is closed, like a real closed socket.
   */
  emitMessage(buf: Buffer, from?: string): void
  emitError(err: Error): void
}

export function fakeUdpSocket(): FakeUdpSocket {
  const messageListeners: Array<(msg: Buffer, rinfo: { address: string }) => void> = []
  const errorListeners: Array<(err: Error) => void> = []
  const socket: FakeUdpSocket = {
    bound: undefined,
    sent: [],
    closeCalls: 0,
    closed: false,
    bind(port, cb) {
      socket.bound = port
      if (cb) queueMicrotask(cb)
    },
    on(event: 'message' | 'error', listener: ((msg: Buffer, rinfo: { address: string }) => void) & ((err: Error) => void)) {
      if (event === 'message') messageListeners.push(listener)
      else errorListeners.push(listener)
      return socket
    },
    send(msg, port, address) {
      if (socket.closed) return
      socket.sent.push({ buf: Buffer.from(msg), port, address })
    },
    close() {
      socket.closeCalls++
      ;(socket as { closed: boolean }).closed = true
    },
    emitMessage(buf, from = HOMEKIT_TARGET_ADDRESS) {
      if (socket.closed) return
      for (const l of [...messageListeners]) l(buf, { address: from })
    },
    emitError(err) {
      if (socket.closed) return
      for (const l of [...errorListeners]) l(err)
    },
  }
  return socket
}

export interface FakeUdpFactory {
  /** Pass as `createSocket` / `createUdpSocket`. */
  create: () => FakeUdpSocket
  /** Every socket created, in order. */
  readonly sockets: FakeUdpSocket[]
  /** Sockets created and not yet closed. */
  readonly open: FakeUdpSocket[]
}

export function fakeUdpFactory(): FakeUdpFactory {
  const sockets: FakeUdpSocket[] = []
  return {
    sockets,
    create() {
      const socket = fakeUdpSocket()
      sockets.push(socket)
      return socket
    },
    get open() {
      return sockets.filter((s) => !s.closed)
    },
  }
}

/** An RTP datagram (version 2, given payload type, 12-byte header + payload). */
export function rtpPacket(opts: { pt?: number; seq?: number; payload?: string } = {}): Buffer {
  const header = Buffer.alloc(12)
  header[0] = 0x80
  header[1] = (opts.pt ?? 110) & 0x7f
  header.writeUInt16BE(opts.seq ?? 1, 2)
  return Buffer.concat([header, Buffer.from(opts.payload ?? 'audio')])
}

/** An RTCP datagram (version 2, packet type 200 = sender report unless overridden). */
export function rtcpPacket(type = 200): Buffer {
  const packet = Buffer.alloc(28)
  packet[0] = 0x80
  packet[1] = type
  packet.writeUInt16BE(6, 2)
  return packet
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

// ---------------------------------------------------------------------------------------------------------------------
// Logging

export interface RecordingLog extends Log {
  readonly messages: Record<'debug' | 'info' | 'warn' | 'error', string[]>
}

/** A Log that remembers what was written, for asserting "this was reported" without coupling to wording. */
export function recordingLog(): RecordingLog {
  const messages: RecordingLog['messages'] = { debug: [], info: [], warn: [], error: [] }
  const writer = (level: keyof RecordingLog['messages']) => (message: string) => {
    messages[level].push(message)
  }
  return { messages, debug: writer('debug'), info: writer('info'), warn: writer('warn'), error: writer('error') }
}

// ---------------------------------------------------------------------------------------------------------------------
// JPEG fixtures. Just enough structure for a parser that walks marker segments to find the frame size.

/**
 * SOI, a JFIF APP0 segment (so a parser must skip a segment rather than assume the SOF comes first), an SOF marker
 * carrying the dimensions, then EOI. `sof` selects baseline (0xC0) or progressive (0xC2) framing.
 */
export function makeJpeg(width: number, height: number, opts: { sof?: number; tag?: string } = {}): Buffer {
  const sof = opts.sof ?? 0xc0
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])
  const frame = Buffer.from([
    0xff, sof, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ])
  const payload = Buffer.from(opts.tag ?? '')
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, frame, payload, Buffer.from([0xff, 0xd9])])
}

// ---------------------------------------------------------------------------------------------------------------------
// Fake `unifi-protect` client (the library boundary). Enough of ProtectClient for UnifiProtectSource: a camera store,
// a controllable realtime event stream, and a connection observer that never reports a transition.

export interface FakeTalkbackSession {
  samplingRate: number
  /** Every chunk drained from the sources passed to send(). */
  sent: Uint8Array[]
  sendCalls: number
  closeCalls: number
  send(source: AsyncIterable<Uint8Array>): Promise<void>
  close(): Promise<void>
}

export interface FakeLibCamera {
  id: string
  name: string
  isOnline: boolean
  config: {
    mac: string
    name: string
    type: string
    marketName: string
    firmwareVersion: string
    videoCodec: string
    hasSpeaker: boolean
    channels: ChannelInfo[]
    /** Absent / empty object when the doorbell shows its default screen. */
    lcdMessage: { type?: string; text?: string; resetAt?: number | null }
    featureFlags: { smartDetectTypes: string[]; hasTamperDetection: boolean; hasLuxCheck: boolean; isDoorbell: boolean }
    recordingSettings: { mode: string }
    ledSettings: { isEnabled: boolean }
  }
  /** Every patch handed to update(), in order. */
  updates: unknown[]
  luxCalls: number
  /** Every options object handed to talkback(), and the sessions it returned. */
  talkbackCalls: Array<{ audio?: string; signal?: AbortSignal }>
  talkbackSessions: FakeTalkbackSession[]
  snapshot(opts?: unknown): Promise<Buffer>
  lux(): Promise<number>
  update(patch?: unknown): Promise<void>
  talkback(opts?: { audio?: string; signal?: AbortSignal }): Promise<FakeTalkbackSession>
}

export interface FakeLibChime {
  id: string
  name: string
  isOnline: boolean
  config: {
    mac: string
    name: string
    type: string
    marketName: string
    firmwareVersion: string
    volume: number
    ringSettings: Array<{ cameraId: string; volume: number; repeatTimes: number; ringtoneId: string; trackNo: number }>
  }
  updateCalls: unknown[]
  speakerCalls: number
  buzzerCalls: number
  update(patch?: unknown): Promise<void>
  playSpeaker(): Promise<void>
  playBuzzer(): Promise<void>
}

export interface FakeProtectClient {
  cameras: FakeLibCamera[]
  sensors: FakeLibSensor[]
  sensor(id: string): FakeLibSensor | undefined
  liveviews: Array<{ id: string; name: string; slots: Array<{ cameras: string[] }> }>
  chimes: FakeLibChime[]
  nvr: { config: { doorbellSettings: { allMessages: DoorbellMessage[] } | undefined } }
  camera(id: string): FakeLibCamera | undefined
  chime(id: string): FakeLibChime | undefined
  events(opts?: { signal?: AbortSignal }): AsyncGenerator<unknown, void, undefined>
  connection: { observe(opts?: { signal?: AbortSignal }): AsyncGenerator<never, void, undefined> }
  [Symbol.asyncDispose](): Promise<void>
  disposeCalls: number
  /** Deliver a realtime event as the library would AFTER applying it to its own store. */
  push(event: unknown): void
  /** Store mutations. Call these BEFORE push()ing the event that announces them. */
  addCamera(info: CameraInfo): FakeLibCamera
  removeCamera(id: string): void
  rename(id: string, name: string): void
  setOnline(id: string, online: boolean): void
  addChime(info: ChimeInfo): FakeLibChime
  removeChime(id: string): void
  setChimeVolume(id: string, volume: number): void
  setLux(result: number | Error): void
  /** Make every REST-ish call (update, play*, talkback) take this long, to expose concurrency. Default 0. */
  callDelayMs: number
  /** The highest number of REST-ish calls observed running at the same time. */
  readonly maxConcurrentCalls: number
  /** Make REST-ish calls reject with this error (undefined restores success). */
  failCalls(err: Error | undefined): void
}

interface CallTracker {
  run<T>(fn: () => T | Promise<T>): Promise<T>
}

function fakeLibCamera(info: CameraInfo, luxOf: () => number | Error, calls: CallTracker): FakeLibCamera {
  const camera: FakeLibCamera = {
    id: info.id,
    name: info.name,
    isOnline: info.isOnline,
    config: {
      mac: info.mac,
      name: info.name,
      type: info.model,
      marketName: info.model,
      firmwareVersion: info.firmware,
      videoCodec: info.videoCodec,
      hasSpeaker: info.hasSpeaker,
      channels: info.channels.map((c) => ({ ...c })),
      lcdMessage: info.lcdMessage ? { type: info.lcdMessage.type, text: info.lcdMessage.text } : {},
      featureFlags: {
        smartDetectTypes: [...info.smartDetectTypes],
        hasTamperDetection: info.hasTamperDetection,
        hasLuxCheck: info.hasLuxCheck,
        isDoorbell: info.isDoorbell,
      },
      recordingSettings: { mode: info.recordingMode },
      ledSettings: { isEnabled: info.statusLightEnabled },
    },
    updates: [],
    luxCalls: 0,
    talkbackCalls: [],
    talkbackSessions: [],
    async snapshot() {
      return makeJpeg(1280, 720)
    },
    async lux() {
      camera.luxCalls++
      await Promise.resolve()
      const result = luxOf()
      if (result instanceof Error) throw result
      return result
    },
    update(patch) {
      camera.updates.push(patch)
      return calls.run(() => {})
    },
    talkback(opts = {}) {
      camera.talkbackCalls.push(opts)
      return calls.run(() => {
        const session: FakeTalkbackSession = {
          samplingRate: 16000,
          sent: [],
          sendCalls: 0,
          closeCalls: 0,
          async send(source) {
            session.sendCalls++
            for await (const chunk of source) session.sent.push(chunk)
          },
          async close() {
            session.closeCalls++
          },
        }
        camera.talkbackSessions.push(session)
        return session
      })
    },
  }
  return camera
}

export interface FakeLibSensor {
  id: string
  name: string
  isOnline: boolean
  config: {
    mac: string
    marketName: string
    type: string
    firmwareVersion: string
    mountType: string
    isOpened: boolean | null
    isMotionDetected: boolean
    motionSettings: { isEnabled: boolean }
    stats: { temperature: { value: number | null }; humidity: { value: number | null }; light: { value: number | null } }
    batteryStatus: { percentage: number | null; isLow: boolean }
    tamperingDetectedAt: number | null
  }
}

function fakeLibSensor(info: SensorInfo): FakeLibSensor {
  return {
    id: info.id,
    name: info.name,
    isOnline: info.isOnline,
    config: {
      mac: info.mac,
      marketName: info.model,
      type: info.model,
      firmwareVersion: info.firmware,
      mountType: info.mountType,
      isOpened: info.isOpened,
      isMotionDetected: info.isMotionDetected,
      motionSettings: { isEnabled: info.isMotionEnabled },
      stats: { temperature: { value: info.temperature }, humidity: { value: info.humidity }, light: { value: info.light } },
      batteryStatus: { percentage: info.batteryPercent, isLow: info.batteryLow },
      tamperingDetectedAt: info.tamperedAt,
    },
  }
}

export function makeSensor(overrides: Partial<SensorInfo> & Pick<SensorInfo, 'id' | 'mac' | 'name'>): SensorInfo {
  return {
    model: 'UP Sense',
    firmware: '1.4.8',
    isOnline: true,
    mountType: 'window',
    isOpened: false,
    isMotionEnabled: false,
    isMotionDetected: false,
    temperature: 21.5,
    humidity: 45,
    light: 120,
    batteryPercent: 70,
    batteryLow: false,
    tamperedAt: null,
    ...overrides,
  }
}

export const basementWest: SensorInfo = makeSensor({ id: 'sen-west', mac: 'AA:BB:CC:00:01:01', name: 'Basement Egress - West', batteryPercent: 70 })
export const basementEast: SensorInfo = makeSensor({ id: 'sen-east', mac: 'AA:BB:CC:00:01:02', name: 'Basement Egress - East', batteryPercent: 48 })

function fakeLibChime(info: ChimeInfo, calls: CallTracker): FakeLibChime {
  const chime: FakeLibChime = {
    id: info.id,
    name: info.name,
    isOnline: info.isOnline,
    config: {
      mac: info.mac,
      name: info.name,
      type: 'UP Chime',
      marketName: info.model,
      firmwareVersion: info.firmware,
      volume: info.volume,
      ringSettings: [
        { cameraId: 'cam-frontdoor', volume: info.volume, repeatTimes: 1, ringtoneId: 'tone-1', trackNo: 0 },
        { cameraId: 'cam-backdoor', volume: info.volume, repeatTimes: 2, ringtoneId: 'tone-2', trackNo: 1 },
      ],
    },
    updateCalls: [],
    speakerCalls: 0,
    buzzerCalls: 0,
    update(patch) {
      chime.updateCalls.push(patch)
      return calls.run(() => {})
    },
    playSpeaker() {
      chime.speakerCalls++
      return calls.run(() => {})
    },
    playBuzzer() {
      chime.buzzerCalls++
      return calls.run(() => {})
    },
  }
  return chime
}

export function fakeProtectClient(
  initial: CameraInfo[] = [],
  initialSensors: SensorInfo[] = [],
  opts: { chimes?: ChimeInfo[]; doorbellMessages?: DoorbellMessage[] | undefined } = {},
): FakeProtectClient {
  let luxResult: number | Error = 120
  const luxOf = () => luxResult
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  let ended = false
  let active = 0
  let maxActive = 0
  let callError: Error | undefined

  const calls: CallTracker = {
    async run(fn) {
      active++
      maxActive = Math.max(maxActive, active)
      try {
        if (client.callDelayMs > 0) await sleep(client.callDelayMs)
        else await Promise.resolve()
        if (callError) throw callError
        return await fn()
      } finally {
        active--
      }
    },
  }

  const client: FakeProtectClient = {
    cameras: initial.map((c) => fakeLibCamera(c, luxOf, calls)),
    sensors: initialSensors.map(fakeLibSensor),
    sensor: (id) => client.sensors.find((s) => s.id === id),
    liveviews: [],
    chimes: (opts.chimes ?? []).map((c) => fakeLibChime(c, calls)),
    nvr: {
      config: {
        doorbellSettings:
          'doorbellMessages' in opts && opts.doorbellMessages === undefined
            ? undefined
            : { allMessages: (opts.doorbellMessages ?? []).map((m) => ({ ...m })) },
      },
    },
    camera: (id) => client.cameras.find((c) => c.id === id),
    chime: (id) => client.chimes.find((c) => c.id === id),
    callDelayMs: 0,
    get maxConcurrentCalls() {
      return maxActive
    },
    failCalls(err) {
      callError = err
    },
    async *events(opts = {}) {
      const { signal } = opts
      for (;;) {
        if (ended || signal?.aborted) return
        if (queue.length > 0) {
          yield queue.shift()
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        wake = undefined
      }
    },
    connection: {
      async *observe(opts = {}) {
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) return resolve()
          opts.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    },
    async [Symbol.asyncDispose]() {
      client.disposeCalls++
      ended = true
      wake?.()
    },
    disposeCalls: 0,
    push(event) {
      queue.push(event)
      wake?.()
    },
    addCamera(info) {
      const camera = fakeLibCamera(info, luxOf, calls)
      client.cameras.push(camera)
      return camera
    },
    removeCamera(id) {
      client.cameras = client.cameras.filter((c) => c.id !== id)
    },
    rename(id, name) {
      const camera = client.camera(id)
      if (!camera) throw new Error(`fake client has no camera ${id}`)
      camera.name = name
      camera.config.name = name
    },
    setOnline(id, online) {
      const camera = client.camera(id)
      if (!camera) throw new Error(`fake client has no camera ${id}`)
      camera.isOnline = online
    },
    addChime(info) {
      const chime = fakeLibChime(info, calls)
      client.chimes.push(chime)
      return chime
    },
    removeChime(id) {
      client.chimes = client.chimes.filter((c) => c.id !== id)
    },
    setChimeVolume(id, volume) {
      const chime = client.chime(id)
      if (!chime) throw new Error(`fake client has no chime ${id}`)
      chime.config.volume = volume
    },
    setLux(result) {
      luxResult = result
    },
  }
  return client
}

// ---------------------------------------------------------------------------------------------------------------------
// HomeKit-visible resolution lists. The CameraRTPStreamManagement service publishes its supported video configuration
// as base64 TLV8; this decodes just enough of it to list the advertised [width, height, fps] tuples.

function tlvEntries(buf: Buffer): Array<{ type: number; value: Buffer }> {
  const entries: Array<{ type: number; value: Buffer }> = []
  let previousFull = false
  for (let i = 0; i + 1 < buf.length; ) {
    const type = buf[i]!
    const length = buf[i + 1]!
    const value = buf.subarray(i + 2, i + 2 + length)
    const last = entries[entries.length - 1]
    // TLV8 splits values longer than 255 bytes into consecutive same-type entries.
    if (last && previousFull && last.type === type) last.value = Buffer.concat([last.value, value])
    else entries.push({ type, value })
    previousFull = length === 255
    i += 2 + length
  }
  return entries
}

/** The [width, height, fps] tuples a camera accessory advertises to HomeKit controllers. */
export function advertisedVideoModes(accessory: Accessory): Array<[number, number, number]> {
  const encoded = accessory
    .getService(Service.CameraRTPStreamManagement)!
    .getCharacteristic(Characteristic.SupportedVideoStreamConfiguration).value as string
  const modes: Array<[number, number, number]> = []
  for (const codec of tlvEntries(Buffer.from(encoded, 'base64')).filter((e) => e.type === 1)) {
    for (const attributes of tlvEntries(codec.value).filter((e) => e.type === 3)) {
      const fields = new Map(tlvEntries(attributes.value).map((e) => [e.type, e.value]))
      modes.push([fields.get(1)!.readUInt16LE(0), fields.get(2)!.readUInt16LE(0), fields.get(3)!.readUInt8(0)])
    }
  }
  return modes
}
