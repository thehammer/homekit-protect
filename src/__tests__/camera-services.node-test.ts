// What a HomeKit controller can see on a camera accessory beyond the video stream: motion, smart-detect and occupancy
// sensors, the "Motion Events" switch, the ambient-light sensor and tamper status. Driven only through the bridge's
// public surface (syncCameras / applyUpdate / setStatus) and read back with HAP get/set requests, as a controller would.
// Timers are the global setTimeout, so the clearing behaviour runs on node:test's mock clock.

import { after, afterEach, beforeEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Characteristic, Service } from '@homebridge/hap-nodejs'
import type { Accessory, Characteristic as CharacteristicType, CharacteristicValue, WithUUID } from '@homebridge/hap-nodejs'
import { createProtectBridge } from '../hap/bridge.ts'
import type { ProtectBridge } from '../hap/bridge.ts'
import type { CameraInfo, ProtectUpdate } from '../protect/types.ts'
import {
  cleanupTempDirs,
  frontDoorG4Doorbell,
  g5Pro,
  isServiceCommunicationFailure,
  loftG3Instant,
  makeConfig,
  makeTempDir,
  mockRunner,
  mockSource,
  unreachableError,
  waitFor,
} from './helpers.ts'
import type { MockSource } from './helpers.ts'

after(cleanupTempDirs)

const T0 = Date.UTC(2026, 5, 1, 12, 0, 0)

// ---------------------------------------------------------------------------------------------------------------------
// Harness

interface Rig {
  bridge: ProtectBridge
  source: MockSource
  accessory: Accessory
  camera: CameraInfo
  send(update: ProtectUpdate): void
  motion(detected: boolean): void
  smart(...objectTypes: string[]): void
  tamper(): void
}

function rig(
  opts: {
    camera?: CameraInfo
    file?: Record<string, unknown>
    dataDir?: string
    source?: MockSource
  } = {},
): Rig {
  const camera = opts.camera ?? loftG3Instant
  const config = makeConfig({
    ...(opts.file !== undefined && { file: opts.file }),
    ...(opts.dataDir !== undefined && { dataDir: opts.dataDir }),
  })
  const source = opts.source ?? mockSource()
  const bridge = createProtectBridge({ config, source, runner: mockRunner(), publish: async () => {} })
  bridge.syncCameras([camera])
  const accessory = bridge.cameraAccessories()[0]!
  const send = (update: ProtectUpdate) => bridge.applyUpdate(update)
  return {
    bridge,
    source,
    accessory,
    camera,
    send,
    motion: (detected) => send({ kind: 'motion', cameraId: camera.id, detected, at: Date.now() }),
    smart: (...objectTypes) => send({ kind: 'smartDetect', cameraId: camera.id, objectTypes, at: Date.now() }),
    tamper: () => send({ kind: 'tamper', cameraId: camera.id, at: Date.now() }),
  }
}

/** The service of this type that has no subtype (HAP's getService returns the first of that type, whatever its subtype). */
function plain(accessory: Accessory, type: WithUUID<typeof Service>): Service | undefined {
  return accessory.services.find((s) => s.UUID === type.UUID && s.subtype === undefined)
}

const motionService = (a: Accessory) => plain(a, Service.MotionSensor)
const occupancyService = (a: Accessory) => plain(a, Service.OccupancySensor)
const lightService = (a: Accessory) => plain(a, Service.LightSensor)
const smartService = (a: Accessory, type: string) => a.getServiceById(Service.MotionSensor, `smartDetect.${type}`)
const switchService = (a: Accessory) => a.getServiceById(Service.Switch, 'motionSwitch')

function read(service: Service | undefined, characteristic: WithUUID<{ new (): CharacteristicType }>): Promise<CharacteristicValue | null> {
  assert.ok(service, 'expected that service to exist')
  return service.getCharacteristic(characteristic).handleGetRequest()
}

const motionDetected = (a: Accessory) => read(motionService(a), Characteristic.MotionDetected)
const occupancy = (a: Accessory) => read(occupancyService(a), Characteristic.OccupancyDetected)
const smartDetected = (a: Accessory, type: string) => read(smartService(a, type), Characteristic.MotionDetected)
const switchOn = (a: Accessory) => read(switchService(a), Characteristic.On)

