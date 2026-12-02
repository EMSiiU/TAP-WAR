import { toApiUrl } from '../game/serverUrl.ts'

export type AdminEventLevel = 'info' | 'warn' | 'error'
export type AdminEventCategory = 'room' | 'auth' | 'admin' | 'system'

export type AdminEvent = {
  id: number
  at: string
  level: AdminEventLevel
  category: AdminEventCategory
  message: string
}

export type ResourceSample = {
  at: number
  cpuPercent: number
  rssMb: number
  heapUsedMb: number
  heapTotalMb: number
  externalMb: number
  systemMemUsedPercent: number
  eventLoopLagMeanMs: number
  eventLoopLagP95Ms: number
  activeRooms: number
  activePlayers: number
  activeBots: number
  activeBullets: number
  tickAvgMs: number
  tickP95Ms: number
  inputsPerSec: number
}

export type AdminPlayerSnapshot = {
  sessionId: string
  accountIdShort: string
  name: string
  skin: string
  team: string
  teamColor: string
  hp: number
  isDead: boolean
  kills: number
  deaths: number
  weaponType: string
  ammo: number
  maxAmmo: number
  dashes: number
  isHost: boolean
  connectedAt: string
  lastInputAgoMs: number | null
  tokenExpiresInSec: number | null
}

export type AdminRoomSnapshot = {
  roomId: string
  code: string
  name: string
  gameMode: string
  environment: string
  mapSize: string
  isPrivate: boolean
  phase: string
  clients: number
  maxClients: number
  spectators?: number
  bots: number
  bullets: number
  pickups: number
  powerUps: number
  timeRemaining: number
  killsToWin: number
  hostName: string
  isPaused: boolean
  createdAt: string
  startedAt: string
  players: AdminPlayerSnapshot[]
}

export type MaintenanceState = {
  enabled: boolean
  message: string
}

export type ResultStoreStatus = {
  configured: boolean
  pendingCount: number
  busyCount: number
  pendingMatchIds: string[]
  lastSuccessAt: string | null
  lastErrorAt: string | null
  lastErrorMessage: string | null
}

export type AdminCounters = {
  authSuccessTotal: number
  authFailedTotal: number
  rateLimitMatchmakeBlocked: number
  rateLimitApiBlocked: number
  matchesStartedTotal: number
  matchesFinishedTotal: number
  adminActionsTotal: number
}

export type AdminOverviewResponse = {
  server: {
    startedAt: string
    uptimeSec: number
    nodeVersion: string
    platform: string
    cpuCores: number
    isProduction: boolean
    maxActiveRooms: number
    maintenance: MaintenanceState
  }
  resources: ResourceSample & {
    tickMaxMs: number
    systemTotalMemMb: number
    systemFreeMemMb: number
  }
  history: ResourceSample[]
  rooms: AdminRoomSnapshot[]
  counters: AdminCounters
  resultsStore: ResultStoreStatus
  recentEvents: AdminEvent[]
}

export type AdminAccessResponse = {
  isAdmin: boolean
  username?: string
}

export type ModerationActionKind =
  | 'suspend'
  | 'lift'
  | 'kick'
  | 'room_close'
  | 'storage_cleanup'

export type AccountSuspension = {
  id: string
  accountId: string | null
  username: string | null
  reason: string
  createdAt: string
  createdBy: string
  expiresAt: string | null
  active: boolean
  liftedAt: string | null
  liftedBy: string | null
}

export type ModerationLogEntry = {
  id: string
  at: string
  kind: ModerationActionKind
  actor: string
  target: string
  detail: string
}

export type ModerationSnapshot = {
  activeSuspensions: AccountSuspension[]
  history: ModerationLogEntry[]
}

export type BucketCleanupReport = {
  bucket: 'avatars' | 'emotes'
  scannedFiles: number
  referencedFiles: number
  orphanFiles: number
  deletedFiles: number
  skippedRecent: number
  sampleOrphanPaths: string[]
  errors: string[]
}

export type StorageCleanupReport = {
  at: string
  dryRun: boolean
  minAgeMinutes: number
  totalDeleted: number
  totalOrphans: number
  buckets: BucketCleanupReport[]
}

export type StorageCleanupServiceStatus = {
  configured: boolean
  intervalHours: number
  running: boolean
  lastRunAt: string | null
  lastReport: StorageCleanupReport | null
  lastError: string | null
}

export class AdminApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function authHeaders(token: string, hasJsonBody = false): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(hasJsonBody ? { 'Content-Type': 'application/json' } : {}),
  }
}

async function parseJsonOrError<T>(response: Response): Promise<T> {
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : `Error HTTP ${response.status}`
    throw new AdminApiError(response.status, message)
  }
  return payload as T
}

