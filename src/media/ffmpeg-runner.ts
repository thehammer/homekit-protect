import { spawn } from 'node:child_process'
import { silentLog } from '../protect/types.ts'
import type { Log } from '../protect/types.ts'

/* The spawn boundary: the only place this package starts a child process. Tests inject a mock FfmpegRunner. */

export interface ExitInfo {
  code: number | null
  signal: string | null
  stderrTail: string
}

export interface FfmpegProcess {
  readonly pid: number | undefined
  stop(): void
}

export interface FfmpegRunner {
  start(args: string[], hooks: { onExit: (info: ExitInfo) => void }): FfmpegProcess
}

export interface FfmpegRunnerOptions {
  ffmpegPath: string
  /** Safety cap: a live view that outlives this is killed (HomeKit viewers that vanish never send STOP). */
  maxLifetimeMs?: number
  /** Delay between SIGTERM and SIGKILL. */
  killGraceMs?: number
  log?: Log
}

const STDERR_TAIL_BYTES = 4096

export function createFfmpegRunner(opts: FfmpegRunnerOptions): FfmpegRunner {
  const maxLifetimeMs = opts.maxLifetimeMs ?? 4 * 60 * 60_000
  const killGraceMs = opts.killGraceMs ?? 2000
  const log = opts.log ?? silentLog

  return {
    start(args, hooks) {
      let stderrTail = ''
      let exited = false
      let killTimer: NodeJS.Timeout | undefined
      const child = spawn(opts.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] })

      const lifetimeTimer = setTimeout(() => {
        log.warn(`ffmpeg (pid ${child.pid}) hit the ${maxLifetimeMs} ms lifetime cap; stopping it`)
        stop()
      }, maxLifetimeMs)
      lifetimeTimer.unref()

      const finish = (code: number | null, signal: string | null, extra = ''): void => {
        if (exited) return
        exited = true
        clearTimeout(lifetimeTimer)
        clearTimeout(killTimer)
        hooks.onExit({ code, signal, stderrTail: redactUrls((stderrTail + extra).trim()) })
      }

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES)
      })
      child.on('error', (err) => finish(null, null, `\n${err.message}`)) // e.g. ENOENT: no 'exit' will follow
      child.on('close', (code, signal) => finish(code, signal))

      function stop(): void {
        if (exited || child.exitCode !== null || child.signalCode !== null) return
        child.kill('SIGTERM')
        killTimer = setTimeout(() => {
          if (!exited) child.kill('SIGKILL')
        }, killGraceMs)
        killTimer.unref()
      }

      return { pid: child.pid, stop }
    },
  }
}

/** ffmpeg echoes its input URL on errors; the RTSP alias in it grants access to the live stream, so it never reaches the logs. */
function redactUrls(text: string): string {
  return text.replace(/rtsps?:\/\/\S+/g, 'rtsps://<redacted>')
}
