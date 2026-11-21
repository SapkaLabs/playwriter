import { ConfigurationError, isRecord, mapURL } from './config.js'
import { PUBLIC_DERP_MAP } from './protocol.js'

export type DescriptorV1 = {
  v: 1
  transport: 'playwriter-tailcat'
  addr: string
  port: 1
  relayMode: 'public'
  derpMapURL: string
}
export type DescriptorV2 = {
  v: 2
  transport: 'playwriter-tailcat'
  addr: string
  port: 1
  shareId: string
  derpMapURL: string
  derpMapSha256: string
  regionId: number
}
export type Descriptor = DescriptorV1 | DescriptorV2
export function descriptorConfiguration(value: unknown, assertedURL?: string): Descriptor {
  if (!isRecord(value) || (value.v !== 1 && value.v !== 2))
    throw new ConfigurationError('DESCRIPTOR_VERSION', 'Unsupported descriptor version; update the controller')
  const d = value
  if (
    JSON.stringify(value).length > 16384 ||
    d.transport !== 'playwriter-tailcat' ||
    d.port !== 1 ||
    typeof d.addr !== 'string' ||
    !/^tc[A-Za-z0-9_-]{20,8192}$/.test(d.addr)
  )
    throw new ConfigurationError('DESCRIPTOR_INVALID', 'Invalid connection information')
  let descriptor: Descriptor
  if (d.v === 1) {
    if (d.relayMode !== 'public' || d.derpMapURL !== PUBLIC_DERP_MAP)
      throw new ConfigurationError('DESCRIPTOR_INVALID', 'Unsupported public Tailcat descriptor')
    descriptor = {
      v: 1,
      transport: d.transport,
      port: d.port,
      addr: d.addr,
      relayMode: d.relayMode,
      derpMapURL: d.derpMapURL,
    }
  } else if (
    typeof d.shareId !== 'string' ||
    typeof d.derpMapSha256 !== 'string' ||
    typeof d.derpMapURL !== 'string' ||
    typeof d.regionId !== 'number' ||
    !/^[a-f0-9]{32}$/.test(d.shareId) ||
    !/^[a-f0-9]{64}$/.test(d.derpMapSha256) ||
    !Number.isInteger(d.regionId) ||
    d.regionId <= 0 ||
    d.regionId > 2147483647 ||
    d.derpMapURL !== mapURL(d.derpMapURL)
  ) {
    throw new ConfigurationError('DESCRIPTOR_INVALID', 'Invalid connection configuration')
  } else {
    descriptor = {
      v: 2,
      transport: d.transport,
      addr: d.addr,
      port: d.port,
      shareId: d.shareId,
      derpMapURL: d.derpMapURL,
      derpMapSha256: d.derpMapSha256,
      regionId: d.regionId,
    }
  }
  if (assertedURL !== undefined && mapURL(assertedURL) !== d.derpMapURL)
    throw new ConfigurationError(
      'SERVER_MISMATCH',
      'Selected server conflicts with descriptor; use matching connection information',
    )
  return descriptor
}
export function validateSessionHello(d: DescriptorV2, value: unknown): number {
  const hello = isRecord(value) ? value : undefined
  if (
    !hello ||
    hello.descriptorVersion !== 2 ||
    hello.shareId !== d.shareId ||
    hello.derpMapURL !== d.derpMapURL ||
    hello.derpMapSha256 !== d.derpMapSha256 ||
    hello.regionId !== d.regionId ||
    !Number.isSafeInteger(hello.connectionGeneration) ||
    Number(hello.connectionGeneration) < 1
  )
    throw new ConfigurationError('SESSION_MISMATCH', 'Authenticated session does not match connection information')
  return Number(hello.connectionGeneration)
}
