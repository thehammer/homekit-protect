// The bridge is exercised unpublished (publish is injected as a no-op): no network, no mDNS. Everything asserted is what
// a HomeKit controller could observe: the accessory list, identity, information service, and read behaviour.

import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Characteristic, Service } from '@homebridge/hap-nodejs'
import type { Accessory } from '@homebridge/hap-nodejs'
import { createProtectBridge } from '../hap/bridge.ts'
import type { ProtectBridge, PublishFn } from '../hap/bridge.ts'
import type { Config } from '../config.ts'
import type { CameraInfo, ProtectStatus } from '../protect/types.ts'
import {
  allFixtureCameras,
  cleanupTempDirs,
  frontDoorG4Doorbell,
  garageG3Flex,
  g5Pro,
  isServiceCommunicationFailure,
  loftG3Instant,
  makeConfig,
  mockRunner,
  mockSource,
} from './helpers.ts'

after(cleanupTempDirs)

function newBridge(config: Config = makeConfig()): { bridge: ProtectBridge; published: Config[] } {
  const published: Config[] = []
  const publish: PublishFn = async (_bridge, cfg) => {
    published.push(cfg)
  }
  const bridge = createProtectBridge({ config, source: mockSource(), runner: mockRunner(), publish })
  return { bridge, published }
}

function names(bridge: ProtectBridge): string[] {
  return bridge.cameraAccessories().map((a) => a.displayName)
}

function info(accessory: Accessory, characteristic: typeof Characteristic.Manufacturer): unknown {
  return accessory.getService(Service.AccessoryInformation)!.getCharacteristic(characteristic).value
}

function streamingStatusRead(accessory: Accessory): Promise<unknown> {
  return accessory
    .getService(Service.CameraRTPStreamManagement)!
    .getCharacteristic(Characteristic.StreamingStatus)
    .handleGetRequest()
}

const DOWN_STATES: ProtectStatus[] = [
  { state: 'unreachable', cooldownSeconds: 0 },
  { state: 'cooldown', cooldownSeconds: 900 },
  { state: 'auth_failed', cooldownSeconds: 0 },
]

