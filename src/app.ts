import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from './config.ts'
import { errorMessage } from './errors.ts'
import { createProtectBridge } from './hap/bridge.ts'
import type { ProtectBridge, PublishFn } from './hap/bridge.ts'
import { createHealthServer } from './health.ts'
import type { HealthReport } from './health.ts'
import type { FfmpegRunner } from './media/ffmpeg-runner.ts'
import { ProtectUnavailableError, silentLog } from './protect/types.ts'
import type { CameraInfo, Log, ProtectSource, ProtectStatus } from './protect/types.ts'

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
    ...(deps.publish !== undefined && { publish: deps.publish }),
  })

  let status: ProtectStatus = source.status()
  let statusAt = Date.now()
  let published = false
  let stopped = false
  let retryTimer: NodeJS.Timeout | undefined
  let known: CameraInfo[] = []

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
      accessories: bridge.cameraAccessories().length,
      activeStreams: bridge.activeStreams(),
    }
  }

  const health = createHealthServer(report)
  const healthPort = await health.listen(config.healthPort)

  const unsubscribeStatus = source.onStatus((next) => setStatus(next))
  const unsubscribeUpdates = source.onUpdate((update) => {
    bridge.applyUpdate(update)
    if (update.kind === 'camera' || update.kind === 'cameraAdded' || update.kind === 'cameraRemoved') {
      known = bridge.knownCameras()
      writeCache(cachePath, known, log)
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

    if (!published && known.length === 0) {
      // Restarted while Protect is down: show the cameras we knew as "No Response" instead of letting Home drop them.
      known = readCache(cachePath)
      if (known.length > 0) {
        bridge.syncCameras(known)
        await ensurePublished()
      }
    }
    scheduleRetry(failure)
  }

  async function attempt(): Promise<void> {
    if (stopped) return
    let cameras: CameraInfo[]
    try {
      cameras = (await source.bootstrap()).cameras
    } catch (err) {
      await handleUnavailable(err)
      return
    }
    known = cameras
    setStatus({ state: 'ok', cooldownSeconds: 0 })
    bridge.syncCameras(known)
    writeCache(cachePath, known, log)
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
      if (published) await bridge.unpublish()
      await source.close()
      await health.close()
    },
  }
}

function writeCache(path: string, cameras: CameraInfo[], log: Log): void {
  try {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, JSON.stringify({ cameras }))
  } catch (err) {
    log.warn(`could not write camera cache ${path}: ${errorMessage(err)}`)
  }
}

function readCache(path: string): CameraInfo[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const cameras = (parsed as { cameras?: unknown }).cameras
    // Caches written by W1 lack the sensor capability fields: default them rather than dropping the camera.
    return Array.isArray(cameras)
      ? (cameras as Partial<CameraInfo>[]).map((c) => ({ smartDetectTypes: [], hasTamperDetection: false, hasLuxCheck: false, ...c }) as CameraInfo)
      : []
  } catch {
    return []
  }
}
