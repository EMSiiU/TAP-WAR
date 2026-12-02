import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import type { Client } from 'colyseus'
import { AdminTelemetry, adminTelemetry } from './adminMetrics.js'
import { createAdminRouter } from './adminRoutes.js'
import { isAccountAdmin, verifyAdminAccount, type AuthConfiguration } from './auth.js'
import { parseServerConfig } from './config.js'
import type { ResultStoreStatus } from './results.js'
import { ArenaRoom } from './rooms/ArenaRoom.js'

const AUTH_CFG: AuthConfiguration = {
  url: 'https://demo.supabase.co',
  key: 'sb_publishable_demo',
}

const ADMIN_UUID = '11111111-1111-4111-8111-111111111111'
const NORMAL_UUID = '22222222-2222-4222-8222-222222222222'

function buildJwt(sub: string) {
  const exp = Math.floor(Date.now() / 1000) + 3600
  return `hdr.${Buffer.from(JSON.stringify({ sub, exp })).toString('base64url')}.sig`
}

function defaultResultsStatus(overrides: Partial<ResultStoreStatus> = {}): ResultStoreStatus {
  return {
    configured: true,
    pendingCount: 0,
    busyCount: 0,
    pendingMatchIds: [],
    lastSuccessAt: null,
    lastErrorAt: null,
    lastErrorMessage: null,
    ...overrides,
  }
}

test('parseServerConfig lee ADMIN_USER_IDS y ADMIN_USERNAMES filtrando inválidos y duplicados', () => {
  const cfg = parseServerConfig({
    ADMIN_USER_IDS: ` ${ADMIN_UUID.toUpperCase()}, not-a-uuid, ${ADMIN_UUID}, `,
    ADMIN_USERNAMES: ' AdminOne, bad space, adminone, super_admin ',
  })
  assert.deepEqual(cfg.adminUserIds, [ADMIN_UUID])
  assert.deepEqual(cfg.adminUsernames, ['adminone', 'super_admin'])
})

test('isAccountAdmin y verifyAdminAccount reconocen rol por BD o listas en entorno', async () => {
  assert.equal(
    isAccountAdmin({ accountId: NORMAL_UUID, name: 'NormalUser', isAdmin: true }, {
      adminUserIds: [],
      adminUsernames: [],
    }),
    true,
  )
  assert.equal(
    isAccountAdmin({ accountId: ADMIN_UUID, name: 'Anyone', isAdmin: false }, {
      adminUserIds: [ADMIN_UUID],
      adminUsernames: [],
    }),
    true,
  )
  assert.equal(
    isAccountAdmin({ accountId: NORMAL_UUID, name: 'ModMaster', isAdmin: false }, {
      adminUserIds: [],
      adminUsernames: ['modmaster'],
    }),
    true,
  )
  assert.equal(
    isAccountAdmin({ accountId: NORMAL_UUID, name: 'PlayerOne', isAdmin: false }, {
      adminUserIds: [ADMIN_UUID],
      adminUsernames: ['modmaster'],
    }),
    false,
  )

  const fetcher: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('/auth/v1/user')) {
      return Response.json({ id: NORMAL_UUID, aud: 'authenticated', role: 'authenticated', is_anonymous: false })
    }
    if (url.includes('/rest/v1/profiles')) {
      return Response.json({ id: NORMAL_UUID, username: 'DbAdmin', is_admin: true })
    }
    throw new Error(`Unexpected request: ${url}`)
  }

  const res = await verifyAdminAccount(
    buildJwt(NORMAL_UUID),
    AUTH_CFG,
    { adminUserIds: [], adminUsernames: [] },
    fetcher,
  )
  assert.equal(res.isAdmin, true)
  assert.equal(res.account.name, 'DbAdmin')
})

test('AdminTelemetry mantiene límites de historial (60), eventos (50), ticks y mantenimiento', () => {
  const telemetry = new AdminTelemetry()

  telemetry.recordTickDuration(4)
  telemetry.recordTickDuration(8)
  telemetry.recordTickDuration(20)
  for (let i = 0; i < 65; i += 1) {
    telemetry.recordInputMessage()
    telemetry.captureSample(1000 + i * 2000)
  }
  assert.equal(telemetry.getHistory().length, 60)

  for (let i = 0; i < 60; i += 1) {
    telemetry.logEvent('info', 'system', `Evento #${i}`)
  }
  const events = telemetry.getRecentEvents()
  assert.equal(events.length, 50)
  assert.equal(events[0].message, 'Evento #59')

  const m = telemetry.setMaintenance(true, 'Actualizando servidor', 'AdminOne')
  assert.equal(m.enabled, true)
  assert.equal(m.message, 'Actualizando servidor')

  const overview = telemetry.getOverview({
    isProduction: false,
    maxActiveRooms: 20,
    resultsStore: defaultResultsStatus(),
  })
  assert.equal(overview.server.maintenance.enabled, true)
  assert.equal(overview.resources.tickMaxMs, 20)
  assert.ok(overview.resources.tickP95Ms >= 8)
})

