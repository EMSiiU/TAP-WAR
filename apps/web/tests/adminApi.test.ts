import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AdminApiError,
  checkAdminAccess,
  closeAdminRoom,
  fetchAdminModeration,
  fetchAdminOverview,
  fetchStorageStatus,
  kickRoomPlayer,
  liftAdminSuspension,
  retryAdminResults,
  runAdminStorageCleanup,
  sendAdminAnnouncement,
  suspendAdminAccount,
  updateMaintenanceMode,
} from '../src/admin/adminApi.ts'

test('checkAdminAccess retorna isAdmin=false sin token o con error HTTP y lee respuesta válida', async () => {
  assert.deepEqual(await checkAdminAccess('http://127.0.0.1:2567', undefined), { isAdmin: false })

  const denied = await checkAdminAccess('http://127.0.0.1:2567', 'tok', async () =>
    Response.json({ error: 'No autorizado' }, { status: 401 }),
  )
  assert.deepEqual(denied, { isAdmin: false })

  let seenUrl = ''
  let seenAuth = ''
  const granted = await checkAdminAccess('https://game.example.com', 'tok-admin', async (url, init) => {
    seenUrl = String(url)
    seenAuth = new Headers(init?.headers).get('authorization') ?? ''
    return Response.json({ isAdmin: true, username: 'EMSiiU' })
  })
  assert.equal(seenUrl, 'https://game.example.com/api/admin/me')
  assert.equal(seenAuth, 'Bearer tok-admin')
  assert.deepEqual(granted, { isAdmin: true, username: 'EMSiiU' })
})

test('acciones administrativas envían token, normalizan URL y propagan errores AdminApiError', async () => {
  const calls: { url: string; method: string; auth: string | null; body?: string }[] = []

  const mockFetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const auth = new Headers(init?.headers).get('authorization')
    const body = typeof init?.body === 'string' ? init.body : undefined
    calls.push({ url, method, auth, body })

    if (url.endsWith('/api/admin/overview')) {
      return Response.json({ server: { uptimeSec: 10 }, history: [], rooms: [], recentEvents: [] })
    }
    if (url.endsWith('/api/admin/rooms/XYZ123/kick')) {
      return Response.json({ ok: true, roomCode: 'XYZ123', sessionId: 's1', playerName: 'Juan' })
    }
    if (url.endsWith('/api/admin/rooms/XYZ123/close')) {
      return Response.json({ ok: true, roomCode: 'XYZ123' })
    }
    if (url.endsWith('/api/admin/announce')) {
      return Response.json({ ok: true, deliveredRooms: 2 })
    }
    if (url.endsWith('/api/admin/maintenance')) {
      return Response.json({ ok: true, maintenance: { enabled: true, message: 'Pausa técnica' } })
    }
    if (url.endsWith('/api/admin/results/retry')) {
      return Response.json({ ok: true, resultsStore: { configured: true, pendingCount: 0 } })
    }
    return Response.json({ error: 'No encontrado' }, { status: 404 })
  }

  const overview = await fetchAdminOverview('ws://localhost:2567', 't-1', mockFetcher)
  assert.equal(overview.server.uptimeSec, 10)

  const kick = await kickRoomPlayer('http://localhost:2567', 't-1', 'XYZ123', 's1', 'AFK', mockFetcher)
  assert.equal(kick.playerName, 'Juan')

  const close = await closeAdminRoom('http://localhost:2567', 't-1', 'XYZ123', undefined, mockFetcher)
  assert.equal(close.ok, true)

  const announce = await sendAdminAnnouncement(
    'http://localhost:2567',
    't-1',
    { message: 'Hola arena' },
    mockFetcher,
  )
  assert.equal(announce.deliveredRooms, 2)

  const maint = await updateMaintenanceMode(
    'http://localhost:2567',
    't-1',
    true,
    'Pausa técnica',
    mockFetcher,
  )
  assert.equal(maint.maintenance.enabled, true)

  const retry = await retryAdminResults('http://localhost:2567', 't-1', mockFetcher)
  assert.equal(retry.resultsStore.pendingCount, 0)

  assert.equal(calls.length, 6)
  assert.ok(calls.every((c) => c.auth === 'Bearer t-1'))

  await assert.rejects(
    fetchAdminOverview('http://localhost:2567', 't-1', async () =>
      Response.json({ error: 'Acceso restringido a administradores.' }, { status: 403 }),
    ),
    (err: unknown) => err instanceof AdminApiError && err.status === 403 && /administradores/.test(err.message),
  )
})

test('endpoints de moderación y limpieza de Storage envían rutas y payloads correctos', async () => {
  const seen: { url: string; method: string; body?: string }[] = []
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    seen.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
    })
    if (url.endsWith('/api/admin/moderation')) {
      return Response.json({ activeSuspensions: [], history: [] })
    }
    if (url.endsWith('/api/admin/moderation/suspend')) {
      return Response.json({ ok: true, suspension: { id: 'susp-1' }, kickedRooms: 1 })
    }
    if (url.endsWith('/api/admin/moderation/lift')) {
      return Response.json({ ok: true, suspension: { id: 'susp-1', active: false } })
    }
    if (url.endsWith('/api/admin/storage/status')) {
      return Response.json({ configured: true, intervalHours: 24, running: false })
    }
    if (url.endsWith('/api/admin/storage/cleanup')) {
      return Response.json({ ok: true, report: { dryRun: true, totalOrphans: 3, totalDeleted: 0 } })
    }
    return Response.json({ error: 'unexpected' }, { status: 500 })
  }

  const modSnap = await fetchAdminModeration('http://127.0.0.1:2567', 't-adm', fetcher)
  assert.deepEqual(modSnap.activeSuspensions, [])

  const suspRes = await suspendAdminAccount(
    'http://127.0.0.1:2567',
    't-adm',
    { username: 'MalJugador', reason: 'Acoso', durationMinutes: 60 },
    fetcher,
  )
  assert.equal(suspRes.kickedRooms, 1)

  const liftRes = await liftAdminSuspension('http://127.0.0.1:2567', 't-adm', 'susp-1', fetcher)
  assert.equal(liftRes.suspension.active, false)

  const storStatus = await fetchStorageStatus('http://127.0.0.1:2567', 't-adm', fetcher)
  assert.equal(storStatus.intervalHours, 24)

  const cleanRes = await runAdminStorageCleanup('http://127.0.0.1:2567', 't-adm', true, fetcher)
  assert.equal(cleanRes.report.totalOrphans, 3)
  assert.equal(seen.length, 5)
})
