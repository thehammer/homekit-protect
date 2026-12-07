import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from './config.ts'
import { errorMessage } from './errors.ts'
import { createProtectBridge } from './hap/bridge.ts'
import type { ProtectBridge, PublishFn } from './hap/bridge.ts'
import { createHealthServer } from './health.ts'
import { startStatusPublisher } from './mqtt.ts'
import type { MqttConnect, StatusPublisher } from './mqtt.ts'
import type { HealthReport } from './health.ts'
import type { FfmpegRunner } from './media/ffmpeg-runner.ts'
import type { UdpSocketLike } from './media/talkback.ts'
import { ProtectUnavailableError, silentLog } from './protect/types.ts'
import type { Bootstrap, CameraInfo, Log, ProtectSource, ProtectStatus } from './protect/types.ts'

export interface App {
  report(): HealthReport
  bridge: ProtectBridge
  healthPort: number
  stop(): Promise<void>
}

export interface AppDeps {
  config: Config
  source: ProtectSource
  runner: FfmpegRunner
  publish?: PublishFn
  log?: Log
  /** Fixed delay between bootstrap retries. By default the delay follows the failure (cooldown, bad credentials, ...). */
  retryDelayMs?: number
  /** Test seam for the UDP socket two-way audio listens on. */
  createUdpSocket?: () => UdpSocketLike
  /** Test seam for the MQTT client behind the status topic (used only when config.mqttUrl is set). */
  mqttConnect?: MqttConnect
}

const CAMERA_CACHE = 'cameras.json'
const AUTH_FAILED_RETRY_MS = 6 * 60 * 60_000 // bad credentials do not heal on their own; do not keep poking the UDM
const DEFAULT_RETRY_MS = 30_000

/**
 * The testable `main`. It never throws because of Protect trouble: when Protect is down the service stays up,
 * accessories report "No Response", health says why, and bootstrap is retried (never faster than the login gate allows).
 */
