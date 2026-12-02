export const RECONNECT_TTL_MS = 30_000
const RECONNECT_STORAGE_KEY = 'tapwar:reconnect-session:v1'

export type StoredReconnection = {
  token: string
  roomCode: string
  accountId: string
  savedAt: number
  roomName?: string
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null
  } catch {
    return null
  }
}

export function saveReconnectionSession(
  data: StoredReconnection,
  storage?: StorageLike | null,
): void {
  const target = resolveStorage(storage)
  if (!target || !data.token || !data.roomCode || !data.accountId) return
  try {
    target.setItem(RECONNECT_STORAGE_KEY, JSON.stringify(data))
  } catch {
    // Ignore storage quota or private mode failures.
  }
}

export function loadReconnectionSession(
  accountId: string,
  nowMs = Date.now(),
  storage?: StorageLike | null,
): StoredReconnection | null {
  const target = resolveStorage(storage)
  if (!target || !accountId) return null
  let raw: string | null
  try {
    raw = target.getItem(RECONNECT_STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    clearReconnectionSession(target)
    return null
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as StoredReconnection).token !== 'string' ||
    typeof (parsed as StoredReconnection).roomCode !== 'string' ||
    typeof (parsed as StoredReconnection).accountId !== 'string' ||
    typeof (parsed as StoredReconnection).savedAt !== 'number' ||
    !Number.isFinite((parsed as StoredReconnection).savedAt)
  ) {
    clearReconnectionSession(target)
    return null
  }

  const candidate = parsed as StoredReconnection
  if (candidate.accountId !== accountId) {
    return null
  }

  const ageMs = nowMs - candidate.savedAt
  if (ageMs < 0 || ageMs >= RECONNECT_TTL_MS || !candidate.token || !candidate.roomCode) {
    clearReconnectionSession(target)
    return null
  }

  return candidate
}

export function clearReconnectionSession(storage?: StorageLike | null): void {
  const target = resolveStorage(storage)
  if (!target) return
  try {
    target.removeItem(RECONNECT_STORAGE_KEY)
  } catch {
    // Ignore storage failures.
  }
}