export async function checkAdminAccess(
  serverUrl: string,
  token: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<AdminAccessResponse> {
  if (!token) return { isAdmin: false }
  try {
    const response = await fetcher(toApiUrl(serverUrl, '/api/admin/me'), {
      method: 'GET',
      headers: authHeaders(token),
    })
    if (!response.ok) return { isAdmin: false }
    const data = (await response.json()) as { isAdmin?: unknown; username?: unknown }
    return {
      isAdmin: data.isAdmin === true,
      ...(typeof data.username === 'string' ? { username: data.username } : {}),
    }
  } catch {
    return { isAdmin: false }
  }
}

export async function fetchAdminOverview(
  serverUrl: string,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<AdminOverviewResponse> {
  const response = await fetcher(toApiUrl(serverUrl, '/api/admin/overview'), {
    method: 'GET',
    headers: authHeaders(token),
  })
  return parseJsonOrError<AdminOverviewResponse>(response)
}

export async function kickRoomPlayer(
  serverUrl: string,
  token: string,
  roomCode: string,
  sessionId: string,
  reason?: string,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; roomCode: string; sessionId: string; playerName: string }> {
  const response = await fetcher(
    toApiUrl(serverUrl, `/api/admin/rooms/${encodeURIComponent(roomCode)}/kick`),
    {
      method: 'POST',
      headers: authHeaders(token, true),
      body: JSON.stringify({ sessionId, ...(reason ? { reason } : {}) }),
    },
  )
  return parseJsonOrError(response)
}

export async function closeAdminRoom(
  serverUrl: string,
  token: string,
  roomCode: string,
  reason?: string,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; roomCode: string }> {
  const response = await fetcher(
    toApiUrl(serverUrl, `/api/admin/rooms/${encodeURIComponent(roomCode)}/close`),
    {
      method: 'POST',
      headers: authHeaders(token, true),
      body: JSON.stringify(reason ? { reason } : {}),
    },
  )
  return parseJsonOrError(response)
}

export async function sendAdminAnnouncement(
  serverUrl: string,
  token: string,
  payload: { message: string; roomCode?: string; durationMs?: number },
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; deliveredRooms: number }> {
  const response = await fetcher(toApiUrl(serverUrl, '/api/admin/announce'), {
    method: 'POST',
    headers: authHeaders(token, true),
    body: JSON.stringify(payload),
  })
  return parseJsonOrError(response)
}

export async function updateMaintenanceMode(
  serverUrl: string,
  token: string,
  enabled: boolean,
  message?: string,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; maintenance: MaintenanceState }> {
  const response = await fetcher(toApiUrl(serverUrl, '/api/admin/maintenance'), {
    method: 'POST',
    headers: authHeaders(token, true),
    body: JSON.stringify({ enabled, ...(message ? { message } : {}) }),
  })
  return parseJsonOrError(response)
}

export async function retryAdminResults(
  serverUrl: string,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; resultsStore: ResultStoreStatus }> {
  const response = await fetcher(toApiUrl(serverUrl, '/api/admin/results/retry'), {
    method: 'POST',
    headers: authHeaders(token, true),
    body: JSON.stringify({}),
  })
  return parseJsonOrError(response)
}

export async function fetchAdminModeration(
  serverUrl: string,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<ModerationSnapshot> {
  const response = await fetcher(toApiUrl(serverUrl, '/api/admin/moderation'), {
    method: 'GET',
    headers: authHeaders(token),
  })
  return parseJsonOrError(response)
}

export async function suspendAdminAccount(
  serverUrl: string,
  token: string,
  payload: { username?: string; accountId?: string; reason: string; durationMinutes: number },
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; suspension: AccountSuspension; kickedRooms: number }> {
  const response = await fetcher(toApiUrl(serverUrl, '/api/admin/moderation/suspend'), {
    method: 'POST',
    headers: authHeaders(token, true),
    body: JSON.stringify(payload),
  })
  return parseJsonOrError(response)
}

export async function liftAdminSuspension(
  serverUrl: string,
  token: string,
  suspensionId: string,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; suspension: AccountSuspension }> {
  const response = await fetcher(toApiUrl(serverUrl, '/api/admin/moderation/lift'), {
    method: 'POST',
    headers: authHeaders(token, true),
    body: JSON.stringify({ suspensionId }),
  })
  return parseJsonOrError(response)
}

export async function fetchStorageStatus(
  serverUrl: string,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<StorageCleanupServiceStatus> {
  const response = await fetcher(toApiUrl(serverUrl, '/api/admin/storage/status'), {
    method: 'GET',
    headers: authHeaders(token),
  })
  return parseJsonOrError(response)
}

export async function runAdminStorageCleanup(
  serverUrl: string,
  token: string,
  dryRun: boolean,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; report: StorageCleanupReport }> {
  const response = await fetcher(toApiUrl(serverUrl, '/api/admin/storage/cleanup'), {
    method: 'POST',
    headers: authHeaders(token, true),
    body: JSON.stringify({ dryRun }),
  })
  return parseJsonOrError(response)
}
