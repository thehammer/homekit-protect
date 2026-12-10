/*
 * Accessory identity. Every accessory UUID is derived from a namespace string plus what identifies the device (its MAC, the
 * liveview name, ...). HomeKit keys rooms, names and automations on those UUIDs, so the namespace is set once at startup from
 * HOMEKIT_UUID_NAMESPACE and must never change on a bridge that is already paired.
 */

let namespace = 'homekit-protect'

export function setIdentityNamespace(value: string): void {
  namespace = value
}

/** The string fed to `uuid.generate`: `<namespace>:<part>:<part>...`. */
export function idSeed(...parts: string[]): string {
  return [namespace, ...parts].join(':')
}
