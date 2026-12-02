import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import type { Client } from 'colyseus'
import { AdminTelemetry } from './adminMetrics.js'
import { createAdminRouter } from './adminRoutes.js'
import { verifyArenaAccount, type AuthConfiguration } from './auth.js'
import { ModerationStore } from './moderation.js'
import type { ResultStoreStatus } from './results.js'
import { ArenaRoom } from './rooms/ArenaRoom.js'
import {
  DEFAULT_ORPHAN_MIN_AGE_MS,
  StorageCleanupService,
  findOrphanStoragePaths,
  runStorageCleanupWithGateway,
} from './storageCleanup.js'

const AUTH_CFG: AuthConfiguration = {
  url: 'https://demo.supabase.co',
  key: 'sb_publishable_demo',
}

const ADMIN_UUID = '11111111-1111-4111-8111-111111111111'
const PLAYER_UUID = '22222222-2222-4222-8222-222222222222'

function buildJwt(sub: string) {
  const exp = Math.floor(Date.now() / 1000) + 3600
  return `hdr.${Buffer.from(JSON.stringify({ sub, exp })).toString('base64url')}.sig`
}

function defaultResultsStatus(): ResultStoreStatus {
  return {
    configured: true,
    pendingCount: 0,
    busyCount: 0,
    pendingMatchIds: [],
    lastSuccessAt: null,
    lastErrorAt: null,
    lastErrorMessage: null,
  }
}

test('ModerationStore persiste suspensiones, expira automáticamente, levanta bloqueos y rechaza en verifyArenaAccount', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tap-war-mod-'))
  try {
    const store = new ModerationStore(dir)
    await store.initialize()

    const susp = await store.suspendAccount({
      username: 'JugadorToxico',
      accountId: PLAYER_UUID,
      reason: 'Abuso en arena',
      durationMinutes: 30,
      actor: 'ModUno',
    })
    assert.equal(susp.active, true)
    assert.ok(susp.expiresAt)

    // Recarga desde disco y verifica persistencia.
    const reloaded = new ModerationStore(dir)
    await reloaded.initialize()
    const found = reloaded.findActiveSuspension(PLAYER_UUID, 'JugadorToxico')
    assert.equal(found?.id, susp.id)

    // verifyArenaAccount rechaza con mensaje de suspensión.
    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('/auth/v1/user')) {
        return Response.json({ id: PLAYER_UUID, aud: 'authenticated', role: 'authenticated', is_anonymous: false })
      }
      return Response.json({ id: PLAYER_UUID, username: 'JugadorToxico' })
    }
    await assert.rejects(
      verifyArenaAccount(buildJwt(PLAYER_UUID), AUTH_CFG, fetcher, (id, name) =>
        reloaded.findActiveSuspension(id, name),
      ),
      /Tu cuenta está suspendida.*Abuso en arena/,
    )

    // Expira automáticamente tras pasar 31 minutos.
    const futureMs = Date.now() + 31 * 60_000
    assert.equal(reloaded.findActiveSuspension(PLAYER_UUID, 'JugadorToxico', futureMs), null)
    assert.equal(reloaded.getSnapshot(futureMs).activeSuspensions.length, 0)

    // Levantar manualmente otra suspensión y conservar historial.
    const indef = await reloaded.suspendAccount({
      username: 'OtroUser',
      reason: 'Prueba',
      durationMinutes: 0,
      actor: 'ModUno',
    })
    const lifted = await reloaded.liftSuspension(indef.id, 'ModDos')
    assert.equal(lifted?.active, false)
    assert.equal(lifted?.liftedBy, 'ModDos')
    assert.ok(reloaded.getSnapshot().history.length >= 3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ArenaRoom.adminKickByAccount expulsa al jugador suspendido conectado', async () => {
  const room = new ArenaRoom()
  await room.onCreate({ gameMode: 'ffa', maxPlayers: 4 })
  const kickedCodes: number[] = []
  const client = {
    sessionId: 'sess-mod-1',
    leave(code: number) {
      kickedCodes.push(code)
    },
    send() {},
  } as unknown as Client

  try {
    room.onJoin(client, {}, {
      accountId: PLAYER_UUID,
      name: 'Infractor',
      expiresAt: Date.now() + 60_000,
      skin: 'fox',
      teamColor: 'orange',
      weapon: 'rifle',
    })

    const didKick = room.adminKickByAccount(PLAYER_UUID, 'Infractor', 'Suspendido')
    assert.equal(didKick, true)
    assert.deepEqual(kickedCodes, [4003])
    assert.equal(room.adminKickByAccount(undefined, 'NoExiste', 'x'), false)
  } finally {
    room.setSimulationInterval(undefined as unknown as () => void)
    clearInterval((room as unknown as { _patchInterval?: ReturnType<typeof setInterval> })._patchInterval)
    room.onDispose()
  }
})

