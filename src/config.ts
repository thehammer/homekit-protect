import { readFileSync } from 'node:fs'
import { z } from 'zod'

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export interface FileConfig {
  /** Camera names (case-insensitive), MACs or Protect ids to expose. Absent or empty = expose everything. */
  enabledDevices?: string[]
  /** Per-camera overrides, keyed by camera name. */
  cameras: Record<
    string,
    {
      hidden?: boolean
      maxWidth?: number
      forceTranscode?: boolean
      /** Letterbox/pillarbox transcoded live views to exactly the size HomeKit asked for (some Apple TVs reject a different picture size). */
      padToRequestedSize?: boolean
      /** Advertise only the Main H.264 profile and only sizes whose height is a whole number of macroblocks (an Apple TV asks for the smallest offer and shows no video if it cannot decode it). */
      mainProfileOnly?: boolean
      motionSwitch?: boolean
      /** Opt-in (writes to Protect): three switches, Always / Detections / Never, for the camera's recording mode. */
      recordingSwitches?: boolean
      /** Opt-in (writes to Protect): a switch for the camera's status light. */
      statusLightSwitch?: boolean
    }
  >
  /** Expose a per-camera "Motion Events" switch that turns HomeKit motion/occupancy events on and off. Per-camera `motionSwitch` overrides. */
  motionSwitch: boolean
  /** Fallback: a motion or smart-detect sensor clears this long after the last event if Protect never says the motion ended. */
  motionResetSeconds: number
  /** The occupancy sensor clears this long after the last motion or smart detect (HBUP default: 300). */
  occupancyTimeoutSeconds: number
  /** Q3 (a): only liveviews whose name starts with this become scenes ("Protect-Away|Home|Night|Off" = one security system, any other = a switch). */
  liveviewPrefix: string
  /** The recording mode a scene "on" / armed state writes to its cameras ("off" always writes "never"). */
  sceneOnMode: 'always' | 'detections'
  /** B6: hard cap on concurrent libx264 transcodes. */
  maxTranscodes: number
}

export interface Config {
  protect: { host: string; username: string; password: string; verifyTls: boolean }
  homekit: {
    pin: string
    username: string
    port: number
    bind?: string
    /** Name of the bridge as Home shows it (and the mDNS service name). */
    name: string
    /** Seed for every accessory UUID. Changing it makes HomeKit treat all accessories as new. */
    uuidNamespace: string
  }
  healthPort: number
  /** Broker URL (with credentials) for the status topic; absent = MQTT status publishing disabled. */
  mqttUrl?: string
  dataDir: string
  file: FileConfig
}

const portSchema = z.coerce.number().int().min(0).max(65535) // 0 = let the OS pick (tests)

const envSchema = z.object({
  PROTECT_HOST: z.string().min(1, 'is required'),
  HOMEKIT_PROTECT_USERNAME: z.string().min(1, 'is required'),
  HOMEKIT_PROTECT_PASSWORD: z.string().min(1, 'is required'),
  // UniFi OS uses a self-signed certificate on the LAN. Set true only if PROTECT_HOST is a name the certificate covers.
  PROTECT_VERIFY_TLS: z.enum(['true', 'false']).default('false'),
  HOMEKIT_PIN: z.string().regex(/^\d{3}-\d{2}-\d{3}$/, 'must look like 031-45-154 (XXX-XX-XXX, digits only)'),
  HOMEKIT_USERNAME: z
    .string()
    .regex(/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/, 'must be a MAC-style id like 0E:4A:B5:00:00:01'),
  HOMEKIT_PORT: portSchema.default(51830),
  HOMEKIT_BIND: z.string().min(1).optional(),
  HOMEKIT_BRIDGE_NAME: z.string().min(1).default('Protect Bridge'),
  // Identity, not a label: accessory UUIDs are derived from it. Set it once and never change it on a paired bridge.
  HOMEKIT_UUID_NAMESPACE: z.string().min(1).default('homekit-protect'),
  HEALTH_PORT: z.coerce.number().int().min(0).max(65535).default(5057),
  // Empty (the .env.example default) means "no MQTT status topic".
  HOMEKIT_MQTT_PASSWORD: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
  HOMEKIT_MQTT_HOST: z.string().min(1).default('127.0.0.1'),
  HOMEKIT_MQTT_PORT: portSchema.default(1883),
  DATA_DIR: z.string().min(1).default('/data'),
})

