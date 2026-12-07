// W4 plumbing around the sensor accessory: realtime events -> domain updates, the source's bootstrap mapping, and the
// bridge/app lifecycle (exposure, realtime sync, faults, the offline cache). The accessory itself is covered in
// sensor-accessory.node-test.ts.

import { after, afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { ProtectClient } from 'unifi-protect'
import { Characteristic, Service } from '@homebridge/hap-nodejs'
import type { Accessory } from '@homebridge/hap-nodejs'
import { startApp } from '../app.ts'
import type { App } from '../app.ts'
import { LoginGate } from '../protect/login-gate.ts'
import { createRealtimeMapper } from '../protect/realtime.ts'
import { UnifiProtectSource } from '../protect/source.ts'
import type { ProtectUpdate, SensorInfo } from '../protect/types.ts'
import {
  basementEast,
  basementWest,
  cleanupTempDirs,
  fakeClock,
  fakeProtectClient,
  isServiceCommunicationFailure,
  loftG3Instant,
  makeConfig,
  makeTempDir,
  mockRunner,
  mockSource,
  recordingLog,
  unreachableError,
  waitFor,
} from './helpers.ts'

after(cleanupTempDirs)

const contactState = (a: Accessory) => a.getService(Service.ContactSensor)!.getCharacteristic(Characteristic.ContactSensorState).handleGetRequest()

describe('realtime mapper: sensors', () => {
  function setup() {
    const store = new Map<string, SensorInfo>([[basementWest.id, basementWest]])
    const log = recordingLog()
    const map = createRealtimeMapper({ camera: () => undefined, sensor: (id) => store.get(id), liveviews: () => [], log })
    return { map, store, log }
  }
  const patched = (id: string) => ({ kind: 'devicePatched', modelKey: 'sensor', id, patch: { isOpened: true } })

  it('maps a sensor patch to the sensor\'s full post-event state', () => {
    const { map, store } = setup()
    store.set(basementWest.id, { ...basementWest, isOpened: true })
    assert.deepEqual(map(patched(basementWest.id)), { kind: 'sensor', sensor: { ...basementWest, isOpened: true } })
  })

  it('maps deviceAdded the same way', () => {
    const { map } = setup()
    assert.equal((map({ kind: 'deviceAdded', modelKey: 'sensor', id: basementWest.id }) as ProtectUpdate).kind, 'sensor')
  })

  it('drops a patch that changed nothing we expose', () => {
    const { map } = setup()
    assert.equal(map(patched(basementWest.id))?.kind, 'sensor')
    assert.equal(map(patched(basementWest.id)), null)
  })

  it('maps deviceRemoved to sensorRemoved', () => {
    const { map } = setup()
    assert.deepEqual(map({ kind: 'deviceRemoved', modelKey: 'sensor', id: basementWest.id }), { kind: 'sensorRemoved', sensorId: basementWest.id })
  })

  it('ignores a sensor the library does not know, without complaint, and flags a patch with no id', () => {
    const { map, log } = setup()
    assert.equal(map(patched('nope')), null)
    assert.deepEqual(log.messages.warn, [])
    assert.equal(map({ kind: 'devicePatched', modelKey: 'sensor' }), null)
    assert.equal(log.messages.warn.length, 1)
  })
})

describe('UnifiProtectSource: sensors', () => {
  const sources: UnifiProtectSource[] = []
  afterEach(async () => {
    for (const s of sources.splice(0)) await s.close().catch(() => {})
  })

  function setup() {
    const client = fakeProtectClient([loftG3Instant], [basementWest, basementEast])
    const source = new UnifiProtectSource({
      protect: { host: '192.168.1.1', username: 'svc', password: 'not-a-real-password', verifyTls: false },
      gate: new LoginGate({ dataDir: makeTempDir(), now: fakeClock().now }),
      log: recordingLog(),
      connect: async () => client as unknown as ProtectClient,
    })
    sources.push(source)
    const updates: ProtectUpdate[] = []
    source.onUpdate((u) => updates.push(u))
    return { client, source, updates }
  }

  it('bootstrap lists the sensors with values, battery and contact state', async () => {
    const { source } = setup()
    const { sensors } = await source.bootstrap()
    assert.deepEqual(sensors, [basementWest, basementEast])
  })

  it('delivers a realtime opened packet as a sensor update', async () => {
    const { client, source, updates } = setup()
    await source.bootstrap()
    client.sensor(basementWest.id)!.config.isOpened = true
    client.push({ kind: 'devicePatched', modelKey: 'sensor', id: basementWest.id, patch: { isOpened: true } })
    await waitFor(() => updates.length === 1, { what: 'the sensor update' })
    const update = updates[0]!
    assert.equal(update.kind, 'sensor')
    assert.equal(update.kind === 'sensor' && update.sensor.isOpened, true)
  })
})

describe('bridge and app: sensors', () => {
  const apps: App[] = []
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop().catch(() => {})
  })
  async function launch(source: ReturnType<typeof mockSource>, config = makeConfig()) {
    const app = await startApp({ config, source, runner: mockRunner(), publish: async () => {}, retryDelayMs: 25 })
    apps.push(app)
    return app
  }

  it('exposes both sensors alongside cameras and counts them in health', async () => {
    const app = await launch(mockSource({ bootstrap: { cameras: [loftG3Instant], sensors: [basementWest, basementEast] } }))
    assert.deepEqual(app.bridge.sensorAccessories().map((a) => a.displayName), [basementWest.name, basementEast.name])
    assert.equal(app.report().accessories, 3)
  })

  it('flips the contact state when an opened packet arrives, then closed', async () => {
    const source = mockSource({ bootstrap: { cameras: [], sensors: [basementWest] } })
    const app = await launch(source)
    const [accessory] = app.bridge.sensorAccessories()
    source.emitUpdate({ kind: 'sensor', sensor: { ...basementWest, isOpened: true } })
    assert.equal(await contactState(accessory!), Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
    source.emitUpdate({ kind: 'sensor', sensor: { ...basementWest, isOpened: false } })
    assert.equal(await contactState(accessory!), Characteristic.ContactSensorState.CONTACT_DETECTED)
  })

  it('adds and removes sensors without a restart', async () => {
    const source = mockSource({ bootstrap: { cameras: [], sensors: [basementWest] } })
    const app = await launch(source)
    source.emitUpdate({ kind: 'sensor', sensor: basementEast })
    assert.equal(app.bridge.sensorAccessories().length, 2)
    source.emitUpdate({ kind: 'sensorRemoved', sensorId: basementWest.id })
    assert.deepEqual(app.bridge.sensorAccessories().map((a) => a.displayName), [basementEast.name])
  })

  it('reports an offline sensor as No Response', async () => {
    const source = mockSource({ bootstrap: { cameras: [], sensors: [basementWest] } })
    const app = await launch(source)
    source.emitUpdate({ kind: 'sensor', sensor: { ...basementWest, isOnline: false } })
    await assert.rejects(contactState(app.bridge.sensorAccessories()[0]!), isServiceCommunicationFailure)
  })

  it('keeps sensors across a restart while Protect is down, as No Response', async () => {
    const config = makeConfig()
    const first = await launch(mockSource({ bootstrap: { cameras: [], sensors: [basementWest, basementEast] } }), config)
    await first.stop()

    const app = await launch(mockSource({ bootstrap: unreachableError() }), config)
    assert.equal(app.bridge.sensorAccessories().length, 2)
    for (const accessory of app.bridge.sensorAccessories()) await assert.rejects(contactState(accessory), isServiceCommunicationFailure)
  })
})
