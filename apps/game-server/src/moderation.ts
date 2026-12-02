import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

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

type PersistedModeration = {
  suspensions: AccountSuspension[]
  history: ModerationLogEntry[]
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,20}$/
const MAX_HISTORY_ENTRIES = 200
const MAX_DURATION_MINUTES = 43_200 // 30 días

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

export class ModerationStore {
  private readonly directory: string | null
  private suspensions: AccountSuspension[] = []
  private history: ModerationLogEntry[] = []

  constructor(directory: string | null = null) {
    this.directory = directory ? resolve(directory) : null
  }

  async initialize(): Promise<void> {
    if (!this.directory) return
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const filePath = join(this.directory, 'moderation.json')
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedModeration>
      if (Array.isArray(parsed.suspensions)) {
        this.suspensions = parsed.suspensions.filter(
          (s): s is AccountSuspension =>
            typeof s === 'object' &&
            s !== null &&
            typeof s.id === 'string' &&
            typeof s.reason === 'string',
        )
      }
      if (Array.isArray(parsed.history)) {
        this.history = parsed.history
          .filter(
            (e): e is ModerationLogEntry =>
              typeof e === 'object' &&
              e !== null &&
              typeof e.id === 'string' &&
              typeof e.kind === 'string' &&
              typeof e.detail === 'string',
          )
          .slice(0, MAX_HISTORY_ENTRIES)
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') {
        console.warn('Moderation: no se pudo leer moderation.json:', error)
      }
    }
  }

  private async persist(): Promise<void> {
    if (!this.directory) return
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const filePath = join(this.directory, 'moderation.json')
    const tmpPath = `${filePath}.${randomUUID()}.tmp`
    const payload: PersistedModeration = {
      suspensions: this.suspensions,
      history: this.history.slice(0, MAX_HISTORY_ENTRIES),
    }
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600, flush: true })
    await rename(tmpPath, filePath)
  }

  private expireOutdated(nowMs: number): boolean {
    let changed = false
    for (const entry of this.suspensions) {
      if (!entry.active || !entry.expiresAt) continue
      const expMs = Date.parse(entry.expiresAt)
      if (!Number.isFinite(expMs) || nowMs >= expMs) {
        entry.active = false
        changed = true
      }
    }
    return changed
  }

  findActiveSuspension(
    accountId: string,
    username?: string,
    nowMs = Date.now(),
  ): AccountSuspension | null {
    const expired = this.expireOutdated(nowMs)
    if (expired) {
      void this.persist().catch(() => {})
    }
    const idLower = accountId.trim().toLowerCase()
    const nameLower = username?.trim().toLowerCase() || ''

    for (const entry of this.suspensions) {
      if (!entry.active) continue
      if (idLower && entry.accountId && entry.accountId.toLowerCase() === idLower) {
        return entry
      }
      if (nameLower && entry.username && entry.username.toLowerCase() === nameLower) {
        return entry
      }
    }
    return null
  }

  async suspendAccount(input: {
    accountId?: string
    username?: string
    reason: string
    durationMinutes: number
    actor: string
  }): Promise<AccountSuspension> {
    const rawAccountId = typeof input.accountId === 'string' ? input.accountId.trim().toLowerCase() : ''
    const rawUsername = typeof input.username === 'string' ? input.username.trim() : ''

    if (rawAccountId && !UUID_PATTERN.test(rawAccountId)) {
      throw new Error('UUID de cuenta inválido.')
    }
    if (rawUsername && !USERNAME_PATTERN.test(rawUsername)) {
      throw new Error('Username inválido (3 a 20 caracteres alfanuméricos o _).')
    }
    if (!rawAccountId && !rawUsername) {
      throw new Error('Debes indicar un username o un UUID de cuenta.')
    }

    const reason = input.reason.trim()
    if (reason.length < 1 || reason.length > 160 || hasControlChars(reason)) {
      throw new Error('El motivo debe tener entre 1 y 160 caracteres válidos.')
    }

    const duration = Math.round(input.durationMinutes)
    if (!Number.isFinite(duration) || duration < 0 || duration > MAX_DURATION_MINUTES) {
      throw new Error(`Duración inválida (0 = indefinida o 1 a ${MAX_DURATION_MINUTES} min).`)
    }

    const nowMs = Date.now()
    this.expireOutdated(nowMs)

    const nowIso = new Date(nowMs).toISOString()
    const expiresAt = duration > 0 ? new Date(nowMs + duration * 60_000).toISOString() : null
    const suspension: AccountSuspension = {
      id: randomUUID(),
      accountId: rawAccountId || null,
      username: rawUsername || null,
      reason,
      createdAt: nowIso,
      createdBy: input.actor.trim() || 'admin',
      expiresAt,
      active: true,
      liftedAt: null,
      liftedBy: null,
    }

    this.suspensions.unshift(suspension)
    const target = rawUsername || rawAccountId.slice(0, 8)
    const durationLabel = duration > 0 ? `${duration} min` : 'indefinida'
    this.pushLog({
      kind: 'suspend',
      actor: suspension.createdBy,
      target,
      detail: `Suspensión (${durationLabel}): ${reason}`,
    })
    await this.persist()
    return suspension
  }

  async liftSuspension(suspensionId: string, actor: string): Promise<AccountSuspension | null> {
    const target = this.suspensions.find((s) => s.id === suspensionId && s.active)
    if (!target) return null
    target.active = false
    target.liftedAt = new Date().toISOString()
    target.liftedBy = actor.trim() || 'admin'
    this.pushLog({
      kind: 'lift',
      actor: target.liftedBy,
      target: target.username || target.accountId?.slice(0, 8) || target.id,
      detail: `Suspensión levantada (original: ${target.reason})`,
    })
    await this.persist()
    return target
  }

  async recordAction(entry: {
    kind: ModerationActionKind
    actor: string
    target: string
    detail: string
  }): Promise<ModerationLogEntry> {
    const created = this.pushLog(entry)
    await this.persist()
    return created
  }

  getSnapshot(nowMs = Date.now()): ModerationSnapshot {
    const expired = this.expireOutdated(nowMs)
    if (expired) {
      void this.persist().catch(() => {})
    }
    return {
      activeSuspensions: this.suspensions.filter((s) => s.active),
      history: [...this.history],
    }
  }

  private pushLog(entry: {
    kind: ModerationActionKind
    actor: string
    target: string
    detail: string
  }): ModerationLogEntry {
    const item: ModerationLogEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      kind: entry.kind,
      actor: entry.actor.trim() || 'sistema',
      target: entry.target.trim().slice(0, 64) || '—',
      detail: entry.detail.trim().slice(0, 220),
    }
    this.history.unshift(item)
    if (this.history.length > MAX_HISTORY_ENTRIES) {
      this.history.length = MAX_HISTORY_ENTRIES
    }
    return item
  }
}

let moderationStore: ModerationStore | undefined

export async function initializeModeration(
  directory = process.env.MATCH_DATA_DIR || '.data/matches',
): Promise<ModerationStore> {
  moderationStore = new ModerationStore(directory)
  await moderationStore.initialize()
  return moderationStore
}

export function getModerationStore(): ModerationStore {
  if (!moderationStore) {
    moderationStore = new ModerationStore(null)
  }
  return moderationStore
}

export function findActiveAccountSuspension(
  accountId: string,
  username?: string,
): AccountSuspension | null {
  return moderationStore ? moderationStore.findActiveSuspension(accountId, username) : null
}
