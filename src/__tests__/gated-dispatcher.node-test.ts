// The gated dispatcher is the choke point that catches EVERY login the unifi-protect library makes, including its own
// automatic re-login after a 401. Tested end to end with a real undici Agent against a real local HTTP server.

import { after, afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Agent, request } from 'undici'
import type { Dispatcher } from 'undici'
import { createGatedAgent, loginGateInterceptor } from '../protect/gated-dispatcher.ts'
import { LoginGate, LoginRefusedError } from '../protect/login-gate.ts'
import { cleanupTempDirs, fakeClock, makeTempDir } from './helpers.ts'

after(cleanupTempDirs)

interface TestServer {
  url: string
  port: number
  hits: Array<{ method: string; path: string }>
  loginStatus: number
  close(): Promise<void>
}

async function startServer(): Promise<TestServer> {
  const state: TestServer = {
    url: '',
    port: 0,
    hits: [],
    loginStatus: 200,
    close: async () => {},
  }
  const server: Server = createServer((req, res) => {
    state.hits.push({ method: req.method ?? '', path: req.url ?? '' })
    req.resume()
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/auth/login') {
        res.writeHead(state.loginStatus, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: state.loginStatus < 300 }))
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ cameras: [] }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.port = (server.address() as AddressInfo).port
  state.url = `http://127.0.0.1:${state.port}`
  state.close = async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return state
}

/** A port that nothing is listening on, to provoke ECONNREFUSED. */
async function deadPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

function loginHits(server: TestServer): number {
  return server.hits.filter((h) => h.method === 'POST' && h.path === '/api/auth/login').length
}

function refusalIn(err: unknown): LoginRefusedError | undefined {
  let cur: unknown = err
  for (let i = 0; i < 5 && cur; i++) {
    if (cur instanceof LoginRefusedError) return cur
    cur = (cur as { cause?: unknown }).cause
  }
  return undefined
}

describe('loginGateInterceptor', () => {
  let server: TestServer
  let dispatcher: Dispatcher
  let clock: ReturnType<typeof fakeClock>
  let gate: LoginGate

  beforeEach(async () => {
    server = await startServer()
    clock = fakeClock()
    gate = new LoginGate({ dataDir: makeTempDir(), now: clock.now })
    dispatcher = new Agent().compose(loginGateInterceptor(gate))
  })

  afterEach(async () => {
    await dispatcher.close()
    await server.close()
  })

  async function login(): Promise<number> {
    const res = await request(`${server.url}/api/auth/login`, {
      method: 'POST',
      dispatcher,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'u', password: 'p' }),
    })
    await res.body.text()
    return res.statusCode
  }

  async function get(path: string): Promise<number> {
    const res = await request(`${server.url}${path}`, { method: 'GET', dispatcher })
    await res.body.text()
    return res.statusCode
  }

  it('lets a login through and records it as a success (no cooldown)', async () => {
    server.loginStatus = 200
    assert.equal(await login(), 200)
    assert.equal(loginHits(server), 1)
    assert.equal(gate.status().allowed, true)
  })

  it('counts a successful login toward the cap: the third login is refused without reaching the server', async () => {
    assert.equal(await login(), 200)
    clock.advance(60_000)
    assert.equal(await login(), 200)
    clock.advance(60_000)

    await assert.rejects(login(), (err) => refusalIn(err)?.reason === 'rate_limited')
    assert.equal(loginHits(server), 2)
  })

  it('treats a 401 login as a failure and refuses the immediate retry without reaching the server', async () => {
    server.loginStatus = 401
    assert.equal(await login(), 401)
    assert.equal(loginHits(server), 1)

    // This is exactly what unifi-protect's automatic re-login would do next.
    await assert.rejects(login(), (err) => {
      const refused = refusalIn(err)
      return refused?.reason === 'cooldown' && refused.retryAfterSeconds > 0
    })
    assert.equal(loginHits(server), 1, 'the refused login must never reach the controller')
  })

  it('treats a 500 login as a failure', async () => {
    server.loginStatus = 500
    assert.equal(await login(), 500)
    await assert.rejects(login(), (err) => refusalIn(err)?.reason === 'cooldown')
    assert.equal(loginHits(server), 1)
  })

  it('treats a 429 login as a failure', async () => {
    server.loginStatus = 429
    assert.equal(await login(), 429)
    assert.equal(gate.status().allowed, false)
  })

  it('allows a login again after the cooldown elapses', async () => {
    server.loginStatus = 401
    await login()
    clock.advance(31 * 60_000)
    server.loginStatus = 200
    assert.equal(await login(), 200)
    assert.equal(loginHits(server), 2)
  })

  it('refuses a login that arrives while another is still in flight', async () => {
    gate.begin() // simulates a login whose response has not come back yet
    await assert.rejects(login(), (err) => refusalIn(err)?.reason === 'in_flight')
    assert.equal(loginHits(server), 0)
  })

  it('forgets a login that could not connect at all (nothing reached the controller)', async () => {
    const port = await deadPort()
    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        request(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', dispatcher, body: '{}' }),
        (err) => refusalIn(err) === undefined,
      )
    }
    // Three connection failures neither tripped the cooldown nor used up the login budget.
    assert.equal(gate.status().allowed, true)
    server.loginStatus = 200
    assert.equal(await login(), 200)
    clock.advance(60_000)
    assert.equal(await login(), 200)
  })

  it('never touches the gate for non-login requests, even during a cooldown', async () => {
    gate.begin().fail()
    const before = gate.status()
    assert.equal(before.allowed, false)

    assert.equal(await get('/proxy/protect/api/bootstrap'), 200)
    assert.equal(await get('/proxy/protect/api/cameras/abc/snapshot'), 200)
    const logout = await request(`${server.url}/api/auth/logout`, { method: 'POST', dispatcher, body: '{}' })
    await logout.body.text()
    assert.equal(logout.statusCode, 200)

    assert.equal(server.hits.length, 3)
    assert.deepEqual(gate.status(), before)
  })

  it('does not treat GET /api/auth/login as a login attempt', async () => {
    gate.begin().fail()
    assert.equal(await get('/api/auth/login'), 200)
  })

  it('does not record non-login traffic as attempts (the budget of two logins stays intact)', async () => {
    for (let i = 0; i < 5; i++) await get('/proxy/protect/api/bootstrap')
    assert.equal(await login(), 200)
    clock.advance(60_000)
    assert.equal(await login(), 200)
  })
})

describe('createGatedAgent', () => {
  it('produces a ready-to-use dispatcher with the same gating behaviour', async () => {
    const server = await startServer()
    const gate = new LoginGate({ dataDir: makeTempDir(), now: fakeClock().now })
    const agent = createGatedAgent(gate)
    try {
      server.loginStatus = 401
      const first = await request(`${server.url}/api/auth/login`, { method: 'POST', dispatcher: agent, body: '{}' })
      await first.body.text()
      assert.equal(first.statusCode, 401)

      await assert.rejects(
        request(`${server.url}/api/auth/login`, { method: 'POST', dispatcher: agent, body: '{}' }),
        (err) => refusalIn(err)?.reason === 'cooldown',
      )
      assert.equal(loginHits(server), 1)

      const bootstrap = await request(`${server.url}/proxy/protect/api/bootstrap`, { dispatcher: agent })
      await bootstrap.body.text()
      assert.equal(bootstrap.statusCode, 200)
    } finally {
      await agent.close()
      await server.close()
    }
  })
})
