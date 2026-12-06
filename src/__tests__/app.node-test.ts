// startApp is the testable `main`. The Protect boundary is a mock source; publishing is a spy so nothing touches the
// network. The one rule above all: Protect trouble never crashes the process.

import { after, afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Characteristic, Service } from '@homebridge/hap-nodejs'
import type { Accessory } from '@homebridge/hap-nodejs'
import { startApp } from '../app.ts'
import type { App } from '../app.ts'
import type { PublishFn } from '../hap/bridge.ts'
import type { HealthReport } from '../health.ts'
import type { Config } from '../config.ts'
import {
  authFailedError,
  cleanupTempDirs,
  cooldownError,
  isServiceCommunicationFailure,
  loftG3Instant,
  g5Pro,
  makeConfig,
  mockRunner,
  mockSource,
  sleep,
  unreachableError,
  waitFor,
} from './helpers.ts'
import type { MockSource } from './helpers.ts'

after(cleanupTempDirs)

const RETRY_MS = 25

const apps: App[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {})
})

function publishSpy() {
  const calls: Config[] = []
  const publish: PublishFn = async (_bridge, cfg) => {
    calls.push(cfg)
  }
  return { publish, calls }
}

async function launch(opts: {
  source: MockSource
  config?: Config
  publish?: PublishFn
  retryDelayMs?: number
}): Promise<App> {
  const app = await startApp({
    config: opts.config ?? makeConfig(),
    source: opts.source,
    runner: mockRunner(),
    publish: opts.publish ?? (async () => {}),
    retryDelayMs: opts.retryDelayMs ?? RETRY_MS,
  })
  apps.push(app)
  return app
}

async function healthOver(app: App): Promise<HealthReport> {
  const res = await fetch(`http://127.0.0.1:${app.healthPort}/health`)
  assert.equal(res.status, 200)
  return (await res.json()) as HealthReport
}

function readStreamingStatus(accessory: Accessory): Promise<unknown> {
  return accessory
    .getService(Service.CameraRTPStreamManagement)!
    .getCharacteristic(Characteristic.StreamingStatus)
    .handleGetRequest()
}