test('ArenaRoom se registra en adminTelemetry, expone snapshot, kick, announce, close y bloqueo por mantenimiento', async () => {
  const room = new ArenaRoom()
  try {
    await room.onCreate({ gameMode: 'ffa', maxPlayers: 4, roomName: 'Sala Admin Test' })
    const code = room.state.roomCode
    assert.ok(adminTelemetry.getRoom(code))

    const kickedCodes: number[] = []
    const client = {
      sessionId: 'sess-admin-test',
      leave(leaveCode: number) {
        kickedCodes.push(leaveCode)
      },
      send() {},
    } as unknown as Client

    room.onJoin(client, {}, {
      accountId: NORMAL_UUID,
      name: 'Objetivo',
      expiresAt: Date.now() + 60_000,
      skin: 'fox',
      teamColor: 'orange',
      weapon: 'rifle',
    })

    const snap = room.getAdminSnapshot()
    assert.equal(snap.code, code)
    assert.equal(snap.clients, 1)
    assert.equal(snap.players[0].name, 'Objetivo')
    assert.equal(snap.players[0].accountIdShort, NORMAL_UUID.slice(0, 8))

    room.adminAnnounce('Aviso administrativo en vivo', 5000)
    assert.equal(room.state.announcement, 'Aviso administrativo en vivo')

    const kickRes = room.adminKickPlayer('sess-admin-test', 'Prueba de expulsión')
    assert.deepEqual(kickRes, { ok: true, playerName: 'Objetivo' })
    assert.deepEqual(kickedCodes, [4003])

    await room.adminCloseRoom('Cierre de prueba')
    assert.equal(kickedCodes.includes(4004), true)
  } finally {
    room.setSimulationInterval(undefined as unknown as () => void)
    clearInterval((room as unknown as { _patchInterval?: ReturnType<typeof setInterval> })._patchInterval)
    room.onDispose()
  }

  adminTelemetry.setMaintenance(true, 'Mantenimiento programado', 'Test')
  const blockedRoom = new ArenaRoom()
  try {
    await assert.rejects(blockedRoom.onCreate({ gameMode: 'ffa', maxPlayers: 4 }), /mantenimiento/i)
  } finally {
    blockedRoom.setSimulationInterval(undefined as unknown as () => void)
    clearInterval((blockedRoom as unknown as { _patchInterval?: ReturnType<typeof setInterval> })._patchInterval)
    blockedRoom.onDispose()
    adminTelemetry.setMaintenance(false, undefined, 'Test')
  }
})

