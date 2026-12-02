import { getResultStoreStatus, initializeResults, retryPendingResults } from './results.js'
import { defineRoom, defineServer, matchMaker } from 'colyseus'
import { ArenaRoom } from './rooms/ArenaRoom.js'
import { authConfiguration, verifyAdminAccount } from './auth.js'
import { adminTelemetry } from './adminMetrics.js'
import { createAdminRouter } from './adminRoutes.js'
import { initializeModeration } from './moderation.js'
import { StorageCleanupService } from './storageCleanup.js'
import { MAX_ACTIVE_ROOMS } from './rooms/ArenaMaps.js'
import {
  buildSecurityHeaders,
  createRateLimiter,
  parseServerConfig,
  resolveCorsHeaders,
  wrapHttpServer,
  type HttpServerLike,
} from './config.js'
import { createStaticMiddleware } from './static.js'

const auth = authConfiguration()
const config = parseServerConfig()
await initializeResults()
const moderationStore = await initializeModeration()
const storageCleanup = new StorageCleanupService({
  supabaseUrl: auth.url,
  secretKey: process.env.SUPABASE_SECRET_KEY,
})
storageCleanup.startSchedule(config.storageCleanupIntervalHours, (report) => {
  adminTelemetry.logEvent(
    'info',
    'system',
    `Limpieza automática de Storage: ${report.totalDeleted} eliminados de ${report.totalOrphans} huérfanos.`,
  )
  void moderationStore.recordAction({
    kind: 'storage_cleanup',
    actor: 'sistema',
    target: 'avatars+emotes',
    detail: `Limpieza automática: ${report.totalDeleted} eliminados de ${report.totalOrphans} huérfanos.`,
  })
})
adminTelemetry.startSampling()
adminTelemetry.logEvent('info', 'system', 'Servidor TAP-WAR iniciado.')

matchMaker.controller.DEFAULT_CORS_HEADERS = {
  'Access-Control-Allow-Headers': 'Origin, X-Requested-With, Content-Type, Accept, Authorization',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
} as typeof matchMaker.controller.DEFAULT_CORS_HEADERS

matchMaker.controller.getCorsHeaders = (headers) =>
  resolveCorsHeaders(headers, config.corsOrigins, config.trustProxy)

const server = defineServer({
  rooms: {
    arena: defineRoom(ArenaRoom),
  },
  express: (app) => {
    if (config.trustProxy) {
      app.set('trust proxy', 1)
    }
    app.disable('x-powered-by')

    app.get('/health', (_request, response) => {
      response.setHeader('Cache-Control', 'no-store')
      response.json({ ok: true, maintenance: adminTelemetry.getMaintenance().enabled })
    })

    app.get('/api/rooms', async (_request, response) => {
      response.setHeader('Cache-Control', 'no-store')
      try {
        const maintenance = adminTelemetry.getMaintenance()
        const listings = await matchMaker.query({
          name: 'arena',
          private: false,
          locked: false,
        })
        const rooms = listings
          .filter((room) => {
            const meta = (room.metadata ?? {}) as Record<string, unknown>
            return meta.phase !== 'finished' && meta.gameMode !== 'practice'
          })
          .map((room) => {
            const meta = (room.metadata ?? {}) as Record<string, unknown>
            const maxPlayers =
              typeof meta.maxPlayers === 'number' ? meta.maxPlayers : room.maxClients
            const playersCount =
              typeof meta.playersCount === 'number' ? meta.playersCount : room.clients
            const spectators =
              typeof meta.spectatorCount === 'number' ? meta.spectatorCount : 0
            return {
              code: typeof meta.code === 'string' && meta.code ? meta.code : room.roomId,
              name: typeof meta.name === 'string' && meta.name ? meta.name : `Sala ${room.roomId}`,
              mapSize:
                meta.mapSize === 'medium' || meta.mapSize === 'large' ? meta.mapSize : 'small',
              environment: meta.environment === 'industrial' ? 'industrial' : 'desert',
              gameMode:
                meta.gameMode === 'tdm' || meta.gameMode === 'gungame' ? meta.gameMode : 'ffa',
              clients: playersCount,
              maxClients: maxPlayers,
              spectators,
              isFull: playersCount >= maxPlayers,
              phase: meta.phase === 'playing' || meta.phase === 'finished' ? meta.phase : 'waiting',
              hostName: typeof meta.hostName === 'string' ? meta.hostName : '',
            }
          })
        response.json({
          rooms,
          maintenance: maintenance.enabled,
          maintenanceMessage: maintenance.message,
        })
      } catch {
        response.status(500).json({ error: 'No se pudieron consultar las salas activas.' })
      }
    })

    app.use(
      '/api/admin',
      createAdminRouter({
        authConfig: auth,
        serverConfig: config,
        telemetry: adminTelemetry,
        verifyAdmin: verifyAdminAccount,
        getResultsStatus: getResultStoreStatus,
        retryResults: retryPendingResults,
        maxActiveRooms: MAX_ACTIVE_ROOMS,
        moderation: moderationStore,
        storageCleanup,
      }),
    )

    if (config.staticDir) {
      app.use(createStaticMiddleware(config.staticDir))
    }
  },
})

await server.listen(config.port, config.host)

const httpServer = (server.transport as { server?: HttpServerLike } | undefined)?.server
if (!httpServer) {
  throw new Error('No se encontró el servidor HTTP subyacente para aplicar cabeceras de seguridad.')
}

wrapHttpServer(httpServer, {
  securityHeaders: buildSecurityHeaders(auth.url, config.isProduction),
  trustProxy: config.trustProxy,
  matchmakeRateLimiter: createRateLimiter({ windowMs: 60_000, maxRequests: 60 }),
  apiRateLimiter: createRateLimiter({ windowMs: 60_000, maxRequests: 120 }),
  onRateLimitBlocked: (bucket) => adminTelemetry.recordRateLimitBlocked(bucket),
})

console.log(
  `TAP-WAR game-server escuchando en http://${config.host}:${config.port}${
    config.staticDir ? ' (sirviendo cliente web)' : ''
  }`,
)