export async function startApp(deps: AppDeps): Promise<App> {
  const { config, source } = deps
  const log = deps.log ?? silentLog
  const cachePath = join(config.dataDir, CAMERA_CACHE)

  const bridge = createProtectBridge({
    config,
    source,
    runner: deps.runner,
    log,
    ...(deps.createUdpSocket && { createUdpSocket: deps.createUdpSocket }),
    ...(deps.publish !== undefined && { publish: deps.publish }),
  })

  let status: ProtectStatus = source.status()
  let statusAt = Date.now()
  let published = false
  let stopped = false
  let retryTimer: NodeJS.Timeout | undefined
  let known: CameraInfo[] = []
  let knownBootstrap: Bootstrap = emptyBootstrap()

  const persist = (): void => writeCache(cachePath, knownBootstrap, log)

  const setStatus = (next: ProtectStatus): void => {
    status = next
    statusAt = Date.now()
    bridge.setStatus(next)
  }

  const report = (): HealthReport => {
    const cooldownSeconds =
      status.state === 'cooldown' ? Math.max(0, Math.ceil(status.cooldownSeconds - (Date.now() - statusAt) / 1000)) : 0
    return {
      status: status.state === 'ok' ? 'ok' : 'degraded',
      protect: { state: status.state, cooldownSeconds },
      hap: { paired: bridge.isPaired(), port: config.homekit.port },
      accessories: bridge.cameraAccessories().length + bridge.sensorAccessories().length,
      accessoriesNotResponding: bridge.notRespondingCount(),
      activeStreams: bridge.activeStreams(),
    }
  }

  const health = createHealthServer(report)
  const healthPort = await health.listen(config.healthPort)

  const statusPublisher: StatusPublisher | undefined = config.mqttUrl
    ? startStatusPublisher({ url: config.mqttUrl, getReport: report, log, ...(deps.mqttConnect && { connect: deps.mqttConnect }) })
    : undefined

  const unsubscribeStatus = source.onStatus((next) => setStatus(next))
  const unsubscribeUpdates = source.onUpdate((update) => {
    bridge.applyUpdate(update)
    if (
      update.kind === 'camera' ||
      update.kind === 'cameraAdded' ||
      update.kind === 'cameraRemoved' ||
      update.kind === 'chime' ||
      update.kind === 'chimeAdded' ||
      update.kind === 'chimeRemoved'
    ) {
      known = bridge.knownCameras()
      knownBootstrap = { ...knownBootstrap, cameras: known, chimes: bridge.knownChimes() }
      persist()
    } else if (update.kind === 'sensor' || update.kind === 'sensorRemoved') {
      knownBootstrap = { ...knownBootstrap, sensors: bridge.knownSensors() }
      persist()
    } else if (update.kind === 'liveviews') {
      knownBootstrap = { ...knownBootstrap, liveviews: bridge.knownLiveviews() }
      persist()
    }
  })

  const ensurePublished = async (): Promise<void> => {
    if (published || stopped) return
    published = true
    try {
      await bridge.publish()
    } catch (err) {
      published = false
      throw err
    }
  }

  const retryDelay = (failure: ProtectStatus): number => {
    if (deps.retryDelayMs !== undefined) return deps.retryDelayMs
    if (failure.state === 'auth_failed') return AUTH_FAILED_RETRY_MS
    if (failure.state === 'cooldown') return (failure.cooldownSeconds + 5) * 1000
    return DEFAULT_RETRY_MS
  }

  const scheduleRetry = (failure: ProtectStatus): void => {
    if (stopped) return
    retryTimer = setTimeout(() => {
      attempt().catch((e: unknown) => log.error(`retry failed: ${errorMessage(e)}`))
    }, retryDelay(failure))
    retryTimer.unref()
  }

  const handleUnavailable = async (err: unknown): Promise<void> => {
    let failure: ProtectStatus
    if (err instanceof ProtectUnavailableError) {
      failure = err.status
    } else {
      log.error(`bootstrap failed: ${errorMessage(err)}`)
      failure = { state: 'unreachable', cooldownSeconds: 0 }
    }
    setStatus(failure)
    log.warn(`UniFi Protect unavailable (${failure.state}${failure.cooldownSeconds ? `, ${failure.cooldownSeconds}s` : ''})`)

    if (!published && known.length === 0 && (knownBootstrap.sensors ?? []).length === 0) {
      // Restarted while Protect is down: show the cameras we knew as "No Response" instead of letting Home drop them.
      const cached = readCache(cachePath)
      known = cached.cameras
      if (known.length > 0 || (cached.sensors ?? []).length > 0 || (cached.chimes ?? []).length > 0) {
        applyBootstrap(cached)
        await ensurePublished()
      }
    }
    scheduleRetry(failure)
  }

  function applyBootstrap(result: Bootstrap): void {
    knownBootstrap = result
    bridge.setDoorbellMessages(result.doorbellMessages ?? []) // before the cameras, so a new doorbell is built with its switches
    bridge.syncCameras(result.cameras)
    bridge.syncSensors(result.sensors ?? [])
    bridge.syncLiveviews(result.liveviews ?? [])
    bridge.syncChimes(result.chimes ?? [])
  }

  async function attempt(): Promise<void> {
    if (stopped) return
    let result: Bootstrap
    try {
      result = await source.bootstrap()
    } catch (err) {
      await handleUnavailable(err)
      return
    }
    known = result.cameras
    setStatus({ state: 'ok', cooldownSeconds: 0 })
    applyBootstrap(result)
    persist()
    await ensurePublished() // a failed publish is a local problem (port in use, ...), not Protect trouble: let it surface
  }

  await attempt()

  return {
    report,
    bridge,
    healthPort,
    async stop() {
      stopped = true
      clearTimeout(retryTimer)
      unsubscribeStatus()
      unsubscribeUpdates()
      await statusPublisher?.close()
      if (published) await bridge.unpublish()
      await source.close()
      await health.close()
    },
  }
}

function emptyBootstrap(): Bootstrap {
  return { cameras: [], sensors: [], liveviews: [], chimes: [], doorbellMessages: [] }
}

function writeCache(path: string, bootstrap: Bootstrap, log: Log): void {
  try {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, JSON.stringify(bootstrap))
  } catch (err) {
    log.warn(`could not write camera cache ${path}: ${errorMessage(err)}`)
  }
}

function readCache(path: string): Bootstrap {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      cameras?: unknown
      sensors?: unknown
      liveviews?: unknown
      chimes?: unknown
      doorbellMessages?: unknown
    }
    // Caches written by earlier wedges lack newer fields: default them rather than dropping the camera.
    const cameras = Array.isArray(parsed.cameras)
      ? (parsed.cameras as Partial<CameraInfo>[]).map(
          (c) =>
            ({
              smartDetectTypes: [],
              hasTamperDetection: false,
              hasLuxCheck: false,
              recordingMode: 'never',
              statusLightEnabled: false,
              isDoorbell: false,
              lcdMessage: null,
              ...c,
            }) as CameraInfo,
        )
      : []
    const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : [])
    return {
      cameras,
      sensors: list(parsed.sensors),
      liveviews: list(parsed.liveviews),
      chimes: list(parsed.chimes),
      doorbellMessages: list(parsed.doorbellMessages),
    }
  } catch {
    return emptyBootstrap()
  }
}
