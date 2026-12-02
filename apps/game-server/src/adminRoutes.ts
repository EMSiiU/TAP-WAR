import express, { type NextFunction, type Request, type Response } from 'express'
import type { AdminAccessConfig, AuthConfiguration, VerifiedAccount } from './auth.js'
import type { AdminTelemetry } from './adminMetrics.js'
import { resolveCorsHeaders, type ServerConfig } from './config.js'
import type { ModerationStore } from './moderation.js'
import type { ResultStoreStatus } from './results.js'
import type { StorageCleanupReport, StorageCleanupServiceStatus } from './storageCleanup.js'

export type VerifyAdminFn = (
  token: unknown,
  authCfg: AuthConfiguration,
  adminCfg: AdminAccessConfig,
) => Promise<{ account: VerifiedAccount; isAdmin: boolean }>

export type AdminRouterDeps = {
  authConfig: AuthConfiguration
  serverConfig: Pick<ServerConfig, 'isProduction' | 'trustProxy' | 'corsOrigins' | 'adminUserIds' | 'adminUsernames'>
  telemetry: AdminTelemetry
  verifyAdmin: VerifyAdminFn
  getResultsStatus: () => ResultStoreStatus
  retryResults: () => Promise<ResultStoreStatus>
  maxActiveRooms: number
  moderation?: Pick<
    ModerationStore,
    'getSnapshot' | 'suspendAccount' | 'liftSuspension' | 'recordAction'
  >
  storageCleanup?: {
    getStatus: () => StorageCleanupServiceStatus
    run: (opts: { dryRun: boolean }) => Promise<StorageCleanupReport>
  }
}

type AdminRequest = Request & {
  adminAccount?: VerifiedAccount
}

function extractBearerToken(req: Request): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]?.trim() || undefined
}

function toWebHeaders(req: Request): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') {
      headers.set(key, value)
    } else if (Array.isArray(value) && value.length > 0) {
      headers.set(key, value.join(', '))
    }
  }
  return headers
}

