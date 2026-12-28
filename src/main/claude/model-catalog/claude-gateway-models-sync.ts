import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getMainHttpClient } from '../../network/http-client'
import { asPlainRecord } from '#shared/validation/plain-record'

const GATEWAY_SYNC_TIMEOUT_MS = 4_000
const GATEWAY_SYNC_COOLDOWN_MS = 2_000
const GATEWAY_MAX_RESPONSE_BYTES = 1024 * 1024

type GatewayModelEntry = {
  id: string
  display_name?: string
}

type GatewayCacheFile = {
  baseUrl: string
  fetchedAt: number
  models: GatewayModelEntry[]
}

type SyncState = {
  inFlight?: Promise<void>
  lastAttemptAt: number
}

const syncStates = new Map<string, SyncState>()

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isEnabledFlag(value: string | undefined): boolean {
  if (!value) {
    return false
  }
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

async function readSettingsEnv(path: string): Promise<Record<string, string>> {
  try {
    const parsed = asPlainRecord(JSON.parse(await readFile(path, 'utf8')))
    const env = asPlainRecord(parsed?.env)
    if (!env) {
      return {}
    }
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string') {
        result[key] = value
      }
    }
    return result
  } catch {
    return {}
  }
}

function parseCustomHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) {
    return {}
  }
  const headers: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) {
      continue
    }
    const name = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (name && value && !/[\r\n]/.test(name) && !/[\r\n]/.test(value)) {
      headers[name] = value
    }
  }
  return headers
}

function buildGatewayModelsUrl(rawBaseUrl: string): { baseUrl: string; modelsUrl: string } | null {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  if (parsed.hostname === 'api.anthropic.com') {
    return null
  }
  const modelsUrl = trimmed.endsWith('/v1') ? `${trimmed}/models` : `${trimmed}/v1/models`
  return { baseUrl: trimmed, modelsUrl }
}

function parseGatewayModelsPayload(payload: unknown): GatewayModelEntry[] {
  const root = asPlainRecord(payload)
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(root?.data)
      ? root.data
      : Array.isArray(root?.models)
        ? root.models
        : []
  const seen = new Set<string>()
  const models: GatewayModelEntry[] = []
  for (const item of rawList) {
    const row = asPlainRecord(item)
    const id = asNonEmptyString(row?.id)
    if (!id || seen.has(id)) {
      continue
    }
    seen.add(id)
    const displayName = asNonEmptyString(row?.display_name)
    models.push(displayName ? { id, display_name: displayName } : { id })
  }
  return models
}

async function readExistingGatewayCache(path: string): Promise<GatewayCacheFile | null> {
  try {
    const parsed = asPlainRecord(JSON.parse(await readFile(path, 'utf8')))
    const baseUrl = asNonEmptyString(parsed?.baseUrl)
    const fetchedAt = typeof parsed?.fetchedAt === 'number' ? parsed.fetchedAt : 0
    if (!baseUrl || !Array.isArray(parsed?.models)) {
      return null
    }
    return {
      baseUrl,
      fetchedAt,
      models: parseGatewayModelsPayload(parsed.models)
    }
  } catch {
    return null
  }
}

function sameModels(a: readonly GatewayModelEntry[], b: readonly GatewayModelEntry[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].display_name !== b[i].display_name) {
      return false
    }
  }
  return true
}

async function writeAtomicJson(path: string, content: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  const tempPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tempPath, content, { mode: 0o600 })
    await rename(tempPath, path)
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

async function readResponseJsonWithinLimit(response: Response): Promise<unknown> {
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > GATEWAY_MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > GATEWAY_MAX_RESPONSE_BYTES) {
    return null
  }
  const parsed: unknown = JSON.parse(text)
  return parsed
}

export async function syncClaudeGatewayModelsCache(options: {
  configDir: string
  env: Readonly<Record<string, string | undefined>>
  signal?: AbortSignal
}): Promise<void> {
  const { configDir, env, signal } = options
  if (signal?.aborted) {
    return
  }
  const [userSettingsEnv, localSettingsEnv] = await Promise.all([
    readSettingsEnv(join(configDir, 'settings.json')),
    readSettingsEnv(join(configDir, 'settings.local.json'))
  ])
  const effectiveEnv: Record<string, string | undefined> = {
    ...env,
    ...userSettingsEnv,
    ...localSettingsEnv
  }
  if (!isEnabledFlag(effectiveEnv.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY)) {
    return
  }
  const rawBaseUrl = effectiveEnv.ANTHROPIC_BASE_URL
  const endpoints = rawBaseUrl ? buildGatewayModelsUrl(rawBaseUrl) : null
  if (!endpoints) {
    return
  }
  const key = `${configDir}\u0000${endpoints.baseUrl}`
  const state = syncStates.get(key) ?? { lastAttemptAt: 0 }
  syncStates.set(key, state)
  if (state.inFlight) {
    await state.inFlight
    return
  }
  if (Date.now() - state.lastAttemptAt < GATEWAY_SYNC_COOLDOWN_MS) {
    return
  }
  const run = async (): Promise<void> => {
    state.lastAttemptAt = Date.now()
    const headers: Record<string, string> = {
      ...parseCustomHeaders(effectiveEnv.ANTHROPIC_CUSTOM_HEADERS),
      Accept: 'application/json',
      'anthropic-version': '2023-06-01'
    }
    const authToken = asNonEmptyString(effectiveEnv.ANTHROPIC_AUTH_TOKEN)
    const apiKey = asNonEmptyString(effectiveEnv.ANTHROPIC_API_KEY)
    if (authToken && !/[\r\n]/.test(authToken)) {
      headers.Authorization = `Bearer ${authToken}`
    }
    if (apiKey && !/[\r\n]/.test(apiKey)) {
      headers['x-api-key'] = apiKey
    }
    const timeoutSignal = AbortSignal.timeout(GATEWAY_SYNC_TIMEOUT_MS)
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    let response: Response
    try {
      response = await getMainHttpClient().fetch(endpoints.modelsUrl, {
        method: 'GET',
        headers,
        redirect: 'error',
        credentials: 'omit',
        signal: requestSignal
      })
    } catch {
      return
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return
    }
    let models: GatewayModelEntry[]
    try {
      models = parseGatewayModelsPayload(await readResponseJsonWithinLimit(response))
    } catch {
      return
    }
    if (models.length === 0) {
      return
    }
    const cachePath = join(configDir, 'cache', 'gateway-models.json')
    const existing = await readExistingGatewayCache(cachePath)
    if (existing && existing.baseUrl === endpoints.baseUrl && sameModels(existing.models, models)) {
      return
    }
    const nextCache: GatewayCacheFile = {
      baseUrl: endpoints.baseUrl,
      fetchedAt: Date.now(),
      models
    }
    await writeAtomicJson(cachePath, JSON.stringify(nextCache)).catch(() => undefined)
  }
  const task = run().finally(() => {
    if (state.inFlight === task) {
      state.inFlight = undefined
    }
  })
  state.inFlight = task
  await task
}