test('createAdminRouter aplica autenticación, autorización, acciones en salas y Cache-Control no-store', async () => {
  const telemetry = new AdminTelemetry()
  const kicked: { sessionId: string; reason?: string }[] = []
  const announced: string[] = []
  let closed = false
  let retried = 0

  telemetry.registerRoom('AB12CD', {
    getAdminSnapshot: () => ({
      roomId: 'AB12CD',
      code: 'AB12CD',
      name: 'Sala Demo',
      gameMode: 'ffa',
      environment: 'desert',
      mapSize: 'small',
      isPrivate: false,
      phase: 'playing',
      clients: 1,
      maxClients: 4,
      bots: 0,
      bullets: 2,
      pickups: 1,
      powerUps: 0,
      timeRemaining: 240,
      killsToWin: 20,
      hostName: 'Jugador1',
      isPaused: false,
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      players: [
        {
          sessionId: 'p-1',
          accountIdShort: '22222222',
          name: 'Jugador1',
          skin: 'fox',
          team: '',
          teamColor: 'orange',
          hp: 85,
          isDead: false,
          kills: 3,
          deaths: 1,
          weaponType: 'rifle',
          ammo: 12,
          maxAmmo: 15,
          dashes: 4,
          isHost: true,
          connectedAt: new Date().toISOString(),
          lastInputAgoMs: 120,
          tokenExpiresInSec: 1800,
        },
      ],
    }),
    adminAnnounce: (msg) => announced.push(msg),
    adminKickPlayer: (sessionId, reason) => {
      if (sessionId !== 'p-1') return { ok: false }
      kicked.push({ sessionId, reason })
      return { ok: true, playerName: 'Jugador1' }
    },
    adminCloseRoom: async () => {
      closed = true
    },
  })

  const app = express()
  app.use(
    '/api/admin',
    createAdminRouter({
      authConfig: AUTH_CFG,
      serverConfig: {
        isProduction: false,
        trustProxy: false,
        corsOrigins: ['http://localhost:5174'],
        adminUserIds: [],
        adminUsernames: ['adminuser'],
      },
      telemetry,
      verifyAdmin: async (token) => {
        if (token === 'admin-token') {
          return {
            account: { accountId: ADMIN_UUID, name: 'AdminUser', expiresAt: Date.now() + 60_000, isAdmin: true },
            isAdmin: true,
          }
        }
        if (token === 'user-token') {
          return {
            account: { accountId: NORMAL_UUID, name: 'NormalUser', expiresAt: Date.now() + 60_000, isAdmin: false },
            isAdmin: false,
          }
        }
        throw new Error('Token inválido')
      },
      getResultsStatus: () => defaultResultsStatus({ pendingCount: retried === 0 ? 1 : 0 }),
      retryResults: async () => {
        retried += 1
        return defaultResultsStatus({ pendingCount: 0 })
      },
      maxActiveRooms: 20,
    }),
  )

  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${address.port}`

  try {
    // CORS preflight
    const preflight = await fetch(`${baseUrl}/api/admin/overview`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5174' },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5174')

    // 401 sin token
    const noAuth = await fetch(`${baseUrl}/api/admin/overview`)
    assert.equal(noAuth.status, 401)
    assert.equal(noAuth.headers.get('cache-control'), 'no-store')

    // /me para usuario no admin
    const meUser = await fetch(`${baseUrl}/api/admin/me`, {
      headers: { Authorization: 'Bearer user-token' },
    })
    assert.equal(meUser.status, 200)
    assert.deepEqual(await meUser.json(), { isAdmin: false, username: 'NormalUser' })

    // 403 en /overview y POST para usuario no admin
    const overviewDenied = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: 'Bearer user-token' },
    })
    assert.equal(overviewDenied.status, 403)

    const maintenanceDenied = await fetch(`${baseUrl}/api/admin/maintenance`, {
      method: 'POST',
      headers: { Authorization: 'Bearer user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    assert.equal(maintenanceDenied.status, 403)

    // 200 /me y /overview para admin
    const meAdmin = await fetch(`${baseUrl}/api/admin/me`, {
      headers: { Authorization: 'Bearer admin-token' },
    })
    assert.deepEqual(await meAdmin.json(), { isAdmin: true, username: 'AdminUser' })

    const overviewOk = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: 'Bearer admin-token' },
    })
    assert.equal(overviewOk.status, 200)
    const overviewBody = (await overviewOk.json()) as { rooms: { code: string }[] }
    assert.equal(overviewBody.rooms.length, 1)
    assert.equal(overviewBody.rooms[0].code, 'AB12CD')

    // Validación 400 en announce vacío
    const badAnnounce = await fetch(`${baseUrl}/api/admin/announce`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '   ' }),
    })
    assert.equal(badAnnounce.status, 400)

    // Announce válido
    const goodAnnounce = await fetch(`${baseUrl}/api/admin/announce`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Torneo inicia pronto' }),
    })
    assert.equal(goodAnnounce.status, 200)
    assert.deepEqual(await goodAnnounce.json(), { ok: true, deliveredRooms: 1 })
    assert.deepEqual(announced, ['Torneo inicia pronto'])

    // Kick jugador
    const kickRes = await fetch(`${baseUrl}/api/admin/rooms/ab12cd/kick`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'p-1', reason: 'AFK' }),
    })
    assert.equal(kickRes.status, 200)
    assert.deepEqual(kicked, [{ sessionId: 'p-1', reason: 'AFK' }])

    // Maintenance toggle
    const maintRes = await fetch(`${baseUrl}/api/admin/maintenance`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, message: 'Reinicio breve' }),
    })
    assert.equal(maintRes.status, 200)
    assert.deepEqual(await maintRes.json(), {
      ok: true,
      maintenance: { enabled: true, message: 'Reinicio breve' },
    })

    // Retry results
    const retryRes = await fetch(`${baseUrl}/api/admin/results/retry`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(retryRes.status, 200)
    assert.equal(retried, 1)

    // Close room
    const closeRes = await fetch(`${baseUrl}/api/admin/rooms/AB12CD/close`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Cierre' }),
    })
    assert.equal(closeRes.status, 200)
    assert.equal(closed, true)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
