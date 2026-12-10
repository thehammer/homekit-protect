// Accessory UUIDs are what HomeKit keys rooms, names and automations on. A bridge that was paired with an earlier release
// (seeds beginning "maisie-protect:") must keep exactly the same UUIDs when it sets HOMEKIT_UUID_NAMESPACE=maisie-protect.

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
    setIdentityNamespace('maisie-protect')
    assert.equal(idSeed('bridge'), 'maisie-protect:bridge')
    assert.equal(cameraUuid('aa:bb:cc:dd:ee:ff'), uuid.generate(`maisie-protect:camera:${MAC}`))
    assert.equal(sensorUuid(MAC), uuid.generate(`maisie-protect:sensor:${MAC}`))
    assert.equal(chimeUuid(MAC), uuid.generate(`maisie-protect:chime:${MAC}`))
    assert.equal(sceneUuid('Protect-Night'), uuid.generate('maisie-protect:liveview:switch:Protect-Night'))
    assert.equal(idSeed('liveview', 'security-system'), 'maisie-protect:liveview:security-system')
  })

  it('gives different UUIDs under different namespaces', () => {
    const a = cameraUuid(MAC)
    setIdentityNamespace('other')
    assert.notEqual(cameraUuid(MAC), a)
  })
})
