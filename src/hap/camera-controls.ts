import { Characteristic as HapCharacteristic, HAPStatus, HapStatusError, Service } from '@homebridge/hap-nodejs'
import type { Accessory, Characteristic as HapCharacteristicType, CharacteristicValue } from '@homebridge/hap-nodejs'
import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { CameraInfo, Log, ProtectSource, RecordingMode } from '../protect/types.ts'

/*
 * Opt-in per-camera controls that WRITE to Protect (default off): three switches for the recording mode (Always /
 * Detections / Never, mutually exclusive) and one for the status light. A write is one queued PATCH; the switch shows
 * the new state when Protect's next realtime packet says so, never optimistically.
 */

export interface ControlSettings {
  recordingSwitches: boolean
  statusLightSwitch: boolean
}

export interface CameraControlsDeps {
  source: ProtectSource
  settings: ControlSettings
  isFaulted: () => boolean
  log?: Log
}

const MODE_SWITCHES: Array<{ mode: RecordingMode; subtype: string; label: string }> = [
  { mode: 'always', subtype: 'recording-always', label: 'Recording: Always' },
  { mode: 'detections', subtype: 'recording-detections', label: 'Recording: Detections' },
  { mode: 'never', subtype: 'recording-never', label: 'Recording: Never' },
]
const LIGHT_SUBTYPE = 'status-light'

export class CameraControls {
  readonly #accessory: Accessory
  readonly #deps: CameraControlsDeps
  readonly #log: Log
  #info: CameraInfo

  constructor(accessory: Accessory, info: CameraInfo, deps: CameraControlsDeps) {
    this.#accessory = accessory
    this.#info = info
    this.#deps = deps
    this.#log = deps.log ?? silentLog

    if (deps.settings.recordingSwitches) {
      for (const { mode, subtype, label } of MODE_SWITCHES) {
        this.#addSwitch(subtype, label, () => this.#info.recordingMode === mode, (on) => (on ? this.#write(() => deps.source.setRecordingMode(this.#info.id, mode)) : undefined))
      }
    }
    if (deps.settings.statusLightSwitch) {
      this.#addSwitch(LIGHT_SUBTYPE, 'Status Light', () => this.#info.statusLightEnabled, (on) => this.#write(() => deps.source.setStatusLight(this.#info.id, on)))
    }
  }

  /** The camera's config changed (a realtime packet): show what Protect now says. */
  reconcile(info: CameraInfo): void {
    this.#info = info
    for (const [characteristic, read] of this.#characteristics()) {
      if (!this.#deps.isFaulted()) characteristic.updateValue(read())
    }
  }

  faultCharacteristics(): Array<HapCharacteristicType> {
    return this.#characteristics().map(([characteristic]) => characteristic)
  }

  #characteristics(): Array<[HapCharacteristicType, () => boolean]> {
    const out: Array<[HapCharacteristicType, () => boolean]> = []
    if (this.#deps.settings.recordingSwitches) {
      for (const { mode, subtype } of MODE_SWITCHES) out.push([this.#on(subtype), () => this.#info.recordingMode === mode])
    }
    if (this.#deps.settings.statusLightSwitch) out.push([this.#on(LIGHT_SUBTYPE), () => this.#info.statusLightEnabled])
    return out
  }

  #on(subtype: string): HapCharacteristicType {
    return this.#accessory.getServiceById(Service.Switch, subtype)!.getCharacteristic(HapCharacteristic.On)
  }

  #addSwitch(subtype: string, label: string, read: () => boolean, write: (on: boolean) => Promise<void> | undefined): void {
    const service = this.#accessory.addService(Service.Switch, `${this.#info.name} ${label}`, subtype)
    service.setCharacteristic(HapCharacteristic.ConfiguredName, label)
    const on = service.getCharacteristic(HapCharacteristic.On)
    on.onGet(() => {
      if (this.#deps.isFaulted()) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      return read()
    })
    on.onSet(async (value: CharacteristicValue) => {
      if (this.#deps.isFaulted()) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await write(value === true)
      // HAP stores whatever was set; put the truth back unless a realtime packet replaces it first
      // (a switch turned "off" for the active mode, or a write Protect has not echoed yet).
      setTimeout(() => on.updateValue(read()), 0).unref()
    })
  }

  async #write(call: () => Promise<void>): Promise<void> {
    try {
      await call()
    } catch (err) {
      this.#log.warn(`${this.#info.name}: Protect rejected the change: ${errorMessage(err)}`)
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
  }
}
