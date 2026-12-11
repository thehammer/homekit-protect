// Accessory UUIDs are what HomeKit keys rooms, names and automations on. A bridge that was paired with an earlier release
// (a different seed prefix) must keep exactly the same UUIDs when HOMEKIT_UUID_NAMESPACE is set to that prefix.

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { uuid } from '@homebridge/hap-nodejs'
import { idSeed, setIdentityNamespace } from '../hap/identity.ts'
import { cameraUuid } from '../hap/camera-accessory.ts'
import { chimeUuid } from '../hap/chime-accessory.ts'
import { sensorUuid } from '../hap/sensor-accessory.ts'
import { sceneUuid } from '../hap/liveview-accessories.ts'

const MAC = 'AA:BB:CC:DD:EE:FF'

afterEach(() => setIdentityNamespace('homekit-protect'))

describe('accessory identity', () => {
  it('derives UUIDs from the default namespace', () => {
    assert.equal(cameraUuid(MAC), uuid.generate(`homekit-protect:camera:${MAC}`))
    assert.equal(idSeed('bridge'), 'homekit-protect:bridge')
  })

  it('reproduces the UUIDs of bridges paired before the namespace was configurable', () => {
    setIdentityNamespace('earlier-seed')
    assert.equal(idSeed('bridge'), 'earlier-seed:bridge')
    assert.equal(cameraUuid('aa:bb:cc:dd:ee:ff'), uuid.generate(`earlier-seed:camera:${MAC}`))
    assert.equal(sensorUuid(MAC), uuid.generate(`earlier-seed:sensor:${MAC}`))
    assert.equal(chimeUuid(MAC), uuid.generate(`earlier-seed:chime:${MAC}`))
    assert.equal(sceneUuid('Protect-Night'), uuid.generate('earlier-seed:liveview:switch:Protect-Night'))
    assert.equal(idSeed('liveview', 'security-system'), 'earlier-seed:liveview:security-system')
  })

  it('gives different UUIDs under different namespaces', () => {
    const a = cameraUuid(MAC)
    setIdentityNamespace('other')
    assert.notEqual(cameraUuid(MAC), a)
  })
})