function normalizeRoomCodeParam(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') : ''
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

export function createAdminRouter(deps: AdminRouterDeps) {
  const router = express.Router()

  const adminConfig: AdminAccessConfig = {
    adminUserIds: deps.serverConfig.adminUserIds,
    adminUsernames: deps.serverConfig.adminUsernames,
  }

  router.use((req: Request, res: Response, next: NextFunction) => {
    const cors = resolveCorsHeaders(
      toWebHeaders(req),
      deps.serverConfig.corsOrigins,
      deps.serverConfig.trustProxy,
    )
    for (const [key, value] of Object.entries(cors)) {
      res.setHeader(key, value)
    }
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Origin, X-Requested-With, Content-Type, Accept, Authorization',
    )
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Cache-Control', 'no-store')

    if (req.method === 'OPTIONS') {
      res.status(204).end()
      return
    }
    next()
  })

  router.use(express.json({ limit: '16kb' }))

  router.get('/me', async (req: Request, res: Response) => {
    const token = extractBearerToken(req)
    if (!token) {
      res.status(401).json({ error: 'Token requerido.' })
      return
    }
    try {
      const { account, isAdmin } = await deps.verifyAdmin(token, deps.authConfig, adminConfig)
      res.json({ isAdmin, username: account.name })
    } catch (error) {
      res.status(401).json({
        error: error instanceof Error ? error.message : 'Sesión inválida.',
      })
    }
  })

  const requireAdmin = async (req: AdminRequest, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req)
    if (!token) {
      res.status(401).json({ error: 'Token requerido.' })
      return
    }
    try {
      const { account, isAdmin } = await deps.verifyAdmin(token, deps.authConfig, adminConfig)
      if (!isAdmin) {
        res.status(403).json({ error: 'Acceso restringido a administradores.' })
        return
      }
      req.adminAccount = account
      next()
    } catch (error) {
      res.status(401).json({
        error: error instanceof Error ? error.message : 'Sesión inválida.',
      })
    }
  }

  router.use(requireAdmin)

  router.get('/overview', (_req: AdminRequest, res: Response) => {
    const overview = deps.telemetry.getOverview({
      isProduction: deps.serverConfig.isProduction,
      maxActiveRooms: deps.maxActiveRooms,
      resultsStore: deps.getResultsStatus(),
    })
    res.json(overview)
  })

  router.post('/rooms/:code/kick', async (req: AdminRequest, res: Response) => {
    const roomCode = normalizeRoomCodeParam(req.params.code)
    if (!roomCode) {
      res.status(400).json({ error: 'Código de sala inválido.' })
      return
    }

    const body = (req.body ?? {}) as Record<string, unknown>
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    if (!sessionId || sessionId.length > 64 || hasControlChars(sessionId)) {
      res.status(400).json({ error: 'sessionId inválido.' })
      return
    }

    const reasonRaw = typeof body.reason === 'string' ? body.reason.trim() : ''
    if (reasonRaw.length > 120 || hasControlChars(reasonRaw)) {
      res.status(400).json({ error: 'Motivo inválido (máximo 120 caracteres).' })
      return
    }

    const room = deps.telemetry.getRoom(roomCode)
    if (!room) {
      res.status(404).json({ error: `La sala ${roomCode} no existe.` })
      return
    }

    const result = room.adminKickPlayer(sessionId, reasonRaw || undefined)
    if (!result.ok) {
      res.status(404).json({ error: 'El jugador no está conectado en esa sala.' })
      return
    }

    const adminName = req.adminAccount?.name ?? 'admin'
    deps.telemetry.recordAdminAction(
      `${adminName} expulsó a ${result.playerName || sessionId} de la sala ${roomCode}.`,
    )
    if (deps.moderation) {
      await deps.moderation.recordAction({
        kind: 'kick',
        actor: adminName,
        target: result.playerName || sessionId,
        detail: `Expulsado de sala ${roomCode}${reasonRaw ? `: ${reasonRaw}` : ''}`,
      })
    }
    res.json({
      ok: true,
      roomCode,
      sessionId,
      playerName: result.playerName ?? '',
    })
  })

  router.post('/rooms/:code/close', async (req: AdminRequest, res: Response) => {
    const roomCode = normalizeRoomCodeParam(req.params.code)
    if (!roomCode) {
      res.status(400).json({ error: 'Código de sala inválido.' })
      return
    }

    const body = (req.body ?? {}) as Record<string, unknown>
    const reasonRaw = typeof body.reason === 'string' ? body.reason.trim() : ''
    if (reasonRaw.length > 120 || hasControlChars(reasonRaw)) {
      res.status(400).json({ error: 'Motivo inválido (máximo 120 caracteres).' })
      return
    }

    const room = deps.telemetry.getRoom(roomCode)
    if (!room) {
      res.status(404).json({ error: `La sala ${roomCode} no existe.` })
      return
    }

    await room.adminCloseRoom(reasonRaw || undefined)
    const adminName = req.adminAccount?.name ?? 'admin'
    deps.telemetry.recordAdminAction(`${adminName} cerró la sala ${roomCode}.`)
    if (deps.moderation) {
      await deps.moderation.recordAction({
        kind: 'room_close',
        actor: adminName,
        target: roomCode,
        detail: `Sala cerrada${reasonRaw ? `: ${reasonRaw}` : ''}`,
      })
    }
    res.json({ ok: true, roomCode })
  })

  router.post('/announce', (req: AdminRequest, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (message.length < 1 || message.length > 140 || hasControlChars(message)) {
      res.status(400).json({ error: 'El aviso debe tener entre 1 y 140 caracteres válidos.' })
      return
    }

    const durationRaw =
      typeof body.durationMs === 'number' && Number.isFinite(body.durationMs)
        ? body.durationMs
        : 6000
    const durationMs = Math.max(2000, Math.min(15000, Math.round(durationRaw)))

    const roomCode = normalizeRoomCodeParam(body.roomCode)
    const adminName = req.adminAccount?.name ?? 'admin'

    if (roomCode) {
      const room = deps.telemetry.getRoom(roomCode)
      if (!room) {
        res.status(404).json({ error: `La sala ${roomCode} no existe.` })
        return
      }
      room.adminAnnounce(message, durationMs)
      deps.telemetry.recordAdminAction(`${adminName} envió aviso a sala ${roomCode}: "${message}".`)
      res.json({ ok: true, deliveredRooms: 1 })
      return
    }

    const rooms = deps.telemetry.getAllRooms()
    for (const room of rooms) {
      room.adminAnnounce(message, durationMs)
    }
    deps.telemetry.recordAdminAction(
      `${adminName} envió aviso global (${rooms.length} salas): "${message}".`,
    )
    res.json({ ok: true, deliveredRooms: rooms.length })
  })

  router.post('/maintenance', (req: AdminRequest, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    if (typeof body.enabled !== 'boolean') {
      res.status(400).json({ error: 'El campo enabled debe ser booleano.' })
      return
    }

    const messageRaw = typeof body.message === 'string' ? body.message.trim() : ''
    if (messageRaw.length > 160 || hasControlChars(messageRaw)) {
      res.status(400).json({ error: 'El mensaje de mantenimiento no puede superar 160 caracteres.' })
      return
    }

    const adminName = req.adminAccount?.name ?? 'admin'
    const maintenance = deps.telemetry.setMaintenance(body.enabled, messageRaw || undefined, adminName)
    deps.telemetry.recordAdminAction()
    res.json({ ok: true, maintenance })
  })

  router.post('/results/retry', async (req: AdminRequest, res: Response) => {
    const resultsStore = await deps.retryResults()
    const adminName = req.adminAccount?.name ?? 'admin'
    deps.telemetry.recordAdminAction(`${adminName} reintentó el envío de resultados pendientes.`)
    res.json({ ok: true, resultsStore })
  })

  router.get('/moderation', (_req: AdminRequest, res: Response) => {
    if (!deps.moderation) {
      res.json({ activeSuspensions: [], history: [] })
      return
    }
    res.json(deps.moderation.getSnapshot())
  })

  router.post('/moderation/suspend', async (req: AdminRequest, res: Response) => {
    if (!deps.moderation) {
      res.status(503).json({ error: 'El módulo de moderación no está habilitado.' })
      return
    }
    const body = (req.body ?? {}) as Record<string, unknown>
    const username = typeof body.username === 'string' ? body.username.trim() : undefined
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : undefined
    const reason = typeof body.reason === 'string' ? body.reason : ''
    const durationMinutes =
      typeof body.durationMinutes === 'number' && Number.isFinite(body.durationMinutes)
        ? body.durationMinutes
        : 60

    const adminName = req.adminAccount?.name ?? 'admin'
    try {
      const suspension = await deps.moderation.suspendAccount({
        accountId,
        username,
        reason,
        durationMinutes,
        actor: adminName,
      })

      let kickedRooms = 0
      for (const room of deps.telemetry.getAllRooms()) {
        if (
          room.adminKickByAccount?.(
            suspension.accountId ?? undefined,
            suspension.username ?? undefined,
            `Cuenta suspendida: ${suspension.reason}`,
          )
        ) {
          kickedRooms += 1
        }
      }

      deps.telemetry.recordAdminAction(
        `${adminName} suspendió a ${suspension.username || suspension.accountId} (${suspension.reason}).`,
      )
      res.json({ ok: true, suspension, kickedRooms })
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Datos de suspensión inválidos.',
      })
    }
  })

  router.post('/moderation/lift', async (req: AdminRequest, res: Response) => {
    if (!deps.moderation) {
      res.status(503).json({ error: 'El módulo de moderación no está habilitado.' })
      return
    }
    const body = (req.body ?? {}) as Record<string, unknown>
    const suspensionId = typeof body.suspensionId === 'string' ? body.suspensionId.trim() : ''
    if (!suspensionId || hasControlChars(suspensionId)) {
      res.status(400).json({ error: 'suspensionId inválido.' })
      return
    }
    const adminName = req.adminAccount?.name ?? 'admin'
    const lifted = await deps.moderation.liftSuspension(suspensionId, adminName)
    if (!lifted) {
      res.status(404).json({ error: 'No se encontró esa suspensión activa.' })
      return
    }
    deps.telemetry.recordAdminAction(
      `${adminName} levantó la suspensión de ${lifted.username || lifted.accountId || lifted.id}.`,
    )
    res.json({ ok: true, suspension: lifted })
  })

  router.get('/storage/status', (_req: AdminRequest, res: Response) => {
    if (!deps.storageCleanup) {
      res.json({
        configured: false,
        intervalHours: 0,
        running: false,
        lastRunAt: null,
        lastReport: null,
        lastError: null,
      })
      return
    }
    res.json(deps.storageCleanup.getStatus())
  })

  router.post('/storage/cleanup', async (req: AdminRequest, res: Response) => {
    if (!deps.storageCleanup) {
      res.status(503).json({ error: 'La limpieza de Storage no está configurada.' })
      return
    }
    const body = (req.body ?? {}) as Record<string, unknown>
    const dryRun = body.dryRun === undefined ? true : body.dryRun
    if (typeof dryRun !== 'boolean') {
      res.status(400).json({ error: 'El campo dryRun debe ser booleano.' })
      return
    }
    const adminName = req.adminAccount?.name ?? 'admin'
    try {
      const report = await deps.storageCleanup.run({ dryRun })
      if (!dryRun) {
        deps.telemetry.recordAdminAction(
          `${adminName} purgó ${report.totalDeleted} archivo(s) huérfano(s) en Storage.`,
        )
        if (deps.moderation) {
          await deps.moderation.recordAction({
            kind: 'storage_cleanup',
            actor: adminName,
            target: 'avatars+emotes',
            detail: `Purga de Storage: ${report.totalDeleted} eliminados de ${report.totalOrphans} huérfanos.`,
          })
        }
      }
      res.json({ ok: true, report })
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Error ejecutando limpieza de Storage.',
      })
    }
  })

  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ error: 'JSON inválido.' })
      return
    }
    next(err)
  })

  return router
}