describe('createProtectBridge', () => {
  describe('the bridge accessory', () => {
    it('is named after HOMEKIT_BRIDGE_NAME, "Protect Bridge" by default', () => {
      const { bridge } = newBridge()
      assert.equal(bridge.bridge.displayName, 'Protect Bridge')
    })

    it('is not counted among the camera accessories', () => {
      const { bridge } = newBridge()
      bridge.syncCameras([loftG3Instant])
      assert.ok(bridge.cameraAccessories().every((a) => a.UUID !== bridge.bridge.UUID))
    })

    it('starts unpaired with no active streams', () => {
      const { bridge } = newBridge()
      assert.equal(bridge.isPaired(), false)
      assert.equal(bridge.activeStreams(), 0)
    })
  })

  describe('allowlist (enabledDevices)', () => {
    it('exposes exactly the allowed camera', () => {
      const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['Loft'] } }))
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(names(bridge), ['Loft'])
    })

    it('matches camera names case-insensitively', () => {
      const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['loft'] } }))
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(names(bridge), ['Loft'])
    })

    it('matches by MAC address', () => {
      const { bridge } = newBridge(makeConfig({ file: { enabledDevices: [g5Pro.mac] } }))
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(names(bridge), [g5Pro.name])
    })

    it('matches by Protect device id', () => {
      const { bridge } = newBridge(makeConfig({ file: { enabledDevices: [garageG3Flex.id] } }))
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(names(bridge), [garageG3Flex.name])
    })

    it('can allow several cameras', () => {
      const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['Loft', 'Garage'] } }))
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(names(bridge).sort(), ['Garage', 'Loft'])
    })

    it('exposes nothing when the allowlist matches no camera', () => {
      const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['Nursery'] } }))
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(names(bridge), [])
    })

    it('exposes every camera when there is no allowlist', () => {
      const { bridge } = newBridge()
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(names(bridge).sort(), allFixtureCameras.map((c) => c.name).sort())
    })
  })

  describe('per-camera overrides', () => {
    it('hides a camera marked hidden', () => {
      const { bridge } = newBridge(makeConfig({ file: { cameras: { Garage: { hidden: true } } } }))
      bridge.syncCameras(allFixtureCameras)
      assert.ok(!names(bridge).includes('Garage'))
      assert.equal(bridge.cameraAccessories().length, allFixtureCameras.length - 1)
    })

    it('hidden wins over the allowlist', () => {
      const { bridge } = newBridge(
        makeConfig({ file: { enabledDevices: ['Loft', 'Garage'], cameras: { Garage: { hidden: true } } } }),
      )
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(names(bridge), ['Loft'])
    })
  })

  describe('a camera accessory', () => {
    it('describes the camera in its AccessoryInformation service', () => {
      const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['Loft'] } }))
      bridge.syncCameras(allFixtureCameras)
      const [loft] = bridge.cameraAccessories()
      assert.ok(loft)
      assert.equal(info(loft, Characteristic.Manufacturer), 'Ubiquiti')
      assert.equal(info(loft, Characteristic.Model), loftG3Instant.model)
      assert.equal(info(loft, Characteristic.SerialNumber), loftG3Instant.mac)
      assert.equal(info(loft, Characteristic.FirmwareRevision), loftG3Instant.firmware)
      assert.equal(info(loft, Characteristic.Name), loftG3Instant.name)
      assert.equal(loft.displayName, loftG3Instant.name)
    })

    it('exposes a camera stream service', () => {
      const { bridge } = newBridge()
      bridge.syncCameras([loftG3Instant])
      const [loft] = bridge.cameraAccessories()
      assert.ok(loft!.getService(Service.CameraRTPStreamManagement))
    })
  })

  describe('stable identity', () => {
    it('gives the same camera the same UUID in two separately constructed bridges', () => {
      const a = newBridge().bridge
      const b = newBridge().bridge
      a.syncCameras([loftG3Instant])
      b.syncCameras([loftG3Instant])
      assert.equal(a.cameraAccessories()[0]!.UUID, b.cameraAccessories()[0]!.UUID)
    })

    it('keeps the UUID when Protect re-reports the camera with a different device id', () => {
      const a = newBridge().bridge
      const b = newBridge().bridge
      a.syncCameras([loftG3Instant])
      b.syncCameras([{ ...loftG3Instant, id: 'readopted-with-new-id' }])
      assert.equal(a.cameraAccessories()[0]!.UUID, b.cameraAccessories()[0]!.UUID)
    })

    it('gives different cameras different UUIDs', () => {
      const { bridge } = newBridge()
      bridge.syncCameras(allFixtureCameras)
      const uuids = bridge.cameraAccessories().map((a) => a.UUID)
      assert.equal(new Set(uuids).size, allFixtureCameras.length)
    })

    it('keeps the UUID and updates the name when a camera is renamed', () => {
      const { bridge } = newBridge()
      bridge.syncCameras([loftG3Instant])
      const before = bridge.cameraAccessories()[0]!.UUID

      const renamed: CameraInfo = { ...loftG3Instant, name: 'Den' }
      bridge.syncCameras([renamed])

      assert.equal(bridge.cameraAccessories().length, 1, 'rename must not add a second accessory')
      const [accessory] = bridge.cameraAccessories()
      assert.equal(accessory!.UUID, before)
      assert.equal(accessory!.displayName, 'Den')
      assert.equal(info(accessory!, Characteristic.Name), 'Den')
    })

    it('updates firmware and model details on a later sync', () => {
      const { bridge } = newBridge()
      bridge.syncCameras([loftG3Instant])
      bridge.syncCameras([{ ...loftG3Instant, firmware: '9.9.9' }])
      assert.equal(info(bridge.cameraAccessories()[0]!, Characteristic.FirmwareRevision), '9.9.9')
    })
  })

  describe('syncCameras', () => {
    it('is idempotent', () => {
      const { bridge } = newBridge()
      bridge.syncCameras(allFixtureCameras)
      const first = bridge.cameraAccessories().map((a) => a.UUID).sort()
      bridge.syncCameras(allFixtureCameras)
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(bridge.cameraAccessories().map((a) => a.UUID).sort(), first)
    })

    it('adds cameras that appear in a later sync without disturbing existing ones', () => {
      const { bridge } = newBridge()
      bridge.syncCameras([loftG3Instant])
      const loftUuid = bridge.cameraAccessories()[0]!.UUID
      bridge.syncCameras([loftG3Instant, g5Pro])
      assert.equal(bridge.cameraAccessories().length, 2)
      assert.ok(bridge.cameraAccessories().some((a) => a.UUID === loftUuid))
    })

    it('handles an empty camera list', () => {
      const { bridge } = newBridge()
      assert.doesNotThrow(() => bridge.syncCameras([]))
      assert.deepEqual(names(bridge), [])
    })
  })

  describe('knownCameras', () => {
    it('is empty before any sync', () => {
      assert.deepEqual(newBridge().bridge.knownCameras(), [])
    })

    it('lists every camera it was told about, exposed or not', () => {
      const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['Loft'], cameras: { Garage: { hidden: true } } } }))
      bridge.syncCameras(allFixtureCameras)
      assert.deepEqual(bridge.knownCameras().map((c) => c.id).sort(), allFixtureCameras.map((c) => c.id).sort())
      assert.deepEqual(names(bridge), ['Loft'])
    })
  })

  describe('applyUpdate', () => {
    const at = 1_780_000_000_000

    describe('camera', () => {
      it('renames the accessory in place and remembers the new info', () => {
        const { bridge } = newBridge()
        bridge.syncCameras([loftG3Instant])
        const uuid = bridge.cameraAccessories()[0]!.UUID

        bridge.applyUpdate({ kind: 'camera', camera: { ...loftG3Instant, name: 'Den' } })

        assert.equal(bridge.cameraAccessories().length, 1)
        const [accessory] = bridge.cameraAccessories()
        assert.equal(accessory!.UUID, uuid)
        assert.equal(accessory!.displayName, 'Den')
        assert.equal(info(accessory!, Characteristic.Name), 'Den')
        assert.deepEqual(bridge.knownCameras().map((c) => c.name), ['Den'])
      })

      it('updates a camera it knows but does not expose, without exposing it', () => {
        const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['Loft'] } }))
        bridge.syncCameras(allFixtureCameras)
        bridge.applyUpdate({ kind: 'camera', camera: { ...g5Pro, firmware: '9.9.9' } })
        assert.deepEqual(names(bridge), ['Loft'])
        assert.equal(bridge.knownCameras().find((c) => c.id === g5Pro.id)!.firmware, '9.9.9')
      })

      it('faults the accessory when Protect reports the camera offline and recovers when it is back', async () => {
        const { bridge } = newBridge()
        bridge.syncCameras([loftG3Instant])
        const [loft] = bridge.cameraAccessories()

        bridge.applyUpdate({ kind: 'camera', camera: { ...loftG3Instant, isOnline: false } })
        await assert.rejects(streamingStatusRead(loft!), isServiceCommunicationFailure)

        bridge.applyUpdate({ kind: 'camera', camera: loftG3Instant })
        await assert.doesNotReject(streamingStatusRead(loft!))
      })
    })

    describe('cameraAdded', () => {
      it('adds an accessory without disturbing the existing ones', () => {
        const { bridge } = newBridge()
        bridge.syncCameras([loftG3Instant])
        const loftUuid = bridge.cameraAccessories()[0]!.UUID

        bridge.applyUpdate({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })

        assert.deepEqual(names(bridge).sort(), ['Front Door', 'Loft'])
        assert.ok(bridge.cameraAccessories().some((a) => a.UUID === loftUuid))
        assert.ok(bridge.knownCameras().some((c) => c.id === frontDoorG4Doorbell.id))
      })

      it('honours the allowlist', () => {
        const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['Loft'] } }))
        bridge.syncCameras([loftG3Instant])
        bridge.applyUpdate({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })
        assert.deepEqual(names(bridge), ['Loft'])
        assert.ok(bridge.knownCameras().some((c) => c.id === frontDoorG4Doorbell.id), 'still known')
      })

      it('honours hidden', () => {
        const { bridge } = newBridge(makeConfig({ file: { cameras: { 'Front Door': { hidden: true } } } }))
        bridge.applyUpdate({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })
        assert.deepEqual(names(bridge), [])
      })

      it('does not duplicate a camera that is announced twice', () => {
        const { bridge } = newBridge()
        bridge.applyUpdate({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })
        bridge.applyUpdate({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })
        assert.equal(bridge.cameraAccessories().length, 1)
      })

      it('gives a camera added while Protect is down a faulted accessory', async () => {
        const { bridge } = newBridge()
        bridge.setStatus({ state: 'unreachable', cooldownSeconds: 0 })
        bridge.applyUpdate({ kind: 'cameraAdded', camera: frontDoorG4Doorbell })
        await assert.rejects(streamingStatusRead(bridge.cameraAccessories()[0]!), isServiceCommunicationFailure)
      })
    })

    describe('cameraRemoved', () => {
      it('removes that camera\'s accessory and forgets the camera', () => {
        const { bridge } = newBridge()
        bridge.syncCameras([loftG3Instant, g5Pro])
        bridge.applyUpdate({ kind: 'cameraRemoved', cameraId: g5Pro.id })
        assert.deepEqual(names(bridge), ['Loft'])
        assert.deepEqual(bridge.knownCameras().map((c) => c.id), [loftG3Instant.id])
      })

      it('forgets a camera it never exposed', () => {
        const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['Loft'] } }))
        bridge.syncCameras([loftG3Instant, g5Pro])
        bridge.applyUpdate({ kind: 'cameraRemoved', cameraId: g5Pro.id })
        assert.deepEqual(bridge.knownCameras().map((c) => c.id), [loftG3Instant.id])
        assert.deepEqual(names(bridge), ['Loft'])
      })

      it('ignores a camera it has never heard of', () => {
        const { bridge } = newBridge()
        bridge.syncCameras([loftG3Instant])
        assert.doesNotThrow(() => bridge.applyUpdate({ kind: 'cameraRemoved', cameraId: 'cam-nope' }))
        assert.deepEqual(names(bridge), ['Loft'])
      })

      it('lets the camera come back later as a fresh accessory', () => {
        const { bridge } = newBridge()
        bridge.syncCameras([loftG3Instant])
        bridge.applyUpdate({ kind: 'cameraRemoved', cameraId: loftG3Instant.id })
        bridge.applyUpdate({ kind: 'cameraAdded', camera: loftG3Instant })
        assert.deepEqual(names(bridge), ['Loft'])
      })
    })

    describe('detections', () => {
      it('never throws for events about cameras it does not know', () => {
        const { bridge } = newBridge()
        bridge.syncCameras([loftG3Instant])
        assert.doesNotThrow(() => {
          bridge.applyUpdate({ kind: 'motion', cameraId: 'cam-nope', detected: true, at })
          bridge.applyUpdate({ kind: 'smartDetect', cameraId: 'cam-nope', objectTypes: ['person'], at })
          bridge.applyUpdate({ kind: 'tamper', cameraId: 'cam-nope', at })
        })
      })

      it('never throws for detections on a camera it knows but does not expose', () => {
        const { bridge } = newBridge(makeConfig({ file: { enabledDevices: ['Loft'] } }))
        bridge.syncCameras(allFixtureCameras)
        assert.doesNotThrow(() => bridge.applyUpdate({ kind: 'motion', cameraId: g5Pro.id, detected: true, at }))
      })

      it('routes motion to the matching camera\'s sensor', async () => {
        const { bridge } = newBridge()
        bridge.syncCameras([loftG3Instant, garageG3Flex])
        bridge.applyUpdate({ kind: 'motion', cameraId: garageG3Flex.id, detected: true, at })
        const read = (name: string) => {
          const accessory = bridge.cameraAccessories().find((a) => a.displayName === name)!
          return accessory.services
            .find((s) => s.UUID === Service.MotionSensor.UUID && s.subtype === undefined)!
            .getCharacteristic(Characteristic.MotionDetected)
            .handleGetRequest()
        }
        assert.equal(await read('Garage'), true)
        assert.equal(await read('Loft'), false)
      })
    })
  })

  describe('Protect status', () => {
    for (const down of DOWN_STATES) {
      it(`makes camera reads fail with a communication failure while Protect is ${down.state}`, async () => {
        const { bridge } = newBridge()
        bridge.syncCameras([loftG3Instant])
        const [loft] = bridge.cameraAccessories()
        bridge.setStatus({ state: 'ok', cooldownSeconds: 0 })
        await streamingStatusRead(loft!) // healthy: resolves

        bridge.setStatus(down)
        await assert.rejects(streamingStatusRead(loft!), isServiceCommunicationFailure)
      })
    }

    it('recovers when Protect comes back', async () => {
      const { bridge } = newBridge()
      bridge.syncCameras([loftG3Instant])
      const [loft] = bridge.cameraAccessories()

      bridge.setStatus({ state: 'unreachable', cooldownSeconds: 0 })
      await assert.rejects(streamingStatusRead(loft!), isServiceCommunicationFailure)

      bridge.setStatus({ state: 'ok', cooldownSeconds: 0 })
      await assert.doesNotReject(streamingStatusRead(loft!))
    })

    it('faults cameras that are synced while Protect is already down', async () => {
      const { bridge } = newBridge()
      bridge.setStatus({ state: 'unreachable', cooldownSeconds: 0 })
      bridge.syncCameras([loftG3Instant])
      await assert.rejects(streamingStatusRead(bridge.cameraAccessories()[0]!), isServiceCommunicationFailure)
    })

    it('faults every camera, not just one', async () => {
      const { bridge } = newBridge()
      bridge.syncCameras(allFixtureCameras)
      bridge.setStatus({ state: 'cooldown', cooldownSeconds: 600 })
      for (const accessory of bridge.cameraAccessories()) {
        await assert.rejects(streamingStatusRead(accessory), isServiceCommunicationFailure)
      }
    })
  })

  describe('publishing', () => {
    it('hands the bridge and config to the injected publish function', async () => {
      const config = makeConfig()
      const { bridge, published } = newBridge(config)
      await bridge.publish()
      assert.equal(published.length, 1)
      assert.equal(published[0], config)
    })

    it('can be unpublished after publishing', async () => {
      const { bridge } = newBridge()
      bridge.syncCameras([loftG3Instant])
      await bridge.publish()
      await assert.doesNotReject(bridge.unpublish())
      assert.equal(bridge.activeStreams(), 0)
    })

    it('can be unpublished when it was never published', async () => {
      const { bridge } = newBridge()
      await assert.doesNotReject(bridge.unpublish())
    })
  })
})
