// startApp is the testable `main`. The Protect boundary is a mock source; publishing is a spy so nothing touches the
// network. The one rule above all: Protect trouble never crashes the process.

import { after, afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
  chimeFixture,
  cleanupTempDirs,
  cooldownError,
  doorbellMessageFixtures,
  frontDoorG4Doorbell,
  isServiceCommunicationFailure,
  loftG3Instant,
  g5Pro,
  makeConfig,
  makeBootstrap,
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

function cachedCameras(config: Config): Array<Record<string, unknown>> {
  const parsed = JSON.parse(readFileSync(join(config.dataDir, 'cameras.json'), 'utf8')) as { cameras: Array<Record<string, unknown>> }
  return parsed.cameras
}

function motionRead(accessory: Accessory): Promise<unknown> {
  return accessory.services
    .find((s) => s.UUID === Service.MotionSensor.UUID && s.subtype === undefined)!
    .getCharacteristic(Characteristic.MotionDetected)
    .handleGetRequest()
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
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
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
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant, g5Pro]) })
      const app = await launch({ source })
      assert.ok(app.healthPort > 0, 'health port 0 resolves to the bound port')

      const report = await healthOver(app)
      assert.equal(report.status, 'ok')
      assert.equal(report.accessories, 2)
      assert.equal(report.protect.state, 'ok')
    })

    it('honours the camera allowlist from the config file', async () => {
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant, g5Pro]) })
      const config = makeConfig({ file: { enabledDevices: ['Loft'] } })
      const app = await launch({ source, config })
      assert.equal(app.report().accessories, 1)
    })

    it('writes a camera cache into the data dir', async () => {
      const config = makeConfig()
      await launch({ source: mockSource({ bootstrap: makeBootstrap([loftG3Instant]) }), config })
      assert.ok(existsSync(join(config.dataDir, 'cameras.json')))
    })

    it('reports the configured HAP port', async () => {
      const config = makeConfig({ env: { HOMEKIT_PORT: '51999' } })
      const app = await launch({ source: mockSource({ bootstrap: makeBootstrap([]) }), config })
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

      source.setBootstrap(makeBootstrap([loftG3Instant]))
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
        source: mockSource({ bootstrap: makeBootstrap([loftG3Instant, g5Pro]) }),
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
      const first = await launch({ source: mockSource({ bootstrap: makeBootstrap([loftG3Instant]) }), config })
      await first.stop()

      const spy = publishSpy()
      const source = mockSource({ bootstrap: unreachableError() })
      const app = await launch({ source, config, publish: spy.publish })
      assert.equal(app.report().accessories, 1)

      source.setBootstrap(makeBootstrap([loftG3Instant]))
      await waitFor(() => app.report().protect.state === 'ok', { what: 'recovery' })

      assert.equal(app.report().accessories, 1, 'no duplicate accessory after recovery')
      assert.equal(spy.calls.length, 1, 'no second publish')
      await assert.doesNotReject(readStreamingStatus(app.bridge.cameraAccessories()[0]!))
    })
  })

  describe('while running', () => {
    it('applies a camera rename from Protect without changing the accessory identity', async () => {
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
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
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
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
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
      const app = await launch({ source })
      for (const state of ['cooldown', 'auth_failed', 'unreachable', 'connecting'] as const) {
        source.emitStatus({ state, cooldownSeconds: state === 'cooldown' ? 300 : 0 })
        await sleep(20)
        assert.equal(app.report().status, 'degraded', state)
        assert.equal(app.report().protect.state, state)
      }
    })
  })

  describe('realtime updates', () => {
    it('adds a camera that Protect announces while running, without a restart', async () => {
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
      const spy = publishSpy()
      const app = await launch({ source, publish: spy.publish })

      source.emitUpdate({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })
      await waitFor(() => app.report().accessories === 2, { what: 'the new camera' })

      assert.deepEqual(app.bridge.cameraAccessories().map((a) => a.displayName).sort(), ['Front Door', 'Loft'])
      assert.equal(spy.calls.length, 1, 'no republish')
    })

    it('removes a camera that Protect says is gone', async () => {
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant, g5Pro]) })
      const app = await launch({ source })
      source.emitUpdate({ kind: 'cameraRemoved', cameraId: g5Pro.id })
      await waitFor(() => app.report().accessories === 1, { what: 'the camera to go' })
      assert.deepEqual(app.bridge.cameraAccessories().map((a) => a.displayName), ['Loft'])
    })

    it('reflects motion reported by Protect on the camera\'s HomeKit motion sensor', async () => {
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
      const app = await launch({ source })
      const [loft] = app.bridge.cameraAccessories()
      assert.equal(await motionRead(loft!), false)

      source.emitUpdate({ kind: 'motion', cameraId: loftG3Instant.id, detected: true, at: Date.now() })
      await waitFor(async () => (await motionRead(loft!)) === true, { what: 'the motion sensor to trigger' })
    })

    it('does not fall over on detections for cameras it has not heard of', async () => {
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
      const app = await launch({ source })
      assert.doesNotThrow(() => {
        source.emitUpdate({ kind: 'motion', cameraId: 'cam-nope', detected: true, at: Date.now() })
        source.emitUpdate({ kind: 'cameraRemoved', cameraId: 'cam-nope' })
      })
      assert.equal(app.report().accessories, 1)
    })

    it('rewrites the camera cache when a camera is added', async () => {
      const config = makeConfig()
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
      await launch({ source, config })

      source.emitUpdate({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })
      await waitFor(() => cachedCameras(config).length === 2, { what: 'the cache to list the new camera' })
      assert.deepEqual(cachedCameras(config).map((c) => c.id).sort(), [frontDoorG4Doorbell.id, loftG3Instant.id].sort())
    })

    it('rewrites the camera cache when a camera is renamed', async () => {
      const config = makeConfig()
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
      await launch({ source, config })

      source.emitUpdate({ kind: 'camera', camera: { ...loftG3Instant, name: 'Den' } })
      await waitFor(() => cachedCameras(config)[0]?.name === 'Den', { what: 'the cache to carry the new name' })
    })

    it('rewrites the camera cache when a camera is removed', async () => {
      const config = makeConfig()
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant, g5Pro]) })
      await launch({ source, config })

      source.emitUpdate({ kind: 'cameraRemoved', cameraId: g5Pro.id })
      await waitFor(() => cachedCameras(config).length === 1, { what: 'the cache to drop the camera' })
      assert.equal(cachedCameras(config)[0]!.id, loftG3Instant.id)
    })

    it('keeps cameras it does not expose in the cache', async () => {
      const config = makeConfig({ file: { enabledDevices: ['Loft'] } })
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant, g5Pro]) })
      const app = await launch({ source, config })

      source.emitUpdate({ kind: 'camera', camera: { ...loftG3Instant, name: 'Loft' } })
      source.emitUpdate({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })
      await sleep(30)
      assert.equal(app.report().accessories, 1, 'the allowlist still applies to cameras added later')
      assert.ok(cachedCameras(config).some((c) => c.id === g5Pro.id))
    })

    it('does not touch the camera cache for plain detections', async () => {
      const config = makeConfig()
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
      await launch({ source, config })
      const before = readFileSync(join(config.dataDir, 'cameras.json'), 'utf8')
      source.emitUpdate({ kind: 'motion', cameraId: loftG3Instant.id, detected: true, at: Date.now() })
      await sleep(30)
      assert.equal(readFileSync(join(config.dataDir, 'cameras.json'), 'utf8'), before)
    })
  })

  describe('a camera cache written by an older version', () => {
    it('is still readable: the newer camera fields default to "none"', async () => {
      const config = makeConfig()
      // W1 cache entries lack smartDetectTypes / hasTamperDetection / hasLuxCheck, and (pre-W3) isDoorbell / lcdMessage.
      const { smartDetectTypes: _s, hasTamperDetection: _t, hasLuxCheck: _l, isDoorbell: _d, lcdMessage: _m, ...legacyLoft } = loftG3Instant
      mkdirSync(config.dataDir, { recursive: true })
      writeFileSync(join(config.dataDir, 'cameras.json'), JSON.stringify({ cameras: [legacyLoft] }))

      const spy = publishSpy()
      const app = await launch({ source: mockSource({ bootstrap: unreachableError() }), config, publish: spy.publish })

      assert.equal(app.report().accessories, 1)
      assert.equal(spy.calls.length, 1)
      const [loft] = app.bridge.cameraAccessories()
      assert.equal(loft!.displayName, 'Loft')
      const motionSensors = loft!.services.filter((s) => s.UUID === Service.MotionSensor.UUID)
      assert.equal(motionSensors.length, 1, 'no smart-detect sensors without known smart-detect types')
      assert.ok(
        loft!.services.every((s) => !s.testCharacteristic(Characteristic.StatusTampered)),
        'no tamper status without tamper detection',
      )
      assert.ok(!loft!.services.some((s) => s.UUID === Service.LightSensor.UUID), 'no light sensor without lux support')
    })
  })

  describe('stop', () => {
    it('unpublishes cleanly, closes the source and the health server', async () => {
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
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
      const app = await launch({ source: mockSource({ bootstrap: makeBootstrap([loftG3Instant]) }) })
      await app.stop()
      await assert.doesNotReject(app.stop())
    })

    it('does not leave a camera update handler behind', async () => {
      const source = mockSource({ bootstrap: makeBootstrap([loftG3Instant]) })
      const app = await launch({ source })
      await app.stop()
      assert.doesNotThrow(() => {
        source.emitUpdate({ kind: 'camera', camera: { ...loftG3Instant, name: 'Ghost' } })
        source.emitStatus({ state: 'unreachable', cooldownSeconds: 0 })
      })
    })
  })

  describe('liveview scenes', () => {
    const away = { id: 'lv-away', name: 'Protect-Away', cameraIds: [loftG3Instant.id] }
    const garage = { id: 'lv-garage', name: 'Protect-Garage', cameraIds: [g5Pro.id] }
    const sceneNames = (app: App) => app.bridge.sceneAccessories().map((a) => a.displayName).sort()

    it('exposes scene accessories for the liveviews in the bootstrap', async () => {
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant, g5Pro], liveviews: [away, garage, { id: 'x', name: 'Default', cameraIds: [] }] } })
      const app = await launch({ source })
      assert.equal(app.bridge.sceneAccessories().length, 2)
      assert.ok(sceneNames(app).includes('Protect-Garage'))
    })

    it('exposes no scenes when the bootstrap has no liveviews', async () => {
      const app = await launch({ source: mockSource({ bootstrap: { cameras: [loftG3Instant] } }) })
      assert.equal(app.bridge.sceneAccessories().length, 0)
    })

    it('applies a liveview change from Protect while running, without a restart', async () => {
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant], liveviews: [away] } })
      const app = await launch({ source })
      assert.equal(app.bridge.sceneAccessories().length, 1)
      source.emitUpdate({ kind: 'liveviews', liveviews: [away, garage] })
      assert.equal(app.bridge.sceneAccessories().length, 2)
    })

    it('still shows the scenes after a restart while Protect is down', async () => {
      const config = makeConfig()
      const first = await launch({ source: mockSource({ bootstrap: { cameras: [loftG3Instant, g5Pro], liveviews: [away, garage] } }), config })
      await first.stop()

      const app = await launch({ source: mockSource({ bootstrap: unreachableError() }), config })
      assert.equal(app.report().protect.state, 'unreachable')
      assert.equal(app.bridge.sceneAccessories().length, 2)
      for (const accessory of app.bridge.sceneAccessories()) {
        const characteristic = (accessory.getService(Service.Switch) ?? accessory.getService(Service.SecuritySystem)!).getCharacteristic(
          accessory.getService(Service.Switch) ? Characteristic.On : Characteristic.SecuritySystemCurrentState,
        )
        await assert.rejects(characteristic.handleGetRequest(), isServiceCommunicationFailure)
      }
    })

    it('caches liveview changes that arrive while running', async () => {
      const config = makeConfig()
      const source = mockSource({ bootstrap: { cameras: [loftG3Instant, g5Pro], liveviews: [away] } })
      const first = await launch({ source, config })
      source.emitUpdate({ kind: 'liveviews', liveviews: [away, garage] })
      await first.stop()

      const app = await launch({ source: mockSource({ bootstrap: unreachableError() }), config })
      assert.equal(app.bridge.sceneAccessories().length, 2)
    })

    it('reads an older cache without liveviews as "no scenes"', async () => {
      const config = makeConfig()
      mkdirSync(config.dataDir, { recursive: true })
      writeFileSync(join(config.dataDir, 'cameras.json'), JSON.stringify({ cameras: [loftG3Instant] }))
      const app = await launch({ source: mockSource({ bootstrap: unreachableError() }), config })
      assert.equal(app.report().accessories, 1)
      assert.equal(app.bridge.sceneAccessories().length, 0)
    })

    it('recovers cleanly: scenes come from Protect once it is back, without duplicates', async () => {
      const config = makeConfig()
      const first = await launch({ source: mockSource({ bootstrap: { cameras: [loftG3Instant], liveviews: [away] } }), config })
      await first.stop()
      const source = mockSource({ bootstrap: unreachableError() })
      const app = await launch({ source, config })
      source.setBootstrap({ cameras: [loftG3Instant], liveviews: [away, { id: 'lv-g', name: 'Protect-Porch', cameraIds: [loftG3Instant.id] }] })
      await waitFor(() => app.report().protect.state === 'ok', { what: 'recovery' })
      assert.equal(app.bridge.sceneAccessories().length, 2)
    })
  })
})

