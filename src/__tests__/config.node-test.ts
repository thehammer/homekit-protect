import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ConfigError, loadConfig, readConfigFile } from '../config.ts'
import { validEnv } from './helpers.ts'

function envWithout(...keys: string[]): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = validEnv('/data')
  for (const k of keys) delete env[k]
  return env
}

function configErrorMessage(fn: () => unknown): string {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${String(err)}`)
    return err.message
  }
  assert.fail('expected loadConfig to throw a ConfigError')
}

describe('loadConfig', () => {
  it('parses a complete environment', () => {
    const config = loadConfig({
      PROTECT_HOST: '192.168.1.1',
      HOMEKIT_PROTECT_USERNAME: 'svc',
      HOMEKIT_PROTECT_PASSWORD: 'secret',
      HOMEKIT_PIN: '031-45-154',
      HOMEKIT_USERNAME: '0E:4A:B5:00:00:01',
      HOMEKIT_PORT: '51999',
      HOMEKIT_BIND: '192.168.1.10',
      HEALTH_PORT: '6000',
      DATA_DIR: '/var/lib/hkp',
    })
    assert.equal(config.protect.host, '192.168.1.1')
    assert.equal(config.protect.username, 'svc')
    assert.equal(config.protect.password, 'secret')
    assert.equal(config.homekit.pin, '031-45-154')
    assert.equal(config.homekit.username, '0E:4A:B5:00:00:01')
    assert.equal(config.homekit.port, 51999)
    assert.equal(config.homekit.bind, '192.168.1.10')
    assert.equal(config.healthPort, 6000)
    assert.equal(config.dataDir, '/var/lib/hkp')
  })

  it('names the bridge and seeds accessory identity from the environment, with neutral defaults', () => {
    const defaults = loadConfig(validEnv())
    assert.equal(defaults.homekit.name, 'Protect Bridge')
    assert.equal(defaults.homekit.uuidNamespace, 'homekit-protect')
    const custom = loadConfig({ ...validEnv(), HOMEKIT_BRIDGE_NAME: 'Maisie Protect', HOMEKIT_UUID_NAMESPACE: 'maisie-protect' })
    assert.equal(custom.homekit.name, 'Maisie Protect')
    assert.equal(custom.homekit.uuidNamespace, 'maisie-protect')
  })

  it('applies defaults for the optional variables', () => {
    const env = envWithout('HOMEKIT_PORT', 'HEALTH_PORT', 'DATA_DIR', 'HOMEKIT_BIND')
    const config = loadConfig(env)
    assert.equal(config.homekit.port, 51830)
    assert.equal(config.healthPort, 5057)
    assert.equal(config.dataDir, '/data')
    assert.equal(config.homekit.bind, undefined)
  })

  it('defaults the file config to no allowlist, no overrides, and four concurrent transcodes', () => {
    const config = loadConfig(validEnv())
    assert.equal(config.file.enabledDevices, undefined)
    assert.deepEqual(config.file.cameras, {})
    assert.equal(config.file.maxTranscodes, 4)
  })

  it('carries the parsed config file through', () => {
    const config = loadConfig(validEnv(), {
      enabledDevices: ['Loft'],
      cameras: { Loft: { maxWidth: 1280, forceTranscode: true }, Garage: { hidden: true } },
      maxTranscodes: 1,
    })
    assert.deepEqual(config.file.enabledDevices, ['Loft'])
    assert.equal(config.file.cameras.Loft?.maxWidth, 1280)
    assert.equal(config.file.cameras.Loft?.forceTranscode, true)
    assert.equal(config.file.cameras.Garage?.hidden, true)
    assert.equal(config.file.maxTranscodes, 1)
  })

  it('accepts a file with only an allowlist (everything else defaulted)', () => {
    const config = loadConfig(validEnv(), { enabledDevices: ['Loft'] })
    assert.deepEqual(config.file.enabledDevices, ['Loft'])
    assert.deepEqual(config.file.cameras, {})
    assert.equal(config.file.maxTranscodes, 4)
  })

  describe('rejects bad input with a ConfigError naming the variable', () => {
    for (const badPin of ['12345678', '0314-5154', '031-45-15a', '031-45-15', 'abc-de-fgh', '']) {
      it(`HOMEKIT_PIN ${JSON.stringify(badPin)}`, () => {
        const message = configErrorMessage(() => loadConfig({ ...validEnv(), HOMEKIT_PIN: badPin }))
        assert.match(message, /HOMEKIT_PIN/)
      })
    }

    for (const badMac of ['0E4AB5000001', '0E:4A:B5:00:00', 'ZZ:4A:B5:00:00:01', 'not-a-mac']) {
      it(`HOMEKIT_USERNAME ${JSON.stringify(badMac)}`, () => {
        const message = configErrorMessage(() => loadConfig({ ...validEnv(), HOMEKIT_USERNAME: badMac }))
        assert.match(message, /HOMEKIT_USERNAME/)
      })
    }

    it('non-numeric HOMEKIT_PORT', () => {
      const message = configErrorMessage(() => loadConfig({ ...validEnv(), HOMEKIT_PORT: 'abc' }))
      assert.match(message, /HOMEKIT_PORT/)
    })

    it('non-numeric HEALTH_PORT', () => {
      const message = configErrorMessage(() => loadConfig({ ...validEnv(), HEALTH_PORT: 'abc' }))
      assert.match(message, /HEALTH_PORT/)
    })

    it('out-of-range port', () => {
      const message = configErrorMessage(() => loadConfig({ ...validEnv(), HOMEKIT_PORT: '70000' }))
      assert.match(message, /HOMEKIT_PORT/)
    })
  })

  describe('missing required variables', () => {
    for (const name of [
      'PROTECT_HOST',
      'HOMEKIT_PROTECT_USERNAME',
      'HOMEKIT_PROTECT_PASSWORD',
      'HOMEKIT_PIN',
      'HOMEKIT_USERNAME',
    ]) {
      it(`names ${name} when it is absent`, () => {
        const message = configErrorMessage(() => loadConfig(envWithout(name)))
        assert.match(message, new RegExp(name))
      })
    }

    it('treats an empty string as missing', () => {
      const message = configErrorMessage(() => loadConfig({ ...validEnv(), PROTECT_HOST: '' }))
      assert.match(message, /PROTECT_HOST/)
    })

    it('names every offending variable in one error', () => {
      const env = envWithout('PROTECT_HOST', 'HOMEKIT_PROTECT_PASSWORD')
      env.HOMEKIT_PIN = 'nope'
      const message = configErrorMessage(() => loadConfig(env))
      assert.match(message, /PROTECT_HOST/)
      assert.match(message, /HOMEKIT_PROTECT_PASSWORD/)
      assert.match(message, /HOMEKIT_PIN/)
    })

    it('fails on a completely empty environment', () => {
      configErrorMessage(() => loadConfig({}))
    })

    it('never echoes the Protect password into the error message', () => {
      const message = configErrorMessage(() =>
        loadConfig({ ...validEnv(), HOMEKIT_PIN: 'bad', HOMEKIT_PROTECT_PASSWORD: 'super-secret-value' }),
      )
      assert.doesNotMatch(message, /super-secret-value/)
    })
  })

  describe('motion and occupancy settings', () => {
    it('defaults to no motion switch, a 30 s motion reset and a 300 s occupancy timeout', () => {
      const { file } = loadConfig(validEnv())
      assert.equal(file.motionSwitch, false)
      assert.equal(file.motionResetSeconds, 30)
      assert.equal(file.occupancyTimeoutSeconds, 300)
    })

    it('carries configured values through', () => {
      const { file } = loadConfig(validEnv(), {
        motionSwitch: true,
        motionResetSeconds: 10,
        occupancyTimeoutSeconds: 120,
        cameras: { Loft: { motionSwitch: false }, Garage: { motionSwitch: true } },
      })
      assert.equal(file.motionSwitch, true)
      assert.equal(file.motionResetSeconds, 10)
      assert.equal(file.occupancyTimeoutSeconds, 120)
      assert.equal(file.cameras.Loft?.motionSwitch, false)
      assert.equal(file.cameras.Garage?.motionSwitch, true)
    })

    it('accepts fractional seconds', () => {
      assert.equal(loadConfig(validEnv(), { motionResetSeconds: 0.5 }).file.motionResetSeconds, 0.5)
    })

    for (const field of ['motionResetSeconds', 'occupancyTimeoutSeconds']) {
      for (const bad of [0, -5, 'soon', null]) {
        it(`rejects ${field} = ${JSON.stringify(bad)}`, () => {
          const message = configErrorMessage(() => loadConfig(validEnv(), { [field]: bad }))
          assert.match(message, new RegExp(field))
        })
      }
    }

    it('rejects a motionSwitch that is not a boolean', () => {
      configErrorMessage(() => loadConfig(validEnv(), { motionSwitch: 'yes' }))
      configErrorMessage(() => loadConfig(validEnv(), { cameras: { Loft: { motionSwitch: 'yes' } } }))
    })
  })

  describe('the shipped homekit-protect.example.json', () => {
    const shipped = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'homekit-protect.example.json')

    it('is valid JSON the loader accepts', () => {
      const raw = readConfigFile(shipped)
      assert.ok(raw !== undefined, 'the file exists')
      assert.doesNotThrow(() => loadConfig(validEnv(), raw))
    })

    it('exposes every camera: it has no allowlist', () => {
      const config = loadConfig(validEnv(), readConfigFile(shipped))
      assert.equal(config.file.enabledDevices, undefined)
    })
  })

  describe('rejects a malformed config file', () => {
    it('enabledDevices that is not an array', () => {
      configErrorMessage(() => loadConfig(validEnv(), { enabledDevices: 'Loft' }))
    })

    it('enabledDevices containing non-strings', () => {
      configErrorMessage(() => loadConfig(validEnv(), { enabledDevices: ['Loft', 7] }))
    })

    it('a per-camera maxWidth that is not a number', () => {
      configErrorMessage(() => loadConfig(validEnv(), { cameras: { Loft: { maxWidth: 'huge' } } }))
    })

    it('a file that is not an object', () => {
      configErrorMessage(() => loadConfig(validEnv(), ['Loft']))
    })
  })

  describe('liveview scenes and camera controls (W5)', () => {
    it('defaults liveviewPrefix to "Protect-" and sceneOnMode to "detections"', () => {
      const config = loadConfig(validEnv())
      assert.equal(config.file.liveviewPrefix, 'Protect-')
      assert.equal(config.file.sceneOnMode, 'detections')
    })

    it('accepts a custom prefix and sceneOnMode "always"', () => {
      const config = loadConfig(validEnv(), { liveviewPrefix: 'Scene-', sceneOnMode: 'always' })
      assert.equal(config.file.liveviewPrefix, 'Scene-')
      assert.equal(config.file.sceneOnMode, 'always')
    })

    it('rejects sceneOnMode "never" (arming must not disarm)', () => {
      configErrorMessage(() => loadConfig(validEnv(), { sceneOnMode: 'never' }))
    })

    it('rejects an unknown sceneOnMode and an empty prefix', () => {
      configErrorMessage(() => loadConfig(validEnv(), { sceneOnMode: 'sometimes' }))
      configErrorMessage(() => loadConfig(validEnv(), { liveviewPrefix: '' }))
    })

    it('parses per-camera recordingSwitches and statusLightSwitch', () => {
      const config = loadConfig(validEnv(), { cameras: { Loft: { recordingSwitches: true, statusLightSwitch: true }, Den: {} } })
      assert.equal(config.file.cameras.Loft!.recordingSwitches, true)
      assert.equal(config.file.cameras.Loft!.statusLightSwitch, true)
      assert.equal(config.file.cameras.Den!.recordingSwitches, undefined)
    })

    it('rejects per-camera control flags that are not booleans', () => {
      configErrorMessage(() => loadConfig(validEnv(), { cameras: { Loft: { recordingSwitches: 'yes' } } }))
    })
  })
})
