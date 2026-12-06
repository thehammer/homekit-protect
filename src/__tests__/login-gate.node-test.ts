// The login gate protects the UDM Pro, which allows ~2 logins per 10-15 minutes and resets that window on a failed
// attempt. These tests are the safety contract: no code path may produce a login the gate did not allow.

import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LoginGate, LoginRefusedError } from '../protect/login-gate.ts'
import { cleanupTempDirs, fakeClock, makeTempDir, MINUTE, SECOND } from './helpers.ts'

after(cleanupTempDirs)

function newGate(dataDir = makeTempDir(), clock = fakeClock()) {
  return { dataDir, clock, gate: new LoginGate({ dataDir, now: clock.now }) }
}

function refusal(fn: () => unknown): LoginRefusedError {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof LoginRefusedError, `expected LoginRefusedError, got ${String(err)}`)
    return err
  }
  assert.fail('expected the gate to refuse')
}

describe('LoginGate', () => {
  describe('a fresh gate', () => {
    it('allows the first login', () => {
      const { gate } = newGate()
      assert.deepEqual(
        { allowed: gate.status().allowed, retry: gate.status().retryAfterSeconds },
        { allowed: true, retry: 0 },
      )
      assert.doesNotThrow(() => gate.begin())
    })

    it('treats a missing state file as empty', () => {
      const dataDir = join(makeTempDir(), 'does-not-exist-yet')
      const gate = new LoginGate({ dataDir, now: fakeClock().now })
      assert.equal(gate.status().allowed, true)
    })

    it('treats a corrupt state file as empty instead of throwing', () => {
      const dataDir = makeTempDir()
      writeFileSync(join(dataDir, 'login-state.json'), '{this is not json')
      const gate = new LoginGate({ dataDir, now: fakeClock().now })
      assert.equal(gate.status().allowed, true)
      assert.doesNotThrow(() => gate.begin())
    })

    it('treats a state file of the wrong shape as empty instead of throwing', () => {
      const dataDir = makeTempDir()
      writeFileSync(join(dataDir, 'login-state.json'), JSON.stringify({ attempts: 'many' }))
      const gate = new LoginGate({ dataDir, now: fakeClock().now })
      assert.equal(gate.status().allowed, true)
    })
  })

  describe('cooldown after a failed login', () => {
    it('refuses everything for 30 minutes after fail()', () => {
      const { gate, clock } = newGate()
      gate.begin().fail()

      const err = refusal(() => gate.begin())
      assert.equal(err.reason, 'cooldown')
      assert.equal(err.retryAfterSeconds, 30 * 60)
      assert.deepEqual(
        { allowed: gate.status().allowed, reason: gate.status().reason },
        { allowed: false, reason: 'cooldown' },
      )

      clock.advance(29 * MINUTE)
      assert.equal(refusal(() => gate.begin()).reason, 'cooldown')
    })

    it('reports retryAfterSeconds accurately against the clock', () => {
      const { gate, clock } = newGate()
      gate.begin().fail()
      clock.advance(10 * MINUTE)
      assert.equal(gate.status().retryAfterSeconds, 20 * 60)
      assert.equal(refusal(() => gate.begin()).retryAfterSeconds, 20 * 60)
      clock.advance(19 * MINUTE + 30 * SECOND)
      assert.equal(gate.status().retryAfterSeconds, 30)
    })

    it('allows a login again once the cooldown has elapsed', () => {
      const { gate, clock } = newGate()
      gate.begin().fail()
      clock.advance(30 * MINUTE + 2 * SECOND)
      assert.equal(gate.status().allowed, true)
      assert.doesNotThrow(() => gate.begin())
    })

    it('a second failure restarts the cooldown from the new failure', () => {
      const { gate, clock } = newGate()
      gate.begin().fail()
      clock.advance(31 * MINUTE)
      gate.begin().fail()
      clock.advance(10 * MINUTE)
      assert.equal(gate.status().retryAfterSeconds, 20 * 60)
    })

    it('honours a custom cooldown', () => {
      const clock = fakeClock()
      const gate = new LoginGate({ dataDir: makeTempDir(), now: clock.now, cooldownMs: 5 * MINUTE })
      gate.begin().fail()
      assert.equal(gate.status().retryAfterSeconds, 5 * 60)
      clock.advance(5 * MINUTE + 2 * SECOND)
      assert.equal(gate.status().allowed, true)
    })
  })

  describe('an attempt that never settles counts as failed', () => {
    it('refuses with cooldown after begin() with no succeed/fail (crash mid-login)', () => {
      const dataDir = makeTempDir()
      const clock = fakeClock()
      new LoginGate({ dataDir, now: clock.now }).begin() // process "dies" here

      const afterRestart = new LoginGate({ dataDir, now: clock.now })
      const err = refusal(() => afterRestart.begin())
      assert.equal(err.reason, 'cooldown')
    })
  })

  describe('a successful login', () => {
    it('does not trigger the cooldown', () => {
      const { gate } = newGate()
      gate.begin().succeed()
      assert.equal(gate.status().allowed, true)
      assert.doesNotThrow(() => gate.begin())
    })

    it('still counts toward the cap of two logins per window', () => {
      const { gate, clock } = newGate()
      gate.begin().succeed()
      clock.advance(1 * MINUTE)
      gate.begin().succeed()
      clock.advance(1 * MINUTE)

      const err = refusal(() => gate.begin())
      assert.equal(err.reason, 'rate_limited')
      // The oldest attempt happened 2 minutes ago; it leaves the 30 minute window in 28 minutes.
      assert.equal(err.retryAfterSeconds, 28 * 60)
      assert.deepEqual(
        { allowed: gate.status().allowed, reason: gate.status().reason },
        { allowed: false, reason: 'rate_limited' },
      )
    })

    it('allows another login once the oldest attempt leaves the window', () => {
      const { gate, clock } = newGate()
      gate.begin().succeed()
      clock.advance(1 * MINUTE)
      gate.begin().succeed()
      clock.advance(30 * MINUTE) // the first attempt is now 31 minutes old
      assert.equal(gate.status().allowed, true)
      assert.doesNotThrow(() => gate.begin())
    })

    it('honours a custom cap', () => {
      const clock = fakeClock()
      const gate = new LoginGate({ dataDir: makeTempDir(), now: clock.now, maxAttemptsPerWindow: 1 })
      gate.begin().succeed()
      assert.equal(refusal(() => gate.begin()).reason, 'rate_limited')
    })
  })

  describe('concurrency', () => {
    it('refuses a second begin() while one is in flight', () => {
      const { gate } = newGate()
      const ticket = gate.begin()
      const err = refusal(() => gate.begin())
      assert.equal(err.reason, 'in_flight')
      assert.equal(gate.status().reason, 'in_flight')
      ticket.succeed()
      assert.doesNotThrow(() => gate.begin())
    })

    it('lets exactly one of N concurrent callers log in', async () => {
      const { gate } = newGate()
      const results: Array<'ticket' | 'refused'> = []
      const callers = Array.from({ length: 8 }, async () => {
        await Promise.resolve()
        try {
          gate.begin()
          results.push('ticket')
        } catch (err) {
          assert.ok(err instanceof LoginRefusedError)
          results.push('refused')
        }
      })
      for (const caller of callers) await caller
      assert.equal(results.filter((o) => o === 'ticket').length, 1)
      assert.equal(results.filter((o) => o === 'refused').length, 7)
    })
  })

  describe('abandon()', () => {
    it('forgets an attempt that never reached the controller: no cooldown, no cap usage', () => {
      const { gate } = newGate()
      gate.begin().abandon()
      gate.begin().abandon()
      gate.begin().abandon()
      assert.equal(gate.status().allowed, true)
      // Abandoned attempts left the budget intact: two real logins are still allowed.
      gate.begin().succeed()
      assert.doesNotThrow(() => gate.begin())
    })

    it('frees the in-flight slot', () => {
      const { gate } = newGate()
      gate.begin().abandon()
      assert.doesNotThrow(() => gate.begin())
    })

    it('survives a restart (the abandoned attempt is not resurrected from disk)', () => {
      const dataDir = makeTempDir()
      const clock = fakeClock()
      new LoginGate({ dataDir, now: clock.now }).begin().abandon()
      const afterRestart = new LoginGate({ dataDir, now: clock.now })
      assert.equal(afterRestart.status().allowed, true)
    })
  })

  describe('persistence across a container restart', () => {
    it('writes login-state.json into dataDir', () => {
      const dataDir = makeTempDir()
      new LoginGate({ dataDir, now: fakeClock().now }).begin().fail()
      assert.ok(existsSync(join(dataDir, 'login-state.json')))
    })

    it('creates dataDir if it does not exist yet', () => {
      const dataDir = join(makeTempDir(), 'nested', 'data')
      assert.doesNotThrow(() => new LoginGate({ dataDir, now: fakeClock().now }).begin().fail())
      assert.ok(existsSync(join(dataDir, 'login-state.json')))
    })

    it('still refuses after a failure', () => {
      const dataDir = makeTempDir()
      const clock = fakeClock()
      new LoginGate({ dataDir, now: clock.now }).begin().fail()
      clock.advance(10 * MINUTE)

      const restarted = new LoginGate({ dataDir, now: clock.now })
      const err = refusal(() => restarted.begin())
      assert.equal(err.reason, 'cooldown')
      assert.equal(err.retryAfterSeconds, 20 * 60)
    })

    it('still enforces the cap', () => {
      const dataDir = makeTempDir()
      const clock = fakeClock()
      const first = new LoginGate({ dataDir, now: clock.now })
      first.begin().succeed()
      clock.advance(1 * MINUTE)
      first.begin().succeed()

      const restarted = new LoginGate({ dataDir, now: clock.now })
      assert.equal(refusal(() => restarted.begin()).reason, 'rate_limited')
    })

    it('does not carry a stale failure past its cooldown', () => {
      const dataDir = makeTempDir()
      const clock = fakeClock()
      new LoginGate({ dataDir, now: clock.now }).begin().fail()
      clock.advance(31 * MINUTE)
      assert.equal(new LoginGate({ dataDir, now: clock.now }).status().allowed, true)
    })

    it('records an in-flight attempt immediately so a crash counts as a failure', () => {
      const dataDir = makeTempDir()
      const clock = fakeClock()
      const gate = new LoginGate({ dataDir, now: clock.now })
      gate.begin()
      // A different process reading the same dataDir while the first attempt is still unsettled must be refused.
      const other = new LoginGate({ dataDir, now: clock.now })
      assert.equal(other.status().allowed, false)
    })
  })
})
