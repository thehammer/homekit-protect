import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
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

/** A process whose stdout is consumed (two-way audio). `output` is its stdout. */
export interface FfmpegPipedProcess extends FfmpegProcess {
  readonly output: AsyncIterable<Uint8Array>
}

export interface FfmpegRunner {
  start(args: string[], hooks: { onExit: (info: ExitInfo) => void }): FfmpegProcess
  /** Like `start`, but `stdin` (an SDP document) is written to ffmpeg's stdin and its stdout is exposed as `output`. */
  startPiped(args: string[], hooks: { stdin: string; onExit: (info: ExitInfo) => void }): FfmpegPipedProcess
  /** One-shot transform: `input` goes to ffmpeg's stdin, stdout is returned. Rejects on a non-zero exit or timeout. */
  convert(args: string[], input: Buffer): Promise<Buffer>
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
const CONVERT_TIMEOUT_MS = 10_000

export function createFfmpegRunner(opts: FfmpegRunnerOptions): FfmpegRunner {
  const maxLifetimeMs = opts.maxLifetimeMs ?? 4 * 60 * 60_000
  const killGraceMs = opts.killGraceMs ?? 2000
  const log = opts.log ?? silentLog

  /** Lifetime cap, SIGTERM-then-SIGKILL stop, stderr tail and a single exit notification for one child. */
  function supervise(child: ChildProcess, hooks: { onExit: (info: ExitInfo) => void }): FfmpegProcess {
    let stderrTail = ''
    let exited = false
    let killTimer: NodeJS.Timeout | undefined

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
  }

  return {
    start(args, hooks) {
      return supervise(spawn(opts.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] }), hooks)
    },

    startPiped(args, hooks) {
      const child = spawn(opts.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
      child.stdin.on('error', () => {}) // EPIPE when ffmpeg exits early: the exit hook reports the real reason
      child.stdin.end(hooks.stdin)
      return { ...supervise(child, hooks), output: child.stdout }
    },

    convert(args, input) {
      return new Promise<Buffer>((resolve, reject) => {
        const child = spawn(opts.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
        const out: Buffer[] = []
        let stderr = ''
        let settled = false
        const settle = (fn: () => void): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          fn()
        }
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          settle(() => reject(new Error(`ffmpeg convert timed out after ${CONVERT_TIMEOUT_MS} ms`)))
        }, CONVERT_TIMEOUT_MS)
        timer.unref()

        child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
        child.stderr.on('data', (chunk: Buffer) => {
          stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES)
        })
        child.stdin.on('error', () => {}) // EPIPE when ffmpeg exits early: the close handler reports the real reason
        child.on('error', (err) => settle(() => reject(err)))
        child.on('close', (code) =>
          settle(() => (code === 0 && out.length > 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg convert exited ${code}: ${stderr.trim()}`)))),
        )
        child.stdin.end(input)
      })
    },
  }
}

/** ffmpeg echoes its input URL on errors; the RTSP alias in it grants access to the live stream, so it never reaches the logs. */
function redactUrls(text: string): string {
  return text.replace(/rtsps?:\/\/\S+/g, 'rtsps://<redacted>')
}
