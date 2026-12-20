import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Accessory, Bridge, Categories, Characteristic, HAPStorage, MDNSAdvertiser, Service, uuid } from '@homebridge/hap-nodejs'
import type { Config } from '../config.ts'
import { PortAllocator } from '../media/ports.ts'
import type { UdpSocketLike } from '../media/talkback.ts'
import type { FfmpegRunner } from '../media/ffmpeg-runner.ts'
import { TranscodeBudget } from '../media/stream-delegate.ts'
import { SnapshotCache } from '../protect/snapshot-cache.ts'
import { silentLog } from '../protect/types.ts'
import type {
  CameraInfo,
  ChimeInfo,
  DoorbellMessage,
  LiveviewInfo,
  Log,
  ProtectSource,
  ProtectStatus,
  ProtectUpdate,
  SensorInfo,
} from '../protect/types.ts'
import { CameraAccessory } from './camera-accessory.ts'
import { ChimeAccessory } from './chime-accessory.ts'
import { LiveviewAccessories } from './liveview-accessories.ts'
import { MotionSwitchStore } from './motion-switch-store.ts'
import { SensorAccessory } from './sensor-accessory.ts'
import { idSeed, setIdentityNamespace } from './identity.ts'


export type PublishFn = (bridge: Bridge, config: Config) => Promise<void>

export interface ProtectBridge {
  readonly bridge: Bridge
  /** Replaces the known camera list (bootstrap) and reconciles accessories with it. */
  syncCameras(cameras: CameraInfo[]): void
  /** Replaces the known sensor list (bootstrap) and reconciles sensor accessories with it. */
  syncSensors(sensors: SensorInfo[]): void
  /** Every sensor the bridge was told about. */
  knownSensors(): SensorInfo[]
  /** Replaces the known liveview list and reconciles scene accessories (security system, switches) with it. */
  syncLiveviews(liveviews: LiveviewInfo[]): void
  /** Replaces the known chime list and reconciles chime accessories with it. */
  syncChimes(chimes: ChimeInfo[]): void
  /** The LCD messages Protect offers; every doorbell gets one switch per message. */
  setDoorbellMessages(messages: DoorbellMessage[]): void
  /** Applies one realtime update: device changes reconcile accessories, motion/smart/tamper reach the sensors, a ring the doorbell. */
  applyUpdate(update: ProtectUpdate): void
  /** Every camera the bridge was told about, exposed or not. */
  knownCameras(): CameraInfo[]
  knownChimes(): ChimeInfo[]
  chimeAccessories(): Accessory[]
  setStatus(status: ProtectStatus): void
  publish(): Promise<void>
  unpublish(): Promise<void>
  cameraAccessories(): Accessory[]
  sensorAccessories(): Accessory[]
  /** The liveview scene accessories currently on the bridge. */
  sceneAccessories(): Accessory[]
  knownLiveviews(): LiveviewInfo[]
  activeStreams(): number
  /** Cameras, sensors and chimes currently reporting a fault ("No Response" in Home). */
  notRespondingCount(): number
  isPaired(): boolean
}

export interface ProtectBridgeDeps {
  config: Config
  source: ProtectSource
  runner: FfmpegRunner
  publish?: PublishFn
  /** Test seam for the UDP socket two-way audio listens on. */
  createUdpSocket?: () => UdpSocketLike
  log?: Log
}

/** The real publish: persisted pairing state under DATA_DIR, ciao mDNS, bound to the LAN IP (B7). */
export const publishWithCiao: PublishFn = async (bridge, config) => {
  const persist = join(config.dataDir, 'persist')
  mkdirSync(persist, { recursive: true })
  HAPStorage.setCustomStoragePath(persist)
  await bridge.publish({
    username: config.homekit.username,
    pincode: config.homekit.pin,
    port: config.homekit.port,
    category: Categories.BRIDGE,
    advertiser: MDNSAdvertiser.CIAO,
    ...(config.homekit.bind !== undefined && { bind: config.homekit.bind }),
  })
}

