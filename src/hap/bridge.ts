import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Accessory, Bridge, Categories, Characteristic, HAPStorage, MDNSAdvertiser, Service, uuid } from '@homebridge/hap-nodejs'
import type { Config } from '../config.ts'
import { PortAllocator } from '../media/ports.ts'
import type { FfmpegRunner } from '../media/ffmpeg-runner.ts'
import { TranscodeBudget } from '../media/stream-delegate.ts'
import { SnapshotCache } from '../protect/snapshot-cache.ts'
import { silentLog } from '../protect/types.ts'
import type { CameraInfo, Log, ProtectSource, ProtectStatus, ProtectUpdate } from '../protect/types.ts'
import { CameraAccessory } from './camera-accessory.ts'
import { MotionSwitchStore } from './motion-switch-store.ts'

export const BRIDGE_NAME = 'Maisie Protect'

export type PublishFn = (bridge: Bridge, config: Config) => Promise<void>

export interface ProtectBridge {
  readonly bridge: Bridge
  /** Replaces the known camera list (bootstrap) and reconciles accessories with it. */
  syncCameras(cameras: CameraInfo[]): void
  /** Applies one realtime update: device changes reconcile accessories, motion/smart/tamper reach the sensors. */
  applyUpdate(update: ProtectUpdate): void
  /** Every camera the bridge was told about, exposed or not. */
  knownCameras(): CameraInfo[]
  setStatus(status: ProtectStatus): void
  publish(): Promise<void>
  unpublish(): Promise<void>
  cameraAccessories(): Accessory[]
  activeStreams(): number
  isPaired(): boolean
}

export interface ProtectBridgeDeps {
  config: Config
  source: ProtectSource
  runner: FfmpegRunner
  publish?: PublishFn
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

  const bridge = new Bridge(BRIDGE_NAME, uuid.generate('maisie-protect:bridge'))
  bridge
    .getService(Service.AccessoryInformation)!
    .setCharacteristic(Characteristic.Manufacturer, 'Maisie')
    .setCharacteristic(Characteristic.Model, 'Protect Bridge')
    .setCharacteristic(Characteristic.SerialNumber, config.homekit.username)

  const ports = new PortAllocator()
  const transcodes = new TranscodeBudget(config.file.maxTranscodes)
  const snapshots = new SnapshotCache()
  const motionSwitchStore = new MotionSwitchStore(join(config.dataDir, 'motion-switch.json'), log)
  const cameras = new Map<string, CameraAccessory>() // keyed by MAC
  let known: CameraInfo[] = []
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
      sensorSettings: {
        motionSwitch: override?.motionSwitch ?? config.file.motionSwitch,
        motionResetMs: config.file.motionResetSeconds * 1000,
        occupancyTimeoutMs: config.file.occupancyTimeoutSeconds * 1000,
      },
      log,
      options: {
        ...(override?.maxWidth !== undefined && { maxWidth: override.maxWidth }),
        ...(override?.forceTranscode !== undefined && { forceTranscode: override.forceTranscode }),
      },
    })
  }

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
  }

  const protectBridge: ProtectBridge = {
    bridge,

    syncCameras(list) {
      known = [...list]
      reconcile()
    },

    applyUpdate(update) {
      switch (update.kind) {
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

    knownCameras() {
      return [...known]
    },

    setStatus(status) {
      protectFault = status.state !== 'ok'
      for (const camera of cameras.values()) camera.setProtectFault(protectFault)
    },

    async publish() {
      await publishFn(bridge, config)
      log.info(`HomeKit bridge "${BRIDGE_NAME}" published on port ${config.homekit.port}`)
    },

    async unpublish() {
      for (const camera of cameras.values()) camera.dispose()
      await bridge.unpublish()
    },

    cameraAccessories() {
      return [...cameras.values()].map((c) => c.accessory)
    },

    activeStreams() {
      let total = 0
      for (const camera of cameras.values()) total += camera.delegate.activeStreams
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
