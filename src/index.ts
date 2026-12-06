import { createRequire } from 'node:module'
import { startApp } from './app.ts'
import { ConfigError, loadConfig, readConfigFile } from './config.ts'
import { errorMessage } from './errors.ts'
import { createFfmpegRunner } from './media/ffmpeg-runner.ts'
import { LoginGate } from './protect/login-gate.ts'
import { UnifiProtectSource } from './protect/source.ts'
import type { Log } from './protect/types.ts'

const log: Log = {
  debug: () => {},
  info: (m, ...a) => console.log(new Date().toISOString(), 'INFO ', m, ...a),
  warn: (m, ...a) => console.warn(new Date().toISOString(), 'WARN ', m, ...a),
  error: (m, ...a) => console.error(new Date().toISOString(), 'ERROR', m, ...a),
}

async function main(): Promise<void> {
  const configFile = process.env.HOMEKIT_PROTECT_CONFIG ?? '/config/homekit-protect.json'
  const config = loadConfig(process.env, readConfigFile(configFile))

  // ffmpeg-for-homebridge exports the path of its static build (libfdk_aac, needed for AAC-ELD).
  const ffmpegPath = createRequire(import.meta.url)('ffmpeg-for-homebridge') as string | undefined
  if (!ffmpegPath) throw new Error('ffmpeg-for-homebridge did not provide an ffmpeg binary for this platform')

  const gate = new LoginGate({ dataDir: config.dataDir })
  const source = new UnifiProtectSource({ protect: config.protect, gate, log })
  const runner = createFfmpegRunner({ ffmpegPath, log })

  const app = await startApp({ config, source, runner, log })
  log.info(`homekit-protect up: health on :${app.healthPort}, HAP on :${config.homekit.port}`)

  let stopping = false
  const shutdown = (signal: string): void => {
    if (stopping) return
    stopping = true
    log.info(`${signal} received, shutting down`)
    // SIGTERM: unpublish the bridge, kill ffmpeg children, close Protect. Hard exit if that hangs.
    setTimeout(() => process.exit(1), 8000).unref()
    app.stop().then(
      () => process.exit(0),
      (err: unknown) => {
        log.error(`shutdown failed: ${errorMessage(err)}`)
        process.exit(1)
      },
    )
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main().catch((err: unknown) => {
  // Config mistakes and local startup failures end the process. UniFi Protect trouble never reaches here: startApp absorbs it.
  log.error(err instanceof ConfigError ? err.message : `fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
  process.exit(1)
})