function turnSwitch(a: Accessory, on: boolean): Promise<unknown> {
  assert.ok(switchService(a), 'expected the Motion Events switch')
  return switchService(a)!.getCharacteristic(Characteristic.On).handleSetRequest(on)
}

function serviceName(service: Service | undefined): unknown {
  assert.ok(service, 'expected that service to exist')
  return service.getCharacteristic(Characteristic.Name).value
}

function hasTamperStatus(accessory: Accessory): boolean {
  return accessory.services.some((s) => s.testCharacteristic(Characteristic.StatusTampered))
}

/** Every service this feature adds on top of the stock camera + information services. */
function extraServices(accessory: Accessory): Service[] {
  return accessory.services.filter(
    (s) =>
      s.UUID === Service.MotionSensor.UUID ||
      s.UUID === Service.OccupancySensor.UUID ||
      s.UUID === Service.Switch.UUID ||
      s.UUID === Service.LightSensor.UUID,
  )
}

// ---------------------------------------------------------------------------------------------------------------------

describe('camera accessory sensors', () => {
  describe('which services a camera gets', () => {
    it('gives a G3 Instant a motion sensor, an occupancy sensor and person/vehicle sensors', () => {
      const { accessory } = rig()
      assert.equal(serviceName(motionService(accessory)), 'Loft Motion')
      assert.equal(serviceName(occupancyService(accessory)), 'Loft Occupancy')
      assert.equal(serviceName(smartService(accessory, 'person')), 'Loft Person')
      assert.equal(serviceName(smartService(accessory, 'vehicle')), 'Loft Vehicle')
    })

    it('gives only the smart-detect sensors the model supports', () => {
      const { accessory } = rig()
      assert.equal(smartService(accessory, 'animal'), undefined)
      assert.equal(smartService(accessory, 'package'), undefined)
    })

    it('gives a G4 Doorbell person, vehicle, animal and package sensors', () => {
      const { accessory } = rig({ camera: frontDoorG4Doorbell })
      assert.equal(serviceName(smartService(accessory, 'person')), 'Front Door Person')
      assert.equal(serviceName(smartService(accessory, 'vehicle')), 'Front Door Vehicle')
      assert.equal(serviceName(smartService(accessory, 'animal')), 'Front Door Animal')
      assert.equal(serviceName(smartService(accessory, 'package')), 'Front Door Package')
    })

    it('gives no sensor to smart-detect types HomeKit has no concept of (license plates)', () => {
      const { accessory } = rig({ camera: g5Pro })
      assert.ok(g5Pro.smartDetectTypes.includes('licensePlate'), 'fixture sanity')
      assert.equal(smartService(accessory, 'licensePlate'), undefined)
      const motionSensors = accessory.services.filter((s) => s.UUID === Service.MotionSensor.UUID)
      assert.equal(motionSensors.length, 1 + 3, 'the generic sensor plus person, vehicle and animal')
    })

    it('gives a camera with no smart-detect types only the generic motion sensor', () => {
      const { accessory } = rig({ camera: { ...loftG3Instant, smartDetectTypes: [] } })
      const motionSensors = accessory.services.filter((s) => s.UUID === Service.MotionSensor.UUID)
      assert.equal(motionSensors.length, 1)
      assert.ok(occupancyService(accessory))
    })

    it('starts every sensor in the not-detected state', async () => {
      const { accessory } = rig({ camera: g5Pro })
      assert.equal(await motionDetected(accessory), false)
      assert.equal(await occupancy(accessory), 0)
      for (const type of ['person', 'vehicle', 'animal']) assert.equal(await smartDetected(accessory, type), false)
    })
  })

  describe('tamper and ambient light are only for cameras that have them', () => {
    it('gives a tamper-capable camera a tamper status that starts as not tampered', async () => {
      const { accessory } = rig({ camera: g5Pro })
      const status = motionService(accessory)!.getCharacteristic(Characteristic.StatusTampered)
      assert.equal(await status.handleGetRequest(), Characteristic.StatusTampered.NOT_TAMPERED)
    })

    it('puts no tamper status on any service of a camera without tamper detection', () => {
      const { accessory } = rig({ camera: loftG3Instant })
      assert.equal(hasTamperStatus(accessory), false)
    })

    it('gives a lux-capable camera a light sensor and a lux-less one none', () => {
      assert.ok(lightService(rig({ camera: g5Pro }).accessory))
      assert.equal(lightService(rig({ camera: loftG3Instant }).accessory), undefined)
      assert.equal(lightService(rig({ camera: frontDoorG4Doorbell }).accessory), undefined)
    })
  })

  describe('the Motion Events switch is opt-in', () => {
    it('is absent by default', () => {
      assert.equal(switchService(rig().accessory), undefined)
    })

    it('appears, named and on, when enabled globally', async () => {
      const { accessory } = rig({ file: { motionSwitch: true } })
      assert.equal(serviceName(switchService(accessory)), 'Loft Motion Events')
      assert.equal(await switchOn(accessory), true)
    })

    it('can be enabled for one camera while the global default stays off', () => {
      const { accessory } = rig({ file: { cameras: { Loft: { motionSwitch: true } } } })
      assert.ok(switchService(accessory))
    })

    it('can be disabled for one camera while the global setting is on', () => {
      const { accessory } = rig({ file: { motionSwitch: true, cameras: { Loft: { motionSwitch: false } } } })
      assert.equal(switchService(accessory), undefined)
    })

    it('is per camera: the global setting reaches cameras without an override', () => {
      const config = makeConfig({ file: { motionSwitch: true, cameras: { Loft: { motionSwitch: false } } } })
      const bridge = createProtectBridge({ config, source: mockSource(), runner: mockRunner(), publish: async () => {} })
      bridge.syncCameras([loftG3Instant, g5Pro])
      const byName = new Map(bridge.cameraAccessories().map((a) => [a.displayName, a]))
      assert.equal(switchService(byName.get('Loft')!), undefined)
      assert.ok(switchService(byName.get('Driveway')!))
    })
  })

  describe('motion', () => {
    it('lights the motion sensor and occupancy when Protect reports motion', async () => {
      const t = rig()
      t.motion(true)
      assert.equal(await motionDetected(t.accessory), true)
      assert.equal(await occupancy(t.accessory), 1)
    })

    it('leaves the smart-detect sensors alone for plain motion', async () => {
      const t = rig()
      t.motion(true)
      assert.equal(await smartDetected(t.accessory, 'person'), false)
      assert.equal(await smartDetected(t.accessory, 'vehicle'), false)
    })

    it('clears the motion sensor, but not occupancy, when Protect says the motion ended', async () => {
      const t = rig()
      t.motion(true)
      t.motion(false)
      assert.equal(await motionDetected(t.accessory), false)
      assert.equal(await occupancy(t.accessory), 1)
    })

    it('only touches the camera the event is for', async () => {
      const config = makeConfig()
      const bridge = createProtectBridge({ config, source: mockSource(), runner: mockRunner(), publish: async () => {} })
      bridge.syncCameras([loftG3Instant, g5Pro])
      const [loft, driveway] = bridge.cameraAccessories()
      bridge.applyUpdate({ kind: 'motion', cameraId: g5Pro.id, detected: true, at: Date.now() })
      assert.equal(await motionDetected(driveway!), true)
      assert.equal(await motionDetected(loft!), false)
      assert.equal(await occupancy(loft!), 0)
    })

    it('ignores events for a camera it does not know', () => {
      const t = rig()
      assert.doesNotThrow(() => {
        t.send({ kind: 'motion', cameraId: 'cam-nope', detected: true, at: Date.now() })
        t.send({ kind: 'smartDetect', cameraId: 'cam-nope', objectTypes: ['person'], at: Date.now() })
        t.send({ kind: 'tamper', cameraId: 'cam-nope', at: Date.now() })
      })
    })
  })

  describe('smart detection', () => {
    it('lights only the matching smart sensor and occupancy', async () => {
      const t = rig()
      t.smart('person')
      assert.equal(await smartDetected(t.accessory, 'person'), true)
      assert.equal(await smartDetected(t.accessory, 'vehicle'), false)
      assert.equal(await motionDetected(t.accessory), false, 'the generic motion sensor is not a smart-detect aggregate')
      assert.equal(await occupancy(t.accessory), 1)
    })

    it('lights several sensors when several types are detected at once', async () => {
      const t = rig({ camera: frontDoorG4Doorbell })
      t.smart('person', 'package')
      assert.equal(await smartDetected(t.accessory, 'person'), true)
      assert.equal(await smartDetected(t.accessory, 'package'), true)
      assert.equal(await smartDetected(t.accessory, 'vehicle'), false)
      assert.equal(await smartDetected(t.accessory, 'animal'), false)
    })

    it('ignores object types the camera does not support, without throwing', async () => {
      const t = rig() // G3 Instant: person and vehicle only
      assert.doesNotThrow(() => t.smart('animal', 'package', 'licensePlate'))
      assert.equal(await smartDetected(t.accessory, 'person'), false)
      assert.equal(await smartDetected(t.accessory, 'vehicle'), false)
      assert.equal(await occupancy(t.accessory), 0, 'nothing supported was detected, so nobody is "occupying"')
    })

    it('applies the supported types of a mixed detection and ignores the rest', async () => {
      const t = rig()
      t.smart('licensePlate', 'vehicle')
      assert.equal(await smartDetected(t.accessory, 'vehicle'), true)
      assert.equal(await occupancy(t.accessory), 1)
    })

    it('does nothing for an empty detection', async () => {
      const t = rig()
      assert.doesNotThrow(() => t.smart())
      assert.equal(await occupancy(t.accessory), 0)
    })
  })

  describe('tamper', () => {
    it('flags a tamper-capable camera as tampered', async () => {
      const t = rig({ camera: g5Pro })
      t.tamper()
      const status = motionService(t.accessory)!.getCharacteristic(Characteristic.StatusTampered)
      assert.equal(await status.handleGetRequest(), Characteristic.StatusTampered.TAMPERED)
    })

    it('ignores tamper events for a camera without tamper detection', () => {
      const t = rig({ camera: loftG3Instant })
      assert.doesNotThrow(() => t.tamper())
      assert.equal(hasTamperStatus(t.accessory), false)
    })
  })

  describe('the Motion Events switch gates events', () => {
    it('ignores motion, smart detections and occupancy while it is off', async () => {
      const t = rig({ file: { motionSwitch: true } })
      await turnSwitch(t.accessory, false)
      assert.equal(await switchOn(t.accessory), false)

      t.motion(true)
      t.smart('person')
      assert.equal(await motionDetected(t.accessory), false)
      assert.equal(await smartDetected(t.accessory, 'person'), false)
      assert.equal(await occupancy(t.accessory), 0)
    })

    it('does not replay ignored events when it is turned back on', async () => {
      const t = rig({ file: { motionSwitch: true } })
      await turnSwitch(t.accessory, false)
      t.motion(true)
      await turnSwitch(t.accessory, true)
      assert.equal(await motionDetected(t.accessory), false)
    })

    it('resumes reporting events once it is turned back on', async () => {
      const t = rig({ file: { motionSwitch: true } })
      await turnSwitch(t.accessory, false)
      await turnSwitch(t.accessory, true)
      t.motion(true)
      t.smart('vehicle')
      assert.equal(await motionDetected(t.accessory), true)
      assert.equal(await smartDetected(t.accessory, 'vehicle'), true)
      assert.equal(await occupancy(t.accessory), 1)
    })

    it('only gates the camera whose switch was turned off', async () => {
      const config = makeConfig({ file: { motionSwitch: true } })
      const bridge = createProtectBridge({ config, source: mockSource(), runner: mockRunner(), publish: async () => {} })
      bridge.syncCameras([loftG3Instant, g5Pro])
      const [loft, driveway] = bridge.cameraAccessories()
      await turnSwitch(loft!, false)
      bridge.applyUpdate({ kind: 'motion', cameraId: loftG3Instant.id, detected: true, at: Date.now() })
      bridge.applyUpdate({ kind: 'motion', cameraId: g5Pro.id, detected: true, at: Date.now() })
      assert.equal(await motionDetected(loft!), false)
      assert.equal(await motionDetected(driveway!), true)
    })

    it('remembers being off across a restart, keyed by MAC, and writes into the data dir', async () => {
      const dataDir = makeTempDir()
      const first = rig({ file: { motionSwitch: true }, dataDir })
      await turnSwitch(first.accessory, false)
      await waitFor(
        () => {
          try {
            return readFileSync(join(dataDir, 'motion-switch.json'), 'utf8').includes(loftG3Instant.mac)
          } catch {
            return false
          }
        },
        { what: 'motion-switch.json to be written' },
      )

      // New bridge, same data dir; the camera was renamed and re-adopted under a new Protect id in the meantime.
      const second = rig({
        file: { motionSwitch: true },
        dataDir,
        camera: { ...loftG3Instant, id: 'cam-readopted', name: 'Den' },
      })
      assert.equal(await switchOn(second.accessory), false)
      second.motion(true)
      assert.equal(await motionDetected(second.accessory), false)
    })

    it('starts on in a fresh data dir', async () => {
      const t = rig({ file: { motionSwitch: true }, dataDir: makeTempDir() })
      assert.equal(await switchOn(t.accessory), true)
    })

    it('does not carry one camera\'s "off" over to another camera', async () => {
      const dataDir = makeTempDir()
      const first = rig({ file: { motionSwitch: true }, dataDir })
      await turnSwitch(first.accessory, false)
      await waitFor(() => existsSync(join(dataDir, 'motion-switch.json')))

      const other = rig({ file: { motionSwitch: true }, dataDir, camera: g5Pro })
      assert.equal(await switchOn(other.accessory), true)
    })
  })

  describe('ambient light', () => {
    beforeEach(() => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 })
    })
    afterEach(() => {
      mock.timers.reset()
    })

    const lux = (a: Accessory) => read(lightService(a), Characteristic.CurrentAmbientLightLevel)

    it('reads the lux value from Protect on demand', async () => {
      const source = mockSource()
      source.setLux(250)
      const t = rig({ camera: g5Pro, source })
      assert.equal(source.luxCalls.length, 0, 'nothing is polled until a controller asks')
      assert.equal(await lux(t.accessory), 250)
      assert.deepEqual(source.luxCalls, [g5Pro.id])
    })

    it('serves a second read inside 60 s from the cache', async () => {
      const source = mockSource()
      source.setLux(250)
      const t = rig({ camera: g5Pro, source })
      await lux(t.accessory)
      mock.timers.tick(59_000)
      source.setLux(900)
      assert.equal(await lux(t.accessory), 250)
      assert.equal(source.luxCalls.length, 1)
    })

    it('asks Protect again once 60 s have passed', async () => {
      const source = mockSource()
      source.setLux(250)
      const t = rig({ camera: g5Pro, source })
      await lux(t.accessory)
      mock.timers.tick(30_000)
      await lux(t.accessory)
      mock.timers.tick(30_001)
      source.setLux(900)
      assert.equal(await lux(t.accessory), 900)
      assert.equal(source.luxCalls.length, 2)
    })

    it('fails the read with a communication failure when Protect cannot answer', async () => {
      const source = mockSource()
      source.setLux(unreachableError())
      const t = rig({ camera: g5Pro, source })
      await assert.rejects(lux(t.accessory), isServiceCommunicationFailure)
    })

    it('does not cache a failure', async () => {
      const source = mockSource()
      source.setLux(new Error('boom'))
      const t = rig({ camera: g5Pro, source })
      await assert.rejects(lux(t.accessory), isServiceCommunicationFailure)
      source.setLux(310)
      assert.equal(await lux(t.accessory), 310)
    })
  })

  describe('clearing on timers', () => {
    beforeEach(() => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 })
    })
    afterEach(() => {
      mock.timers.reset()
    })

    it('clears motion 30 s after the last positive event when Protect never says it ended', async () => {
      const t = rig()
      t.motion(true)
      mock.timers.tick(29_999)
      assert.equal(await motionDetected(t.accessory), true)
      mock.timers.tick(1)
      assert.equal(await motionDetected(t.accessory), false)
    })

    it('restarts the motion timer on every new positive event', async () => {
      const t = rig()
      t.motion(true)
      mock.timers.tick(20_000)
      t.motion(true)
      mock.timers.tick(20_000) // 40 s after the first event, 20 s after the last
      assert.equal(await motionDetected(t.accessory), true)
      mock.timers.tick(9_999)
      assert.equal(await motionDetected(t.accessory), true)
      mock.timers.tick(1)
      assert.equal(await motionDetected(t.accessory), false)
    })

    it('honours a configured motionResetSeconds', async () => {
      const t = rig({ file: { motionResetSeconds: 5 } })
      t.motion(true)
      mock.timers.tick(4_999)
      assert.equal(await motionDetected(t.accessory), true)
      mock.timers.tick(1)
      assert.equal(await motionDetected(t.accessory), false)
    })

    it('keeps occupancy for 300 s after the last motion, long after the motion sensor cleared', async () => {
      const t = rig()
      t.motion(true)
      mock.timers.tick(30_000)
      assert.equal(await motionDetected(t.accessory), false)
      mock.timers.tick(269_999)
      assert.equal(await occupancy(t.accessory), 1)
      mock.timers.tick(1)
      assert.equal(await occupancy(t.accessory), 0)
    })

    it('extends occupancy when a smart detection follows motion', async () => {
      const t = rig()
      t.motion(true)
      mock.timers.tick(200_000)
      t.smart('person')
      mock.timers.tick(299_999) // 499.999 s after the motion, 299.999 s after the smart detect
      assert.equal(await occupancy(t.accessory), 1)
      mock.timers.tick(1)
      assert.equal(await occupancy(t.accessory), 0)
    })

    it('extends occupancy when motion follows a smart detection', async () => {
      const t = rig()
      t.smart('vehicle')
      mock.timers.tick(250_000)
      t.motion(true)
      mock.timers.tick(299_999)
      assert.equal(await occupancy(t.accessory), 1)
      mock.timers.tick(1)
      assert.equal(await occupancy(t.accessory), 0)
    })

    it('honours a configured occupancyTimeoutSeconds', async () => {
      const t = rig({ file: { occupancyTimeoutSeconds: 60 } })
      t.motion(true)
      mock.timers.tick(59_999)
      assert.equal(await occupancy(t.accessory), 1)
      mock.timers.tick(1)
      assert.equal(await occupancy(t.accessory), 0)
    })

    it('clears a smart sensor 30 s after its last event', async () => {
      const t = rig()
      t.smart('person')
      mock.timers.tick(29_999)
      assert.equal(await smartDetected(t.accessory, 'person'), true)
      mock.timers.tick(1)
      assert.equal(await smartDetected(t.accessory, 'person'), false)
    })

    it('restarts a smart sensor\'s timer on each new detection, independently per type', async () => {
      const t = rig()
      t.smart('person')
      mock.timers.tick(20_000)
      t.smart('vehicle')
      mock.timers.tick(10_000) // person: 30 s since its event; vehicle: 10 s
      assert.equal(await smartDetected(t.accessory, 'person'), false)
      assert.equal(await smartDetected(t.accessory, 'vehicle'), true)
      t.smart('vehicle')
      mock.timers.tick(25_000)
      assert.equal(await smartDetected(t.accessory, 'vehicle'), true)
      mock.timers.tick(5_000)
      assert.equal(await smartDetected(t.accessory, 'vehicle'), false)
    })

    it('clears tampered 60 s after the tamper event', async () => {
      const t = rig({ camera: g5Pro })
      const status = () => motionService(t.accessory)!.getCharacteristic(Characteristic.StatusTampered).handleGetRequest()
      t.tamper()
      mock.timers.tick(59_999)
      assert.equal(await status(), Characteristic.StatusTampered.TAMPERED)
      mock.timers.tick(1)
      assert.equal(await status(), Characteristic.StatusTampered.NOT_TAMPERED)
    })
  })

  describe('while the camera is faulted', () => {
    const FILE = { motionSwitch: true }

    async function allReadsFail(t: Rig): Promise<void> {
      await assert.rejects(motionDetected(t.accessory), isServiceCommunicationFailure)
      await assert.rejects(occupancy(t.accessory), isServiceCommunicationFailure)
      await assert.rejects(smartDetected(t.accessory, 'person'), isServiceCommunicationFailure)
      await assert.rejects(switchOn(t.accessory), isServiceCommunicationFailure)
      await assert.rejects(read(lightService(t.accessory), Characteristic.CurrentAmbientLightLevel), isServiceCommunicationFailure)
    }

    it('answers every sensor read with a communication failure when Protect reports the camera offline', async () => {
      const t = rig({ camera: g5Pro, file: FILE })
      t.send({ kind: 'camera', camera: { ...g5Pro, isOnline: false } })
      await allReadsFail(t)
    })

    it('answers every sensor read with a communication failure when Protect itself is down', async () => {
      const t = rig({ camera: g5Pro, file: FILE })
      t.bridge.setStatus({ state: 'unreachable', cooldownSeconds: 0 })
      await allReadsFail(t)
    })

    it('goes back to normal reads when the camera comes back online', async () => {
      const t = rig({ camera: g5Pro, file: FILE })
      t.send({ kind: 'camera', camera: { ...g5Pro, isOnline: false } })
      t.send({ kind: 'camera', camera: g5Pro })
      assert.equal(await motionDetected(t.accessory), false)
      assert.equal(await occupancy(t.accessory), 0)
      assert.equal(await smartDetected(t.accessory, 'person'), false)
      assert.equal(await switchOn(t.accessory), true)
      assert.equal(typeof (await read(lightService(t.accessory), Characteristic.CurrentAmbientLightLevel)), 'number')
    })

    it('goes back to normal reads when Protect comes back', async () => {
      const t = rig({ camera: g5Pro, file: FILE })
      t.bridge.setStatus({ state: 'unreachable', cooldownSeconds: 0 })
      t.bridge.setStatus({ state: 'ok', cooldownSeconds: 0 })
      assert.equal(await motionDetected(t.accessory), false)
    })
  })

  describe('renaming', () => {
    it('renames the accessory and every service, keeping the UUID', () => {
      const t = rig({ camera: g5Pro, file: { motionSwitch: true } })
      const uuid = t.accessory.UUID
      t.send({ kind: 'camera', camera: { ...g5Pro, name: 'Drive' } })

      assert.equal(t.bridge.cameraAccessories().length, 1)
      assert.equal(t.accessory.UUID, uuid)
      assert.equal(t.accessory.displayName, 'Drive')
      assert.equal(t.accessory.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Name).value, 'Drive')
      assert.equal(serviceName(motionService(t.accessory)), 'Drive Motion')
      assert.equal(serviceName(occupancyService(t.accessory)), 'Drive Occupancy')
      assert.equal(serviceName(smartService(t.accessory, 'person')), 'Drive Person')
      assert.equal(serviceName(switchService(t.accessory)), 'Drive Motion Events')
    })

    it('leaves no service named after the old name, including the light sensor', () => {
      const t = rig({ camera: g5Pro, file: { motionSwitch: true } })
      t.send({ kind: 'camera', camera: { ...g5Pro, name: 'Drive' } })
      const services = extraServices(t.accessory)
      assert.ok(services.length >= 7, 'motion, occupancy, 3 smart sensors, switch and light sensor')
      for (const service of services) {
        const name = String(serviceName(service))
        assert.ok(name.startsWith('Drive'), `"${name}" should start with the new camera name`)
        assert.ok(!name.includes('Driveway'), `"${name}" still carries the old name`)
      }
    })

    it('keeps sensor state and does not duplicate services across an unrelated camera update', async () => {
      const t = rig({ camera: g5Pro })
      const before = t.accessory.services.length
      t.motion(true)
      t.send({ kind: 'camera', camera: { ...g5Pro, firmware: '9.9.9' } })
      assert.equal(t.accessory.services.length, before)
      assert.equal(await motionDetected(t.accessory), true)
    })
  })

  describe('cameras that appear at runtime', () => {
    it('gives a camera added while running working sensors', async () => {
      const t = rig()
      t.send({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })
      const doorbell = t.bridge.cameraAccessories().find((a) => a.displayName === 'Front Door')
      assert.ok(doorbell)
      t.bridge.applyUpdate({ kind: 'smartDetect', cameraId: frontDoorG4Doorbell.id, objectTypes: ['package'], at: Date.now() })
      assert.equal(await smartDetected(doorbell, 'package'), true)
      assert.equal(await occupancy(doorbell), 1)
    })
  })
})