export function createProtectBridge(deps: ProtectBridgeDeps): ProtectBridge {
  const { config, source, runner } = deps
  const log = deps.log ?? silentLog
  const publishFn = deps.publish ?? publishWithCiao

  // Identity first: every accessory UUID below is derived from this namespace.
  setIdentityNamespace(config.homekit.uuidNamespace)
  const bridge = new Bridge(config.homekit.name, uuid.generate(idSeed('bridge')))
  bridge
    .getService(Service.AccessoryInformation)!
    .setCharacteristic(Characteristic.Manufacturer, 'homekit-protect')
    .setCharacteristic(Characteristic.Model, 'Protect Bridge')
    .setCharacteristic(Characteristic.SerialNumber, config.homekit.username)

  const ports = new PortAllocator()
  const transcodes = new TranscodeBudget(config.file.maxTranscodes)
  const snapshots = new SnapshotCache()
  const motionSwitchStore = new MotionSwitchStore(join(config.dataDir, 'motion-switch.json'), log)
  const cameras = new Map<string, CameraAccessory>() // keyed by MAC
  const sensors = new Map<string, SensorAccessory>() // keyed by MAC
  const chimes = new Map<string, ChimeAccessory>() // keyed by MAC
  let known: CameraInfo[] = []
  let knownSensorList: SensorInfo[] = []
  let knownLiveviews: LiveviewInfo[] = []
  let knownChimes: ChimeInfo[] = []
  let messages: DoorbellMessage[] = []
  let protectFault = false // the app mirrors source.status() into setStatus() before publishing

  const exposed = (camera: CameraInfo): boolean => {
    const override = config.file.cameras[camera.name]
    if (override?.hidden) return false
    const allow = config.file.enabledDevices
    if (allow === undefined || allow.length === 0) return true
    return allow.some((entry) => {
      const wanted = entry.toLowerCase()
      return wanted === camera.name.toLowerCase() || wanted === camera.mac.toLowerCase() || wanted === camera.id.toLowerCase()
    })
  }

  const accessoryById = (cameraId: string): CameraAccessory | undefined =>
    [...cameras.values()].find((camera) => camera.info.id === cameraId)

  const newAccessory = (info: CameraInfo): CameraAccessory => {
    const override = config.file.cameras[info.name]
    return new CameraAccessory(info, {
      source,
      runner,
      ports,
      transcodes,
      snapshots,
      motionSwitchStore,
      controlSettings: {
        recordingSwitches: override?.recordingSwitches ?? false,
        statusLightSwitch: override?.statusLightSwitch ?? false,
      },
      sensorSettings: {
        motionSwitch: override?.motionSwitch ?? config.file.motionSwitch,
        motionResetMs: config.file.motionResetSeconds * 1000,
        occupancyTimeoutMs: config.file.occupancyTimeoutSeconds * 1000,
      },
      log,
      ...(deps.createUdpSocket && { createUdpSocket: deps.createUdpSocket }),
      options: {
        ...(override?.maxWidth !== undefined && { maxWidth: override.maxWidth }),
        ...(override?.forceTranscode !== undefined && { forceTranscode: override.forceTranscode }),
        ...(override?.padToRequestedSize !== undefined && { padToRequestedSize: override.padToRequestedSize }),
        ...(override?.mainProfileOnly !== undefined && { mainProfileOnly: override.mainProfileOnly }),
      },
    })
  }

  const scenes = new LiveviewAccessories({
    source,
    cameras: () => known,
    prefix: config.file.liveviewPrefix,
    onMode: config.file.sceneOnMode,
    add: (accessory) => bridge.addBridgedAccessory(accessory),
    remove: (accessory) => bridge.removeBridgedAccessory(accessory),
    log,
  })

  /** Makes the accessories match `known` (filtered by the allowlist / hidden flags): add, update, remove. */
  const reconcile = (): void => {
    const wanted = new Map(known.filter(exposed).map((c) => [c.mac.toUpperCase(), c]))

    for (const [mac, info] of wanted) {
      const existing = cameras.get(mac)
      if (existing) {
        existing.update(info)
        continue
      }
      const camera = newAccessory(info)
      camera.setProtectFault(protectFault)
      camera.setDoorbellMessages(messages)
      cameras.set(mac, camera)
      bridge.addBridgedAccessory(camera.accessory)
      log.info(`exposing camera "${info.name}" (${info.model}, ${info.mac})`)
    }

    for (const [mac, camera] of [...cameras]) {
      if (wanted.has(mac)) continue
      camera.dispose()
      bridge.removeBridgedAccessory(camera.accessory)
      cameras.delete(mac)
      log.info(`removed camera "${camera.info.name}"`)
    }
    scenes.refresh() // scene state is derived from the cameras' recording modes
  }

  /** Makes the sensor accessories match `knownSensorList`: add, update, remove. */
  const reconcileSensors = (): void => {
    const wanted = new Map(knownSensorList.map((s) => [s.mac.toUpperCase(), s]))

    for (const [mac, info] of wanted) {
      const existing = sensors.get(mac)
      if (existing) {
        existing.update(info)
        continue
      }
      const sensor = new SensorAccessory(info)
      sensor.setProtectFault(protectFault)
      sensors.set(mac, sensor)
      bridge.addBridgedAccessory(sensor.accessory)
      log.info(`exposing sensor "${info.name}" (${info.model}, ${info.mac})`)
    }

    for (const [mac, sensor] of [...sensors]) {
      if (wanted.has(mac)) continue
      sensor.dispose()
      bridge.removeBridgedAccessory(sensor.accessory)
      sensors.delete(mac)
      log.info(`removed sensor "${sensor.info.name}"`)
    }
  }

  const reconcileChimes = (): void => {
    const wanted = new Map(knownChimes.map((c) => [c.mac.toUpperCase(), c]))

    for (const [mac, info] of wanted) {
      const existing = chimes.get(mac)
      if (existing) {
        existing.update(info)
        continue
      }
      const chime = new ChimeAccessory(info, { source, log })
      chime.setProtectFault(protectFault)
      chimes.set(mac, chime)
      bridge.addBridgedAccessory(chime.accessory)
      log.info(`exposing chime "${info.name}" (${info.model}, ${info.mac})`)
    }

    for (const [mac, chime] of [...chimes]) {
      if (wanted.has(mac)) continue
      chime.dispose()
      bridge.removeBridgedAccessory(chime.accessory)
      chimes.delete(mac)
      log.info(`removed chime "${chime.info.name}"`)
    }
  }

  const protectBridge: ProtectBridge = {
    bridge,

    syncCameras(list) {
      known = [...list]
      reconcile()
    },

    syncSensors(list) {
      knownSensorList = [...list]
      reconcileSensors()
    },

    knownSensors() {
      return [...knownSensorList]
    },

    syncLiveviews(list) {
      knownLiveviews = [...list]
      scenes.sync(knownLiveviews)
    },

    syncChimes(list) {
      knownChimes = [...list]
      reconcileChimes()
    },

    setDoorbellMessages(list) {
      messages = [...list]
      for (const camera of cameras.values()) camera.setDoorbellMessages(messages)
    },

    applyUpdate(update) {
      switch (update.kind) {
        case 'sensor':
          knownSensorList = [...knownSensorList.filter((s) => s.id !== update.sensor.id), update.sensor]
          return reconcileSensors()
        case 'sensorRemoved':
          knownSensorList = knownSensorList.filter((s) => s.id !== update.sensorId)
          return reconcileSensors()
        case 'liveviews':
          knownLiveviews = [...update.liveviews]
          return scenes.sync(knownLiveviews)
        case 'chime':
          knownChimes = knownChimes.map((c) => (c.id === update.chime.id ? update.chime : c))
          return reconcileChimes()
        case 'chimeAdded':
          knownChimes = [...knownChimes.filter((c) => c.id !== update.chime.id), update.chime]
          return reconcileChimes()
        case 'chimeRemoved':
          knownChimes = knownChimes.filter((c) => c.id !== update.chimeId)
          return reconcileChimes()
        case 'camera':
          known = known.map((c) => (c.id === update.camera.id ? update.camera : c))
          return reconcile()
        case 'cameraAdded':
          known = [...known.filter((c) => c.id !== update.camera.id), update.camera]
          return reconcile()
        case 'cameraRemoved':
          known = known.filter((c) => c.id !== update.cameraId)
          return reconcile()
        default:
          accessoryById(update.cameraId)?.applyEvent(update)
      }
    },

    knownLiveviews() {
      return [...knownLiveviews]
    },

    sceneAccessories() {
      return scenes.accessories()
    },

    knownCameras() {
      return [...known]
    },

    knownChimes() {
      return [...knownChimes]
    },

    chimeAccessories() {
      return [...chimes.values()].map((c) => c.accessory)
    },

    setStatus(status) {
      protectFault = status.state !== 'ok'
      for (const camera of cameras.values()) camera.setProtectFault(protectFault)
      for (const sensor of sensors.values()) sensor.setProtectFault(protectFault)
      scenes.setProtectFault(protectFault)
      for (const chime of chimes.values()) chime.setProtectFault(protectFault)
    },

    async publish() {
      await publishFn(bridge, config)
      log.info(`HomeKit bridge "${config.homekit.name}" published on port ${config.homekit.port}`)
    },

    async unpublish() {
      for (const camera of cameras.values()) camera.dispose()
      for (const sensor of sensors.values()) sensor.dispose()
      for (const chime of chimes.values()) chime.dispose()
      await bridge.unpublish()
    },

    cameraAccessories() {
      return [...cameras.values()].map((c) => c.accessory)
    },

    sensorAccessories() {
      return [...sensors.values()].map((s) => s.accessory)
    },

    activeStreams() {
      let total = 0
      for (const camera of cameras.values()) total += camera.delegate.activeStreams
      return total
    },

    notRespondingCount() {
      let total = 0
      for (const group of [cameras, sensors, chimes]) {
        for (const accessory of group.values()) if (accessory.faulted) total++
      }
      return total
    },

    isPaired() {
      // AccessoryInfo is hap-nodejs internal state, populated on publish; there is no public "am I paired" accessor.
      const info = (bridge as unknown as { _accessoryInfo?: { paired(): boolean } })._accessoryInfo
      return info?.paired() ?? false
    },
  }
  return protectBridge
}