const fileSchema = z.object({
  enabledDevices: z.array(z.string()).optional(),
  cameras: z
    .record(
      z.string(),
      z.object({
        hidden: z.boolean().optional(),
        maxWidth: z.number().int().positive().optional(),
        forceTranscode: z.boolean().optional(),
        padToRequestedSize: z.boolean().optional(),
        mainProfileOnly: z.boolean().optional(),
        motionSwitch: z.boolean().optional(),
        recordingSwitches: z.boolean().optional(),
        statusLightSwitch: z.boolean().optional(),
      }),
    )
    .default({}),
  motionSwitch: z.boolean().default(false),
  motionResetSeconds: z.number().positive().default(30),
  occupancyTimeoutSeconds: z.number().positive().default(300),
  liveviewPrefix: z.string().min(1).default('Protect-'),
  sceneOnMode: z.enum(['always', 'detections']).default('detections'),
  maxTranscodes: z.number().int().min(0).default(4),
})

function describe(error: z.ZodError, prefix: string): string {
  return error.issues.map((i) => `${prefix}${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
}

export function loadConfig(env: Record<string, string | undefined>, file?: unknown): Config {
  // Empty strings in .env mean "unset" (the .env.example ships placeholders like `HOMEKIT_BIND=`).
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''))
  const parsedEnv = envSchema.safeParse(cleaned)
  if (!parsedEnv.success) {
    throw new ConfigError(`Invalid environment: ${describe(parsedEnv.error, '')}`)
  }
  const parsedFile = fileSchema.safeParse(file ?? {})
  if (!parsedFile.success) {
    throw new ConfigError(`Invalid homekit-protect.json: ${describe(parsedFile.error, '')}`)
  }
  const e = parsedEnv.data
  const f = parsedFile.data
  return {
    protect: { host: e.PROTECT_HOST, username: e.HOMEKIT_PROTECT_USERNAME, password: e.HOMEKIT_PROTECT_PASSWORD, verifyTls: e.PROTECT_VERIFY_TLS === 'true' },
    homekit: {
      pin: e.HOMEKIT_PIN,
      username: e.HOMEKIT_USERNAME.toUpperCase(),
      port: e.HOMEKIT_PORT,
      name: e.HOMEKIT_BRIDGE_NAME,
      uuidNamespace: e.HOMEKIT_UUID_NAMESPACE,
      ...(e.HOMEKIT_BIND !== undefined && { bind: e.HOMEKIT_BIND }),
    },
    healthPort: e.HEALTH_PORT,
    ...(e.HOMEKIT_MQTT_PASSWORD !== undefined && {
      mqttUrl: `mqtt://homekit:${encodeURIComponent(e.HOMEKIT_MQTT_PASSWORD)}@${e.HOMEKIT_MQTT_HOST}:${e.HOMEKIT_MQTT_PORT}`,
    }),
    dataDir: e.DATA_DIR,
    file: {
      ...(f.enabledDevices !== undefined && { enabledDevices: f.enabledDevices }),
      cameras: f.cameras,
      maxTranscodes: f.maxTranscodes,
      liveviewPrefix: f.liveviewPrefix,
      sceneOnMode: f.sceneOnMode,
      motionSwitch: f.motionSwitch,
      motionResetSeconds: f.motionResetSeconds,
      occupancyTimeoutSeconds: f.occupancyTimeoutSeconds,
    },
  }
}

/** Reads the optional JSON config file. A missing file is fine; a malformed one is a ConfigError. */
export function readConfigFile(path: string): unknown {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    throw new ConfigError(`${path} is not valid JSON: ${(err as Error).message}`)
  }
}
