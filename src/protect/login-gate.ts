import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/*
 * UDM login-rate-limit safeguard (B8). The UDM Pro allows roughly 2 login attempts per 10-15 minutes and a failed
 * attempt resets that window; hitting the limit also locks every other client using the same account (including other automations) out of the UDM.
 *
 * FINDING (W1 step 2, unifi-protect 5.7.2): the library DOES log in behind the caller's back. `ProtectClient.connect()`
 * logs in once, and the transport's `onUnauthorized` hook (client/client.js -> AuthSession.reauthenticate) re-runs the
 * whole login handshake whenever any request meets a 401 (also from the connection-recovery probe). That hook cannot be
 * switched off from ConnectOptions. Every one of those logins is a `POST /api/auth/login` on the injected undici
 * dispatcher, so src/protect/gated-dispatcher.ts puts this gate in front of exactly that request. The gate therefore
 * decides about the first login and every automatic re-login alike; nothing reaches the UDM around it.
 *
 * Rules:
 *  - after a failed attempt (or one that never settled: crash mid-login) no attempt for `cooldownMs` (30 min)
 *  - at most `maxAttemptsPerWindow` (2) attempts in any rolling `windowMs` (30 min), whatever the outcome
 *  - one attempt in flight at a time; a concurrent caller is refused, so N callers produce exactly one attempt
 *  - state lives in `${dataDir}/login-state.json` so a restarting container cannot become a login loop
 */

export type RefusalReason = 'cooldown' | 'rate_limited' | 'in_flight'

export class LoginRefusedError extends Error {
  readonly reason: RefusalReason
  readonly retryAfterSeconds: number
  constructor(reason: RefusalReason, retryAfterSeconds: number) {
    super(`UniFi login refused by safety gate (${reason}); retry in ${retryAfterSeconds}s`)
    this.name = 'LoginRefusedError'
    this.reason = reason
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export interface LoginTicket {
  succeed(): void
  fail(): void
  /** The request never reached the controller (connection refused etc.): forget the attempt. */
  abandon(): void
}

export interface GateStatus {
  allowed: boolean
  reason?: RefusalReason
  retryAfterSeconds: number
}

interface Attempt {
  at: number
  ok: boolean
}

export interface LoginGateOptions {
  dataDir: string
  now?: () => number
  cooldownMs?: number
  windowMs?: number
  maxAttemptsPerWindow?: number
}

const STATE_FILE = 'login-state.json'

export class LoginGate {
  readonly #file: string
  readonly #dir: string
  readonly #now: () => number
  readonly #cooldownMs: number
  readonly #windowMs: number
  readonly #max: number
  #attempts: Attempt[]
  #inFlight: Attempt | undefined

  constructor(opts: LoginGateOptions) {
    this.#dir = opts.dataDir
    this.#file = join(opts.dataDir, STATE_FILE)
    this.#now = opts.now ?? Date.now
    this.#cooldownMs = opts.cooldownMs ?? 30 * 60_000
    this.#windowMs = opts.windowMs ?? 30 * 60_000
    this.#max = opts.maxAttemptsPerWindow ?? 2
    this.#attempts = this.#load()
  }

  status(): GateStatus {
    if (this.#inFlight) return { allowed: false, reason: 'in_flight', retryAfterSeconds: 1 }
    const now = this.#now()
    this.#prune(now)

    const last = this.#attempts.at(-1)
    if (last && !last.ok && now - last.at < this.#cooldownMs) {
      return { allowed: false, reason: 'cooldown', retryAfterSeconds: seconds(last.at + this.#cooldownMs - now) }
    }
    if (this.#attempts.length >= this.#max) {
      const oldest = this.#attempts[0]!
      return { allowed: false, reason: 'rate_limited', retryAfterSeconds: seconds(oldest.at + this.#windowMs - now) }
    }
    return { allowed: true, retryAfterSeconds: 0 }
  }

  begin(): LoginTicket {
    const status = this.status()
    if (!status.allowed) throw new LoginRefusedError(status.reason!, status.retryAfterSeconds)

    // Recorded as failed up front and persisted before the request goes out: a crash mid-login counts as a failure.
    const attempt: Attempt = { at: this.#now(), ok: false }
    this.#attempts.push(attempt)
    this.#inFlight = attempt
    this.#save()

    let settled = false
    const settle = (apply: () => void): void => {
      if (settled) return
      settled = true
      apply()
      this.#inFlight = undefined
      this.#save()
    }
    return {
      succeed: () => settle(() => void (attempt.ok = true)),
      fail: () => settle(() => void (attempt.ok = false)),
      abandon: () =>
        settle(() => {
          this.#attempts = this.#attempts.filter((a) => a !== attempt)
        }),
    }
  }

  #prune(now: number): void {
    const horizon = Math.max(this.#windowMs, this.#cooldownMs)
    this.#attempts = this.#attempts.filter((a) => now - a.at < horizon)
  }

  #load(): Attempt[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#file, 'utf8'))
      const list = (parsed as { attempts?: unknown }).attempts
      if (!Array.isArray(list)) return []
      return list
        .filter((a): a is Attempt => typeof a?.at === 'number' && typeof a?.ok === 'boolean')
        .map((a) => ({ at: a.at, ok: a.ok }))
    } catch {
      return [] // missing or corrupt: start empty rather than refuse to boot
    }
  }

  #save(): void {
    try {
      mkdirSync(this.#dir, { recursive: true })
      const tmp = `${this.#file}.tmp`
      writeFileSync(tmp, JSON.stringify({ attempts: this.#attempts }))
      renameSync(tmp, this.#file)
    } catch (err) {
      // An unwritable state dir must not take the service down, but it does weaken the restart-loop protection.
      console.error(`[login-gate] could not persist ${this.#file}: ${(err as Error).message}`)
    }
  }
}

function seconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000))
}
