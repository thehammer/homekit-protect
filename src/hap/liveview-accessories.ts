import { Accessory, Categories, Characteristic, HAPStatus, HapStatusError, Service, uuid } from '@homebridge/hap-nodejs'
import type { CharacteristicValue } from '@homebridge/hap-nodejs'
import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { CameraInfo, LiveviewInfo, Log, ProtectSource, RecordingMode } from '../protect/types.ts'

/*
 * Liveview scenes, following HBUP's convention (Q3 option (a): the convention lives in Protect).
 *
 *   Protect-Away | Protect-Home | Protect-Night | Protect-Off  ->  ONE SecuritySystem accessory
 *   Protect-<anything else>                                    ->  one Switch per liveview
 *
 * Arming a state (or turning a switch on) writes `sceneOnMode` to the cameras of that liveview and nothing else.
 * Disarming (Off, or a switch off) writes "never". Off covers every camera of any state liveview, so Night -> Off
 * really stops what Night started. The prefix is `liveviewPrefix` in the config file; change it there.
 *
 * Writes are queued PATCHes, one per camera, strictly in order. The first failure stops the sequence (the remaining
 * cameras are left alone) and the scene reports a fault until a later write succeeds or Protect's own packets show the
 * requested state. Shown state always comes from the cameras' realtime config, never from the request.
 */

const STATES = ['Home', 'Away', 'Night', 'Off'] as const
type SceneName = (typeof STATES)[number]

const SECURITY_UUID_SEED = 'maisie-protect:liveview:security-system'

export function sceneUuid(name: string): string {
  return uuid.generate(`maisie-protect:liveview:switch:${name}`)
}

export interface LiveviewAccessoriesDeps {
  source: ProtectSource
  /** Every camera Protect reported, exposed to HomeKit or not. */
  cameras: () => CameraInfo[]
  prefix: string
  onMode: Exclude<RecordingMode, 'never'>
  add: (accessory: Accessory) => void
  remove: (accessory: Accessory) => void
  log?: Log
}

interface Scene {
  accessory: Accessory
  /** Switch scenes only. */
  switchName?: string
  writeFault: boolean
  /** What the last write asked for; used to clear a fault once the cameras agree. */
  requested?: 'on' | 'off'
}

export class LiveviewAccessories {
  readonly #deps: LiveviewAccessoriesDeps
  readonly #log: Log
  readonly #switches = new Map<string, Scene>() // liveview name -> scene
  #security: Scene | undefined
  #liveviews: LiveviewInfo[] = []
  #protectFault = false
  #chain: Promise<unknown> = Promise.resolve()
  #securityTarget: number | undefined

  constructor(deps: LiveviewAccessoriesDeps) {
    this.#deps = deps
    this.#log = deps.log ?? silentLog
  }

