import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHealthServer } from '../health.ts'
import type { HealthReport } from '../health.ts'

function report(overrides: Partial<HealthReport> = {}): HealthReport {
  return {
    status: 'ok',
    protect: { state: 'ok', cooldownSeconds: 0 },
    hap: { paired: true, port: 51830 },
    accessories: 3,
    accessoriesNotResponding: 0,
    activeStreams: 1,
    ...overrides,
  }
}

describe('createHealthServer', () => {
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
  })

  async function start(getReport: () => HealthReport) {
    const server = createHealthServer(getReport)
    const port = await server.listen(0, '127.0.0.1')
    closers.push(() => server.close())
    return { server, port, url: `http://127.0.0.1:${port}` }
  }

  it('binds an ephemeral port when asked for port 0 and returns the real one', async () => {
    const { port } = await start(() => report())
    assert.ok(Number.isInteger(port) && port > 0)
  })

  it('serves the report as JSON on GET /health', async () => {
    const expected = report({ accessories: 7 })
    const { url } = await start(() => expected)
    const res = await fetch(`${url}/health`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /application\/json/)
    assert.deepEqual(await res.json(), expected)
  })

  it('computes the report on every request', async () => {
    let calls = 0
    const { url } = await start(() => report({ activeStreams: ++calls }))
    const first = (await (await fetch(`${url}/health`)).json()) as HealthReport
    const second = (await (await fetch(`${url}/health`)).json()) as HealthReport
    assert.equal(first.activeStreams, 1)
    assert.equal(second.activeStreams, 2)
  })

  it('reflects a degraded Protect connection', async () => {
    const degraded = report({
      status: 'degraded',
      protect: { state: 'cooldown', cooldownSeconds: 840 },
    })
    const { url } = await start(() => degraded)
    const body = (await (await fetch(`${url}/health`)).json()) as HealthReport
    assert.equal(body.status, 'degraded')
    assert.deepEqual(body.protect, { state: 'cooldown', cooldownSeconds: 840 })
  })

  it('answers 404 for any other path', async () => {
    const { url } = await start(() => report())
    for (const path of ['/', '/healthz', '/health/extra', '/metrics']) {
      const res = await fetch(`${url}${path}`)
      assert.equal(res.status, 404, path)
      await res.arrayBuffer()
    }
  })

  it('rejects non-GET methods on /health', async () => {
    const { url } = await start(() => report())
    const res = await fetch(`${url}/health`, { method: 'POST', body: '{}' })
    assert.ok(res.status === 405 || res.status === 404, `got ${res.status}`)
    await res.arrayBuffer()
  })

  it('keeps serving after a request for a bad path', async () => {
    const { url } = await start(() => report())
    await (await fetch(`${url}/nope`)).arrayBuffer()
    assert.equal((await fetch(`${url}/health`)).status, 200)
  })

  it('stops accepting connections after close()', async () => {
    const server = createHealthServer(() => report())
    const port = await server.listen(0, '127.0.0.1')
    await server.close()
    await assert.rejects(fetch(`http://127.0.0.1:${port}/health`))
  })
})
