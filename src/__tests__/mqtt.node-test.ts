// The MQTT status publisher. Boundary: a fake MQTT client (the real `mqtt` package is never touched).
// Rule above all: a missing broker must never affect HomeKit.

import { after, afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { startApp } from '../app.ts'
import type { App } from '../app.ts'
import type { HealthReport } from '../health.ts'
import { startStatusPublisher, STATUS_TOPIC } from '../mqtt.ts'
import type { MqttClientLike, StatusPublisher } from '../mqtt.ts'
import { cleanupTempDirs, loftG3Instant, makeBootstrap, makeConfig, mockRunner, mockSource, sleep, unreachableError, waitFor } from './helpers.ts'

after(cleanupTempDirs)

interface Sent {
  topic: string
  payload: string
  retain: boolean
}

class FakeMqtt implements MqttClientLike {
  connected = false
  sent: Sent[] = []
  ended = false
  #listeners: { connect: Array<() => void>; error: Array<(e: Error) => void> } = { connect: [], error: [] }

  publish(topic: string, payload: string, opts: { retain: boolean }): void {
    this.sent.push({ topic, payload, retain: opts.retain })
  }
  on(event: 'connect' | 'error', listener: (() => void) | ((e: Error) => void)): void {
    ;(this.#listeners[event] as Array<typeof listener>).push(listener)
  }
  end(_force?: boolean, cb?: () => void): void {
    this.ended = true
    cb?.()
  }
  connect(): void {
    this.connected = true
    for (const l of this.#listeners.connect) l()
  }
  fail(err: Error): void {
    for (const l of this.#listeners.error) l(err)
  }
}

function report(overrides: Partial<HealthReport> = {}): HealthReport {
  return {
    status: 'ok',
    protect: { state: 'ok', cooldownSeconds: 0 },
    hap: { paired: true, port: 51830 },
    accessories: 13,
    accessoriesNotResponding: 0,
    activeStreams: 0,
    ...overrides,
  }
}

const publishers: StatusPublisher[] = []
const apps: App[] = []
afterEach(async () => {
  for (const p of publishers.splice(0)) await p.close()
  for (const a of apps.splice(0)) await a.stop().catch(() => {})
})

function start(client: FakeMqtt, getReport: () => HealthReport, heartbeatMs = 60_000) {
  const publisher = startStatusPublisher({ url: 'mqtt://x', getReport, connect: () => client, checkMs: 10, heartbeatMs })
  publishers.push(publisher)
  return publisher
}

describe('startStatusPublisher', () => {
  it('publishes the report retained on the status topic as soon as the broker connects', async () => {
    const client = new FakeMqtt()
    start(client, () => report({ accessoriesNotResponding: 2 }))
    client.connect()
    assert.equal(client.sent.length, 1)
    assert.equal(client.sent[0]!.topic, STATUS_TOPIC)
    assert.equal(STATUS_TOPIC, 'home/homekit/protect/status')
    assert.equal(client.sent[0]!.retain, true)
    assert.deepEqual(JSON.parse(client.sent[0]!.payload), report({ accessoriesNotResponding: 2 }))
  })

  it('publishes again when the report changes, and not when it has not', async () => {
    const client = new FakeMqtt()
    let current = report()
    start(client, () => current)
    client.connect()
    await sleep(60)
    assert.equal(client.sent.length, 1, 'unchanged report is not re-sent before the heartbeat')
    current = report({ status: 'degraded', protect: { state: 'cooldown', cooldownSeconds: 900 } })
    await waitFor(() => client.sent.length === 2, { what: 'publish on change' })
    assert.equal(JSON.parse(client.sent[1]!.payload).protect.state, 'cooldown')
  })

  it('re-publishes an unchanged report on the heartbeat interval', async () => {
    const client = new FakeMqtt()
    start(client, () => report(), 40)
    client.connect()
    await waitFor(() => client.sent.length >= 2, { what: 'heartbeat publish' })
  })

  it('tolerates an absent broker: errors are swallowed and nothing is published', async () => {
    const client = new FakeMqtt()
    start(client, () => report())
    client.fail(new Error('ECONNREFUSED'))
    client.fail(new Error('ECONNREFUSED'))
    await sleep(40)
    assert.equal(client.sent.length, 0)
  })

  it('survives a client that cannot even be created', async () => {
    const publisher = startStatusPublisher({
      url: 'mqtt://x',
      getReport: () => report(),
      connect: () => {
        throw new Error('bad url')
      },
    })
    publishers.push(publisher)
    await publisher.close()
  })

  it('closes the client on close()', async () => {
    const client = new FakeMqtt()
    const publisher = start(client, () => report())
    await publisher.close()
    assert.equal(client.ended, true)
  })
})

describe('startApp with MQTT configured', () => {
  it('publishes its health report, including accessoriesNotResponding', async () => {
    const client = new FakeMqtt()
    const config = makeConfig({ env: { HOMEKIT_MQTT_PASSWORD: 'pw' } })
    assert.match(config.mqttUrl ?? '', /^mqtt:\/\/homekit:pw@127\.0\.0\.1:1883$/)
    const app = await startApp({
      config,
      source: mockSource({ bootstrap: makeBootstrap([loftG3Instant]) }),
      runner: mockRunner(),
      publish: async () => {},
      mqttConnect: () => client,
    })
    apps.push(app)
    client.connect()
    const body = JSON.parse(client.sent[0]!.payload) as HealthReport
    assert.equal(body.accessories, 1)
    assert.equal(body.accessoriesNotResponding, 0)
  })

  it('counts accessories as not responding while Protect is unreachable, and stays up', async () => {
    const config = makeConfig()
    const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
    const app = await startApp({ config, source, runner: mockRunner(), publish: async () => {}, retryDelayMs: 60_000 })
    apps.push(app)
    assert.equal(app.report().accessoriesNotResponding, 0)
    source.setBootstrap(unreachableError())
    source.emitStatus({ state: 'unreachable', cooldownSeconds: 0 })
    assert.equal(app.report().accessoriesNotResponding, 1)
  })

  it('does not start a publisher when no MQTT password is configured', () => {
    assert.equal(makeConfig().mqttUrl, undefined)
  })
})