test('findOrphanStoragePaths y runStorageCleanupWithGateway protegen recientes y eliminan solo en dryRun=false', async () => {
  const now = 1_000_000_000
  const files = [
    { path: 'u1/en-uso.webp', updatedAtMs: now - 60 * 60_000 },
    { path: 'u1/huerfano-viejo.webp', updatedAtMs: now - DEFAULT_ORPHAN_MIN_AGE_MS - 1000 },
    { path: 'u2/reciente-en-vuelo.webp', updatedAtMs: now - 30_000 },
  ]
  const res = findOrphanStoragePaths(files, new Set(['u1/en-uso.webp']), now)
  assert.deepEqual(res.orphans, ['u1/huerfano-viejo.webp'])
  assert.equal(res.skippedRecent, 1)

  const removedCalls: { bucket: string; paths: string[] }[] = []
  const gateway = {
    fetchReferencedPaths: async () => ({
      avatars: new Set(['u1/en-uso.webp']),
      emotes: new Set(['u2/emote-en-uso.webp']),
    }),
    listBucketObjects: async (bucket: 'avatars' | 'emotes') =>
      bucket === 'avatars'
        ? files
        : [
            { path: 'u2/emote-en-uso.webp', updatedAtMs: now - 90_000_000 },
            { path: 'u2/emote-huerfano.webp', updatedAtMs: now - 90_000_000 },
          ],
    removeBucketObjects: async (bucket: 'avatars' | 'emotes', paths: string[]) => {
      removedCalls.push({ bucket, paths })
      return paths
    },
  }

  const dryReport = await runStorageCleanupWithGateway(gateway, { dryRun: true, nowMs: now })
  assert.equal(dryReport.totalOrphans, 2)
  assert.equal(dryReport.totalDeleted, 0)
  assert.equal(removedCalls.length, 0)

  const purgeReport = await runStorageCleanupWithGateway(gateway, { dryRun: false, nowMs: now })
  assert.equal(purgeReport.totalOrphans, 2)
  assert.equal(purgeReport.totalDeleted, 2)
  assert.deepEqual(removedCalls, [
    { bucket: 'avatars', paths: ['u1/huerfano-viejo.webp'] },
    { bucket: 'emotes', paths: ['u2/emote-huerfano.webp'] },
  ])
})

test('rutas /api/admin/moderation/* y /api/admin/storage/* validan payload y registran acciones', async () => {
  const telemetry = new AdminTelemetry()
  const moderation = new ModerationStore(null)
  const storageCleanup = new StorageCleanupService({
    gateway: {
      fetchReferencedPaths: async () => ({
        avatars: new Set<string>(),
        emotes: new Set<string>(),
      }),
      listBucketObjects: async (bucket) =>
        bucket === 'avatars' ? [{ path: 'u1/old.webp', updatedAtMs: 1000 }] : [],
      removeBucketObjects: async (_bucket, paths) => paths,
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
        adminUserIds: [ADMIN_UUID],
        adminUsernames: [],
      },
      telemetry,
      verifyAdmin: async (token) => {
        if (token === 'admin-token') {
          return {
            account: { accountId: ADMIN_UUID, name: 'AdminOne', expiresAt: Date.now() + 60_000, isAdmin: true },
            isAdmin: true,
          }
        }
        return {
          account: { accountId: PLAYER_UUID, name: 'Normal', expiresAt: Date.now() + 60_000, isAdmin: false },
          isAdmin: false,
        }
      },
      getResultsStatus: defaultResultsStatus,
      retryResults: async () => defaultResultsStatus(),
      maxActiveRooms: 20,
      moderation,
      storageCleanup,
    }),
  )

  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    // 403 para usuario no admin
    const denied = await fetch(`${baseUrl}/api/admin/moderation`, {
      headers: { Authorization: 'Bearer user-token' },
    })
    assert.equal(denied.status, 403)

    // Suspender cuenta
    const suspendRes = await fetch(`${baseUrl}/api/admin/moderation/suspend`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Infractor', reason: 'Spam', durationMinutes: 60 }),
    })
    assert.equal(suspendRes.status, 200)
    const suspendBody = (await suspendRes.json()) as { suspension: { id: string } }

    // 400 motivo vacío
    const badSuspend = await fetch(`${baseUrl}/api/admin/moderation/suspend`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Infractor', reason: '   ', durationMinutes: 60 }),
    })
    assert.equal(badSuspend.status, 400)

    // Levantar suspensión
    const liftRes = await fetch(`${baseUrl}/api/admin/moderation/lift`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ suspensionId: suspendBody.suspension.id }),
    })
    assert.equal(liftRes.status, 200)

    // Storage status & dry-run cleanup & purge
    const statusRes = await fetch(`${baseUrl}/api/admin/storage/status`, {
      headers: { Authorization: 'Bearer admin-token' },
    })
    assert.equal(statusRes.status, 200)
    assert.equal(((await statusRes.json()) as { configured: boolean }).configured, true)

    const dryRes = await fetch(`${baseUrl}/api/admin/storage/cleanup`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    })
    assert.equal(dryRes.status, 200)
    assert.equal(((await dryRes.json()) as { report: { totalOrphans: number; totalDeleted: number } }).report.totalDeleted, 0)

    const purgeRes = await fetch(`${baseUrl}/api/admin/storage/cleanup`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: false }),
    })
    assert.equal(purgeRes.status, 200)
    assert.equal(((await purgeRes.json()) as { report: { totalDeleted: number } }).report.totalDeleted, 1)

    const modSnapRes = await fetch(`${baseUrl}/api/admin/moderation`, {
      headers: { Authorization: 'Bearer admin-token' },
    })
    const modSnap = (await modSnapRes.json()) as {
      activeSuspensions: unknown[]
      history: { kind: string }[]
    }
    assert.equal(modSnap.activeSuspensions.length, 0)
    assert.ok(modSnap.history.some((h) => h.kind === 'storage_cleanup'))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
