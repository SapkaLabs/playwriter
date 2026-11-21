/** Shared browser/CLI configuration. Stores contain no connection capabilities. */
import { PUBLIC_DERP_MAP } from './protocol.js'

export class ConfigurationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`)
  }
}
export function configurationError(error: unknown): string {
  return error instanceof ConfigurationError ? error.message : 'CONFIG_INVALID: Configuration operation failed'
}
export function mapURL(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !/^https:\/\//i.test(value) ||
    /[\\\s\u0000-\u001f\u007f]/u.test(value) ||
    /%(?![0-9a-f]{2})/i.test(value)
  )
    throw new ConfigurationError('MAP_URL_INVALID', 'Supply an absolute HTTPS DERP-map URL, not a relay hostname')
  try {
    const url = new URL(value)
    if (
      !url.hostname ||
      url.port === '0' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      value.includes('?') ||
      value.includes('#')
    )
      throw new Error()
    return url.href
  } catch {
    throw new ConfigurationError(
      'MAP_URL_INVALID',
      'Supply an absolute HTTPS DERP-map URL without credentials, query or fragment',
    )
  }
}
function profileName(value: unknown): string {
  if (typeof value !== 'string') throw new ConfigurationError('CONFIG_INVALID', 'A profile name is required')
  const name = value.trim().normalize('NFC')
  if (!name || Array.from(name).length > 64 || /[\u0000-\u001f\u007f-\u009f]/u.test(name))
    throw new ConfigurationError('CONFIG_INVALID', 'Profile names must contain 1–64 characters without controls')
  return name
}
export type ServerProfile = { id: string; name: string; derpMapURL: string; revision: number }
export type Profiles = { v: 1; revision: number; selectedProfileId: string | null; profiles: ServerProfile[] }
export type ProfileMutation = {
  action: 'add' | 'edit' | 'remove' | 'select'
  expectedRevision: number
  id?: string | null
  name?: string
  derpMapURL?: string
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
export function validateProfiles(value: unknown): Profiles {
  const invalid = () =>
    new ConfigurationError('CONFIG_INVALID', 'Saved profile configuration is invalid; it was not reset')
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    !revision(value.revision) ||
    !Array.isArray(value.profiles) ||
    value.profiles.length > 256
  )
    throw invalid()
  const ids = new Set<string>(),
    names = new Set<string>()
  const profiles: ServerProfile[] = []
  for (const item of value.profiles) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      !/^[a-f0-9-]{16,64}$/.test(item.id) ||
      ids.has(item.id) ||
      !revision(item.revision)
    )
      throw invalid()
    const name = profileName(item.name),
      derpMapURL = mapURL(item.derpMapURL)
    if (item.name !== name || item.derpMapURL !== derpMapURL || names.has(name.toLowerCase())) throw invalid()
    ids.add(item.id)
    names.add(name.toLowerCase())
    profiles.push({ id: item.id, name, derpMapURL, revision: item.revision })
  }
  const { selectedProfileId } = value
  if (selectedProfileId !== null && (typeof selectedProfileId !== 'string' || !ids.has(selectedProfileId)))
    throw new ConfigurationError('CONFIG_INVALID', 'Selected profile does not exist')
  return { v: 1, revision: value.revision, profiles, selectedProfileId }
}

export function parseProfileMutation(value: unknown): ProfileMutation {
  const invalid = () => new ConfigurationError('CONFIG_INVALID', 'Invalid server edit')
  if (!isRecord(value) || !revision(value.expectedRevision)) throw invalid()
  const { action, expectedRevision, id } = value
  if (action === 'add')
    return { action, expectedRevision, name: profileName(value.name), derpMapURL: mapURL(value.derpMapURL) }
  if (action === 'select' && id === null) return { action, expectedRevision, id }
  if (typeof id !== 'string' || !/^[a-f0-9-]{16,64}$/.test(id)) throw invalid()
  if (action === 'select' || action === 'remove') return { action, expectedRevision, id }
  if (action === 'edit')
    return {
      action,
      expectedRevision,
      id,
      name: value.name === undefined ? undefined : profileName(value.name),
      derpMapURL: value.derpMapURL === undefined ? undefined : mapURL(value.derpMapURL),
    }
  throw invalid()
}
export function findProfile(data: Profiles, reference?: string | null): ServerProfile {
  // IDs are authoritative. An editable name that happens to equal another
  // profile's ID must never redirect selection to a different server.
  const p =
    data.profiles.find((p) => p.id === (reference ?? data.selectedProfileId)) ??
    (reference
      ? data.profiles.find((p) => p.name.toLowerCase() === reference.normalize('NFC').toLowerCase())
      : undefined)
  if (!p)
    throw new ConfigurationError(reference ? 'PROFILE_NOT_FOUND' : 'PROFILE_REQUIRED', 'Select or add a server profile')
  return p
}
export class ProfileStore {
  private queue: Promise<unknown> = Promise.resolve()
  constructor(private storage: { read(): Promise<unknown>; write(value: Profiles): Promise<void> }) {}
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work)
    this.queue = result.catch(() => {})
    return result
  }
  private async load(): Promise<Profiles> {
    const value = await this.storage.read()
    if (value !== undefined) return validateProfiles(value)
    const id = crypto.randomUUID()
    const data: Profiles = {
      v: 1,
      revision: 0,
      selectedProfileId: id,
      profiles: [{ id, name: 'Public', derpMapURL: PUBLIC_DERP_MAP, revision: 0 }],
    }
    await this.save(data)
    return data
  }
  private async save(data: Profiles): Promise<void> {
    try {
      await this.storage.write(validateProfiles(data))
    } catch (e) {
      if (e instanceof ConfigurationError) throw e
      throw new ConfigurationError('CONFIG_WRITE_FAILED', 'Could not save profiles; previous settings retained')
    }
  }
  read(): Promise<Profiles> {
    return this.serial(() => this.load())
  }
  update(change: ProfileMutation, beforeSave?: () => Promise<void>): Promise<Profiles> {
    return this.serial(async () => {
      const data = await this.load()
      if (change.expectedRevision !== data.revision)
        throw new ConfigurationError('CONFIG_CONFLICT', 'Profiles changed; reload before saving')
      if (change.action === 'add') {
        data.profiles.push({
          id: crypto.randomUUID(),
          name: profileName(change.name),
          derpMapURL: mapURL(change.derpMapURL),
          revision: 0,
        })
      } else if (change.action === 'select') {
        data.selectedProfileId = change.id === null ? null : findProfile(data, change.id).id
      } else if (change.action === 'edit' || change.action === 'remove') {
        const p = findProfile(data, change.id)
        if (change.action === 'remove') {
          data.profiles = data.profiles.filter((other) => other.id !== p.id)
          if (data.selectedProfileId === p.id) data.selectedProfileId = null
        } else {
          if (change.name !== undefined) p.name = profileName(change.name)
          if (change.derpMapURL !== undefined) p.derpMapURL = mapURL(change.derpMapURL)
          p.revision++
        }
      } else throw new ConfigurationError('CONFIG_INVALID', 'Unknown profile action')
      data.revision++
      if (beforeSave) {
        validateProfiles(data)
        await beforeSave()
      }
      await this.save(data)
      return structuredClone(data)
    })
  }
}