  accessories(): Accessory[] {
    return [...(this.#security ? [this.#security.accessory] : []), ...[...this.#switches.values()].map((s) => s.accessory)]
  }

  /** The complete liveview list changed (bootstrap or realtime): add, update and remove scenes to match. */
  sync(liveviews: LiveviewInfo[]): void {
    this.#liveviews = [...liveviews]
    const stateViews = this.#stateLiveviews()

    if (stateViews.size > 0 && !this.#security) {
      this.#security = this.#buildSecurity()
      this.#deps.add(this.#security.accessory)
      this.#log.info(`exposing security system scene (${[...stateViews.keys()].join(', ')})`)
    } else if (stateViews.size === 0 && this.#security) {
      this.#deps.remove(this.#security.accessory)
      this.#security = undefined
      this.#securityTarget = undefined
    }
    if (this.#security) this.#publishSecurity(this.#security)

    const wanted = new Map(this.#switchLiveviews().map((lv) => [lv.name, lv]))
    for (const [name, lv] of wanted) {
      const existing = this.#switches.get(name)
      if (existing) {
        this.#publishSwitch(existing)
        continue
      }
      const scene = this.#buildSwitch(name)
      this.#switches.set(name, scene)
      this.#deps.add(scene.accessory)
      this.#publishSwitch(scene)
      this.#log.info(`exposing liveview switch "${name}"`)
    }
    for (const [name, scene] of [...this.#switches]) {
      if (wanted.has(name)) continue
      this.#deps.remove(scene.accessory)
      this.#switches.delete(name)
      this.#log.info(`removed liveview switch "${name}"`)
    }
  }

  /** Camera config changed (a realtime packet): re-derive what every scene shows. */
  refresh(): void {
    this.sync(this.#liveviews)
  }

  setProtectFault(fault: boolean): void {
    if (this.#protectFault === fault) return
    this.#protectFault = fault
    this.refresh()
  }

  // ---- security system ---------------------------------------------------------------------------------------------

  #stateLiveviews(): Map<SceneName, LiveviewInfo> {
    const found = new Map<SceneName, LiveviewInfo>()
    for (const lv of this.#liveviews) {
      if (!lv.name.startsWith(this.#deps.prefix)) continue
      const state = STATES.find((s) => s.toLowerCase() === lv.name.slice(this.#deps.prefix.length).toLowerCase())
      if (state && !found.has(state)) found.set(state, lv)
    }
    return found
  }

  #switchLiveviews(): LiveviewInfo[] {
    const states = new Set([...this.#stateLiveviews().values()].map((lv) => lv.id))
    return this.#liveviews.filter((lv) => lv.name.startsWith(this.#deps.prefix) && lv.name.length > this.#deps.prefix.length && !states.has(lv.id))
  }

  #buildSecurity(): Scene {
    const accessory = new Accessory('Protect', uuid.generate(SECURITY_UUID_SEED))
    accessory.category = Categories.SECURITY_SYSTEM
    this.#writeInformation(accessory, 'Security System')
    const service = accessory.addService(Service.SecuritySystem, 'Protect')
    const scene: Scene = { accessory, writeFault: false }

    const HAP = Characteristic.SecuritySystemTargetState
    const target = service.getCharacteristic(HAP)
    // Only the states that exist in Protect (plus Off, which disarms all of them) are offered.
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState)
    current.onGet(() => {
      this.#throwIfFaulted(scene)
      return this.#derivedCurrent()
    })
    target.onGet(() => {
      this.#throwIfFaulted(scene)
      return this.#securityTarget ?? this.#derivedCurrent()
    })
    target.onSet((value: CharacteristicValue) => this.#setSecurity(scene, value as number))
    return scene
  }

  /** HAP: 0 Home (stay), 1 Away, 2 Night, 3 Off (disarmed). */
  #stateOf(value: number): SceneName | undefined {
    return STATES[value]
  }

  #publishSecurity(scene: Scene): void {
    const service = scene.accessory.getService(Service.SecuritySystem)!
    const views = this.#stateLiveviews()
    const valid = STATES.flatMap((s, i) => (s === 'Off' || views.has(s) ? [i] : []))
    const current = this.#derivedCurrent()
    if (this.#securityTarget === undefined || !valid.includes(this.#securityTarget)) this.#securityTarget = current
    // Move the value into the new valid set first: HAP warns when setProps leaves the stored value outside it.
    const target = service.getCharacteristic(Characteristic.SecuritySystemTargetState)
    target.updateValue(this.#securityTarget)
    target.setProps({ validValues: valid })

    this.#clearFaultIfSettled(scene, current)
    const faulted = this.#protectFault || scene.writeFault
    service.updateCharacteristic(Characteristic.StatusFault, faulted ? Characteristic.StatusFault.GENERAL_FAULT : Characteristic.StatusFault.NO_FAULT)
    if (this.#protectFault) return
    service.updateCharacteristic(Characteristic.SecuritySystemCurrentState, current)
  }

  #derivedCurrent(): number {
    const views = this.#stateLiveviews()
    const isArmed = (id: string): boolean => {
      const mode = this.#camera(id)?.recordingMode
      return mode !== undefined && mode !== 'never'
    }
    const armed = (lv: LiveviewInfo): boolean => lv.cameraIds.length > 0 && lv.cameraIds.every(isArmed)
    const anyArmed = [...views.values()].some((lv) => lv.cameraIds.some(isArmed))
    const off = STATES.indexOf('Off')
    if (!anyArmed) return off
    const order: SceneName[] = ['Away', 'Night', 'Home']
    const preferred = this.#securityTarget === undefined ? undefined : this.#stateOf(this.#securityTarget)
    for (const state of preferred && preferred !== 'Off' ? [preferred, ...order] : order) {
      const lv = views.get(state)
      if (lv && armed(lv)) return STATES.indexOf(state)
    }
    return off
  }

  async #setSecurity(scene: Scene, value: number): Promise<void> {
    const state = this.#stateOf(value)
    if (state === undefined) throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
    const views = this.#stateLiveviews()
    let cameraIds: string[]
    let mode: RecordingMode
    if (state === 'Off') {
      cameraIds = [...new Set([...views.values()].flatMap((lv) => lv.cameraIds))]
      mode = 'never'
    } else {
      const lv = views.get(state)
      if (!lv) throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
      cameraIds = lv.cameraIds
      mode = this.#deps.onMode
    }
    const previous = this.#securityTarget
    this.#securityTarget = value
    scene.requested = state === 'Off' ? 'off' : 'on'
    try {
      await this.#apply(scene, cameraIds, mode, `security system -> ${state}`)
    } catch (err) {
      this.#securityTarget = previous // the request did not (fully) happen: do not claim it as the target
      this.refresh()
      throw err
    }
  }

  // ---- switches ----------------------------------------------------------------------------------------------------

  #buildSwitch(name: string): Scene {
    const accessory = new Accessory(name, sceneUuid(name))
    accessory.category = Categories.SWITCH
    this.#writeInformation(accessory, 'Liveview Switch')
    const service = accessory.addService(Service.Switch, name)
    const scene: Scene = { accessory, switchName: name, writeFault: false }
    const on = service.getCharacteristic(Characteristic.On)
    on.onGet(() => {
      this.#throwIfFaulted(scene)
      return this.#switchOn(name)
    })
    on.onSet(async (value: CharacteristicValue) => {
      const wantOn = value === true
      const lv = this.#liveviews.find((l) => l.name === name)
      if (!lv) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      scene.requested = wantOn ? 'on' : 'off'
      await this.#apply(scene, lv.cameraIds, wantOn ? this.#deps.onMode : 'never', `switch "${name}" -> ${wantOn ? 'on' : 'off'}`)
    })
    return scene
  }

  #publishSwitch(scene: Scene): void {
    const service = scene.accessory.getService(Service.Switch)!
    this.#clearFaultIfSettled(scene, this.#switchOn(scene.switchName!) ? 1 : 0)
    if (this.#protectFault || scene.writeFault) {
      service.getCharacteristic(Characteristic.On).updateValue(new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      return
    }
    service.getCharacteristic(Characteristic.On).updateValue(this.#switchOn(scene.switchName!))
  }

  #switchOn(name: string): boolean {
    const lv = this.#liveviews.find((l) => l.name === name)
    if (!lv) return false
    return lv.cameraIds.length > 0 && lv.cameraIds.every((id) => {
      const mode = this.#camera(id)?.recordingMode
      return mode !== undefined && mode !== 'never'
    })
  }

  // ---- shared ------------------------------------------------------------------------------------------------------

  /** Serialised across all scenes: one PATCH at a time, in camera order, stopping at the first failure. */
  #apply(scene: Scene, cameraIds: string[], mode: RecordingMode, what: string): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.#protectFault) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      for (const id of cameraIds) {
        const camera = this.#camera(id)
        if (!camera || camera.recordingMode === mode) continue // unknown camera, or already there: no write
        try {
          await this.#deps.source.setRecordingMode(id, mode)
        } catch (err) {
          this.#log.warn(`${what}: Protect rejected the change on "${camera.name}" (${errorMessage(err)}); remaining cameras left untouched`)
          scene.writeFault = true
          this.refresh()
          throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        }
      }
      scene.writeFault = false
      this.refresh()
    }
    const result = this.#chain.then(run, run)
    this.#chain = result.catch(() => undefined)
    return result
  }

  #clearFaultIfSettled(scene: Scene, shown: number): void {
    if (!scene.writeFault || scene.requested === undefined) return
    const settled = scene.switchName !== undefined ? (shown === 1) === (scene.requested === 'on') : (shown === 3) === (scene.requested === 'off')
    if (settled) scene.writeFault = false
  }

  #throwIfFaulted(scene: Scene): void {
    if (this.#protectFault || scene.writeFault) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  #camera(id: string): CameraInfo | undefined {
    return this.#deps.cameras().find((c) => c.id === id)
  }

  #writeInformation(accessory: Accessory, model: string): void {
    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Maisie')
      .setCharacteristic(Characteristic.Model, model)
      .setCharacteristic(Characteristic.SerialNumber, accessory.UUID)
  }
}