describe('startApp: doorbells, chimes and doorbell messages (W3)', () => {
  const messageSwitches = (accessory: Accessory) =>
    accessory.services.filter((s) => s.UUID === Service.Switch.UUID && s.subtype?.startsWith('message:'))

  const withEverything = () =>
    mockSource({ bootstrap: makeBootstrap([frontDoorG4Doorbell, loftG3Instant], { chimes: [chimeFixture], doorbellMessages: doorbellMessageFixtures }) })

  const cacheFile = (config: Config) =>
    JSON.parse(readFileSync(join(config.dataDir, 'cameras.json'), 'utf8')) as {
      cameras: Array<Record<string, unknown>>
      chimes?: Array<Record<string, unknown>>
      doorbellMessages?: Array<Record<string, unknown>>
    }

  const chimeRead = (accessory: Accessory) =>
    accessory.getServiceById(Service.Lightbulb, 'volume')!.getCharacteristic(Characteristic.Brightness).handleGetRequest()

  describe('after a successful bootstrap', () => {
    it('exposes the chimes next to the cameras', async () => {
      const app = await launch({ source: withEverything() })
      assert.equal(app.bridge.cameraAccessories().length, 2)
      assert.deepEqual(app.bridge.chimeAccessories().map((a) => a.displayName), ['Doorbell Chime'])
    })

    it('gives the doorbell its message switches and its Doorbell service', async () => {
      const app = await launch({ source: withEverything() })
      const door = app.bridge.cameraAccessories().find((a) => a.displayName === 'Front Door')!
      assert.ok(door.getService(Service.Doorbell))
      assert.equal(messageSwitches(door).length, doorbellMessageFixtures.length)
      const loft = app.bridge.cameraAccessories().find((a) => a.displayName === 'Loft')!
      assert.equal(messageSwitches(loft).length, 0)
    })

    it('reads a chime volume straight away', async () => {
      const app = await launch({ source: withEverything() })
      assert.equal(await chimeRead(app.bridge.chimeAccessories()[0]!), chimeFixture.volume)
    })

    it('counts only cameras in /health accessories', async () => {
      const app = await launch({ source: withEverything() })
      assert.equal(app.report().accessories, 2)
      assert.equal((await healthOver(app)).accessories, 2)
    })

    it('routes a realtime ring to the doorbell', async () => {
      const source = withEverything()
      const app = await launch({ source })
      const door = app.bridge.cameraAccessories().find((a) => a.displayName === 'Front Door')!
      let presses = 0
      door.getService(Service.Doorbell)!.getCharacteristic(Characteristic.ProgrammableSwitchEvent).on('change', () => presses++)
      source.emitUpdate({ kind: 'ring', cameraId: frontDoorG4Doorbell.id, at: Date.now() })
      assert.equal(presses, 1)
    })

    it('routes realtime chime changes to the chime accessory', async () => {
      const source = withEverything()
      const app = await launch({ source })
      source.emitUpdate({ kind: 'chime', chime: { ...chimeFixture, volume: 15 } })
      assert.equal(await chimeRead(app.bridge.chimeAccessories()[0]!), 15)
    })

    it('shows chimes as "No Response" while Protect is unreachable, and recovers with it', async () => {
      const source = withEverything()
      const app = await launch({ source })
      source.emitStatus({ state: 'unreachable', cooldownSeconds: 0 })
      await assert.rejects(chimeRead(app.bridge.chimeAccessories()[0]!), isServiceCommunicationFailure)
      source.emitStatus({ state: 'ok', cooldownSeconds: 0 })
      assert.equal(await chimeRead(app.bridge.chimeAccessories()[0]!), chimeFixture.volume)
    })

    it('works with a controller that has no chimes and no doorbell messages', async () => {
      const app = await launch({ source: mockSource({ bootstrap: makeBootstrap([loftG3Instant]) }) })
      assert.equal(app.bridge.chimeAccessories().length, 0)
      assert.equal(app.report().accessories, 1)
    })
  })

  describe('the on-disk cache', () => {
    it('also stores the chimes and the doorbell messages', async () => {
      const config = makeConfig()
      await launch({ source: withEverything(), config })
      const cache = cacheFile(config)
      assert.deepEqual(cache.chimes?.map((c) => c.id), [chimeFixture.id])
      assert.deepEqual(
        cache.doorbellMessages?.map((m) => ({ type: m.type, text: m.text })),
        doorbellMessageFixtures,
      )
      assert.equal(cache.cameras.find((c) => c.id === frontDoorG4Doorbell.id)!.isDoorbell, true)
    })

    it('rewrites the cache when a chime is renamed', async () => {
      const config = makeConfig()
      const source = withEverything()
      await launch({ source, config })
      source.emitUpdate({ kind: 'chime', chime: { ...chimeFixture, name: 'Hallway Chime' } })
      await waitFor(() => cacheFile(config).chimes?.[0]?.name === 'Hallway Chime', { what: 'the cache to carry the new chime name' })
    })

    it('rewrites the cache when a chime is removed', async () => {
      const config = makeConfig()
      const source = withEverything()
      await launch({ source, config })
      source.emitUpdate({ kind: 'chimeRemoved', chimeId: chimeFixture.id })
      await waitFor(() => cacheFile(config).chimes?.length === 0, { what: 'the cache to drop the chime' })
    })

    it('republishes cached cameras, chimes and doorbell messages, all faulted, when restarted while Protect is down', async () => {
      const config = makeConfig()
      const first = await launch({ source: withEverything(), config })
      await first.stop()

      const spy = publishSpy()
      const app = await launch({ source: mockSource({ bootstrap: unreachableError() }), config, publish: spy.publish })
      assert.equal(spy.calls.length, 1)
      assert.equal(app.report().accessories, 2)
      assert.equal(app.bridge.chimeAccessories().length, 1)

      const door = app.bridge.cameraAccessories().find((a) => a.displayName === 'Front Door')!
      assert.ok(door.getService(Service.Doorbell), 'the cached camera is still a doorbell')
      assert.equal(messageSwitches(door).length, doorbellMessageFixtures.length)

      await assert.rejects(readStreamingStatus(door), isServiceCommunicationFailure)
      await assert.rejects(chimeRead(app.bridge.chimeAccessories()[0]!), isServiceCommunicationFailure)
    })

    it('un-faults the cached chimes, without republishing or duplicating them, once Protect recovers', async () => {
      const config = makeConfig()
      const first = await launch({ source: withEverything(), config })
      await first.stop()

      const spy = publishSpy()
      const source = mockSource({ bootstrap: unreachableError() })
      const app = await launch({ source, config, publish: spy.publish })
      source.setBootstrap(makeBootstrap([frontDoorG4Doorbell, loftG3Instant], { chimes: [chimeFixture], doorbellMessages: doorbellMessageFixtures }))
      await waitFor(() => app.report().protect.state === 'ok', { what: 'recovery' })

      assert.equal(app.bridge.chimeAccessories().length, 1)
      assert.equal(spy.calls.length, 1)
      assert.equal(await chimeRead(app.bridge.chimeAccessories()[0]!), chimeFixture.volume)
    })

    it('still loads a cache written before W3 (no chimes, no messages, cameras without isDoorbell / lcdMessage)', async () => {
      const config = makeConfig()
      const { isDoorbell: _d, lcdMessage: _m, ...legacyDoorbell } = frontDoorG4Doorbell
      mkdirSync(config.dataDir, { recursive: true })
      writeFileSync(join(config.dataDir, 'cameras.json'), JSON.stringify({ cameras: [legacyDoorbell] }))

      const spy = publishSpy()
      const app = await launch({ source: mockSource({ bootstrap: unreachableError() }), config, publish: spy.publish })

      assert.equal(spy.calls.length, 1)
      assert.equal(app.report().accessories, 1)
      assert.equal(app.bridge.chimeAccessories().length, 0)
      const [camera] = app.bridge.cameraAccessories()
      assert.equal(camera!.getService(Service.Doorbell), undefined, 'unknown doorbell-ness defaults to "not a doorbell"')
      assert.equal(messageSwitches(camera!).length, 0)
    })

    it('ignores a cache whose chimes entry is not a list, keeping the cameras', async () => {
      const config = makeConfig()
      mkdirSync(config.dataDir, { recursive: true })
      writeFileSync(join(config.dataDir, 'cameras.json'), JSON.stringify({ cameras: [loftG3Instant], chimes: 'oops', doorbellMessages: 7 }))
      const app = await launch({ source: mockSource({ bootstrap: unreachableError() }), config })
      assert.equal(app.report().accessories, 1)
      assert.equal(app.bridge.chimeAccessories().length, 0)
    })
  })
})