describe('startApp', () => {
  describe('happy path', () => {
    it('exposes the cameras, reports ok health and publishes the bridge once', async () => {
      const spy = publishSpy()
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant] } })
      const app = await launch({ source, publish: spy.publish })

      const report = app.report()
      assert.equal(report.accessories, 1)
      assert.equal(report.status, 'ok')
      assert.equal(report.protect.state, 'ok')
      assert.equal(report.activeStreams, 0)
      assert.equal(report.hap.paired, false)
      assert.equal(spy.calls.length, 1)
      assert.deepEqual(
        app.bridge.cameraAccessories().map((a) => a.displayName),
        ['Loft'],
      )
    })

    it('serves the same report over HTTP on the health port', async () => {
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant, g5Pro] } })
      const app = await launch({ source })
      assert.ok(app.healthPort > 0, 'health port 0 resolves to the bound port')

      const report = await healthOver(app)
      assert.equal(report.status, 'ok')
      assert.equal(report.accessories, 2)
      assert.equal(report.protect.state, 'ok')
    })

    it('honours the camera allowlist from the config file', async () => {
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant, g5Pro] } })
      const config = makeConfig({ file: { enabledDevices: ['Loft'] } })
      const app = await launch({ source, config })
      assert.equal(app.report().accessories, 1)
    })

    it('writes a camera cache into the data dir', async () => {
      const config = makeConfig()
      await launch({ source: mockSource({ bootstrap: { cameras: [loftG3Instant] } }), config })
      assert.ok(existsSync(join(config.dataDir, 'cameras.json')))
    })

    it('reports the configured HAP port', async () => {
      const config = makeConfig({ env: { HOMEKIT_PORT: '51999' } })
      const app = await launch({ source: mockSource({ bootstrap: { cameras: [] } }), config })
      assert.equal(app.report().hap.port, 51999)
    })
  })

  describe('Protect is down at startup, no cache', () => {
    it('still starts, reports unreachable, exposes nothing and does not publish', async () => {
      const spy = publishSpy()
      const source = mockSource({ bootstrap: unreachableError() })
      const app = await launch({ source, publish: spy.publish })

      const report = await healthOver(app)
      assert.equal(report.protect.state, 'unreachable')
      assert.equal(report.status, 'degraded')
      assert.equal(report.accessories, 0)
      assert.equal(spy.calls.length, 0)
    })

    it('survives a bootstrap that fails with an unexpected error', async () => {
      const spy = publishSpy()
      const source = mockSource({ bootstrap: new Error('socket hang up') })
      const app = await launch({ source, publish: spy.publish })
      assert.equal(app.report().accessories, 0)
      assert.equal(app.report().status, 'degraded')
      assert.equal(spy.calls.length, 0)
    })

    it('reports auth_failed', async () => {
      const app = await launch({ source: mockSource({ bootstrap: authFailedError() }) })
      assert.equal(app.report().protect.state, 'auth_failed')
      assert.equal(app.report().status, 'degraded')
    })

    it('reports a login cooldown with the seconds remaining', async () => {
      const source = mockSource({ bootstrap: cooldownError(900) })
      const app = await launch({ source, retryDelayMs: 60_000 })
      const report = await healthOver(app)
      assert.equal(report.protect.state, 'cooldown')
      assert.ok(report.protect.cooldownSeconds > 0 && report.protect.cooldownSeconds <= 900)
      assert.equal(report.status, 'degraded')
    })

    it('retries on its own and brings the cameras up once Protect recovers', async () => {
      const spy = publishSpy()
      const source = mockSource({ bootstrap: unreachableError() })
      const app = await launch({ source, publish: spy.publish })
      assert.equal(app.report().accessories, 0)

      source.setBootstrap({ cameras: [loftG3Instant] })
      await waitFor(() => app.report().accessories === 1, { what: 'cameras to appear after recovery' })

      assert.equal(app.report().protect.state, 'ok')
      assert.equal(app.report().status, 'ok')
      assert.equal(spy.calls.length, 1, 'published once, after the first successful bootstrap')
      assert.ok(source.bootstrapCalls >= 2)
    })

    it('keeps retrying while Protect stays down', async () => {
      const source = mockSource({ bootstrap: unreachableError() })
      await launch({ source })
      await waitFor(() => source.bootstrapCalls >= 3, { what: 'repeated bootstrap attempts' })
    })
  })

  describe('Protect is down at startup, with a cache from an earlier run', () => {
    it('publishes faulted accessories so Home shows "No Response" instead of dropping them', async () => {
      const config = makeConfig()

      // First run: Protect is healthy, which leaves a cache behind.
      const firstApp = await launch({
        source: mockSource({ bootstrap: { cameras: [loftG3Instant, g5Pro] } }),
        config,
      })
      assert.equal(firstApp.report().accessories, 2)
      await firstApp.stop()

      // Second run: same data dir, Protect unreachable.
      const spy = publishSpy()
      const downSource = mockSource({ bootstrap: unreachableError() })
      const app = await launch({ source: downSource, config, publish: spy.publish })

      const report = app.report()
      assert.equal(report.accessories, 2)
      assert.equal(report.protect.state, 'unreachable')
      assert.equal(report.status, 'degraded')
      assert.equal(spy.calls.length, 1, 'bridge is published even though Protect is down')
      for (const accessory of app.bridge.cameraAccessories()) {
        await assert.rejects(readStreamingStatus(accessory), isServiceCommunicationFailure)
      }
    })

    it('un-faults the cached accessories, without republishing, once Protect recovers', async () => {
      const config = makeConfig()
      const first = await launch({ source: mockSource({ bootstrap: { cameras: [loftG3Instant] } }), config })
      await first.stop()

      const spy = publishSpy()
      const source = mockSource({ bootstrap: unreachableError() })
      const app = await launch({ source, config, publish: spy.publish })
      assert.equal(app.report().accessories, 1)

      source.setBootstrap({ cameras: [loftG3Instant] })
      await waitFor(() => app.report().protect.state === 'ok', { what: 'recovery' })

      assert.equal(app.report().accessories, 1, 'no duplicate accessory after recovery')
      assert.equal(spy.calls.length, 1, 'no second publish')
      await assert.doesNotReject(readStreamingStatus(app.bridge.cameraAccessories()[0]!))
    })
  })

  describe('while running', () => {
    it('applies a camera rename from Protect without changing the accessory identity', async () => {
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant] } })
      const app = await launch({ source })
      const uuid = app.bridge.cameraAccessories()[0]!.UUID

      source.emitUpdate({ kind: 'camera', camera: { ...loftG3Instant, name: 'Den' } })
      await sleep(20)

      assert.equal(app.report().accessories, 1)
      const [accessory] = app.bridge.cameraAccessories()
      assert.equal(accessory!.displayName, 'Den')
      assert.equal(accessory!.UUID, uuid)
    })

    it('faults the cameras when Protect goes away and clears the fault when it returns', async () => {
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant] } })
      const app = await launch({ source })
      const [accessory] = app.bridge.cameraAccessories()
      await assert.doesNotReject(readStreamingStatus(accessory!))

      source.emitStatus({ state: 'unreachable', cooldownSeconds: 0 })
      await sleep(20)
      await assert.rejects(readStreamingStatus(accessory!), isServiceCommunicationFailure)
      assert.equal(app.report().protect.state, 'unreachable')
      assert.equal(app.report().status, 'degraded')

      source.emitStatus({ state: 'ok', cooldownSeconds: 0 })
      await sleep(20)
      await assert.doesNotReject(readStreamingStatus(accessory!))
      assert.equal(app.report().status, 'ok')
    })

    it('only reports ok when Protect is ok', async () => {
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant] } })
      const app = await launch({ source })
      for (const state of ['cooldown', 'auth_failed', 'unreachable', 'connecting'] as const) {
        source.emitStatus({ state, cooldownSeconds: state === 'cooldown' ? 300 : 0 })
        await sleep(20)
        assert.equal(app.report().status, 'degraded', state)
        assert.equal(app.report().protect.state, state)
      }
    })
  })

  describe('stop', () => {
    it('unpublishes cleanly, closes the source and the health server', async () => {
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant] } })
      const app = await launch({ source })
      const port = app.healthPort
      await app.stop()

      assert.equal(source.closeCalls, 1)
      await assert.rejects(fetch(`http://127.0.0.1:${port}/health`))
    })

    it('cancels the bootstrap retry loop', async () => {
      const source = mockSource({ bootstrap: unreachableError() })
      const app = await launch({ source })
      await waitFor(() => source.bootstrapCalls >= 2)
      await app.stop()

      const settled = source.bootstrapCalls
      await sleep(RETRY_MS * 6)
      assert.equal(source.bootstrapCalls, settled, 'no further attempts after stop()')
    })

    it('can be called more than once', async () => {
      const app = await launch({ source: mockSource({ bootstrap: { cameras: [loftG3Instant] } }) })
      await app.stop()
      await assert.doesNotReject(app.stop())
    })

    it('does not leave a camera update handler behind', async () => {
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant] } })
      const app = await launch({ source })
      await app.stop()
      assert.doesNotThrow(() => {
        source.emitUpdate({ kind: 'camera', camera: { ...loftG3Instant, name: 'Ghost' } })
        source.emitStatus({ state: 'unreachable', cooldownSeconds: 0 })
      })
    })
  })
})
