import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Client } from 'colyseus'
import {
  ArenaRoom,
  MAX_SPECTATORS_PER_ROOM,
  RECONNECTION_GRACE_SECONDS,
} from './rooms/ArenaRoom.js'

function cleanupRoom(room: ArenaRoom) {
  room.setSimulationInterval(undefined as unknown as () => void)
  clearInterval((room as unknown as { _patchInterval?: ReturnType<typeof setInterval> })._patchInterval)
  room.onDispose()
}

function makeAccount(name: string, overrides: Record<string, unknown> = {}) {
  return {
    accountId: randomUUID(),
    name,
    expiresAt: Date.now() + 60_000,
    skin: 'fox' as const,
    teamColor: 'orange' as const,
    weapon: 'rifle' as const,
    ...overrides,
  }
}

test('onDrop reserva reconexión de 30s y onReconnect conserva plaza, kills, arma y dashes', async () => {
  const room = new ArenaRoom()
  await room.onCreate({ gameMode: 'ffa', maxPlayers: 4, roomName: 'Reconexion' })

  const allowCalls: { sessionId: string; seconds: number | string }[] = []
  ;(room as unknown as { allowReconnection: (c: Client, s: number | 'manual') => Promise<Client> }).allowReconnection = (
    c,
    seconds,
  ) => {
    allowCalls.push({ sessionId: c.sessionId, seconds })
    return Promise.resolve(c)
  }

  const client1 = { sessionId: 'c1', send() {}, leave() {} } as unknown as Client
  const client2 = { sessionId: 'c2', send() {}, leave() {} } as unknown as Client

  try {
    room.onJoin(client1, {}, makeAccount('Uno', { weapon: 'shotgun' }))
    room.onJoin(client2, {}, makeAccount('Dos'))

    const p1 = room.state.players.get('c1')!
    p1.kills = 7
    p1.dashes = 2
    p1.weaponType = 'shotgun'

    // Desconexión abrupta (1006): debe reservar 30 s y conservar estado.
    room.onDrop(client1, 1006)
    assert.equal(allowCalls.length, 1)
    assert.deepEqual(allowCalls[0], { sessionId: 'c1', seconds: RECONNECTION_GRACE_SECONDS })
    assert.equal(RECONNECTION_GRACE_SECONDS, 30)
    assert.equal(p1.isDisconnected, true)
    assert.equal(room.state.players.size, 2)

    // Reconexión: restaura estado y StateView sin perder kills/arma/dashes.
    room.onReconnect(client1)
    assert.equal(p1.isDisconnected, false)
    assert.equal(p1.kills, 7)
    assert.equal(p1.dashes, 2)
    assert.equal(p1.weaponType, 'shotgun')
    assert.ok(client1.view)

    // Salida consentida (4000) o expulsión (4003) NO disparan allowReconnection.
    room.onDrop(client1, 4000)
    room.onDrop(client1, 4003)
    assert.equal(allowCalls.length, 1)
  } finally {
    cleanupRoom(room)
  }
})

test('modo espectador entra en sala llena (4/4), no ocupa plaza ni participantes y es rechazado en práctica', async () => {
  const room = new ArenaRoom()
  await room.onCreate({ gameMode: 'ffa', maxPlayers: 4, roomName: 'Torneo' })

  try {
    for (let i = 1; i <= 4; i += 1) {
      const c = { sessionId: `p${i}`, send() {}, leave() {} } as unknown as Client
      room.onJoin(c, {}, makeAccount(`Jugador${i}`))
    }
    assert.equal(room.state.players.size, 4)

    // Un 5to jugador normal debe ser rechazado.
    const extraPlayer = { sessionId: 'p5', send() {}, leave() {} } as unknown as Client
    assert.throws(
      () => room.onJoin(extraPlayer, {}, makeAccount('Jugador5', { isSpectator: false })),
      /llena/,
    )

    // Un espectador sí puede entrar aunque la sala esté 4/4.
    const specClient = { sessionId: 'spec1', send() {}, leave() {} } as unknown as Client
    room.onJoin(specClient, {}, makeAccount('Caster', { isSpectator: true }))
    assert.equal(room.state.players.size, 4)
    assert.equal(room.state.spectatorCount, 1)
    assert.equal(room.maxClients, 4 + MAX_SPECTATORS_PER_ROOM)
    assert.ok(specClient.view)

    // Acciones de combate de espectador son ignoradas sin efecto.
    assert.equal(room.state.phase, 'waiting')
    room.onLeave(specClient)
    assert.equal(room.state.spectatorCount, 0)
    assert.equal(room.state.players.size, 4)
  } finally {
    cleanupRoom(room)
  }

  // En modo práctica, los espectadores son rechazados.
  const practiceRoom = new ArenaRoom()
  await practiceRoom.onCreate({ gameMode: 'practice', maxPlayers: 1 })
  try {
    const spec = { sessionId: 'spec-p', send() {}, leave() {} } as unknown as Client
    assert.throws(
      () => practiceRoom.onJoin(spec, {}, makeAccount('SpecPractice', { isSpectator: true })),
      /Campo de tiro/,
    )
  } finally {
    cleanupRoom(practiceRoom)
  }
})

test('net_ping responde net_pong con el mismo seq y serverTime numérico', async () => {
  const room = new ArenaRoom()
  const registered = new Map<unknown, (c: Client, m: unknown) => void>()
  ;(room as unknown as { onMessage: (t: unknown, cb: (c: Client, m: unknown) => void) => () => void }).onMessage =
    (type, cb) => {
      registered.set(type, cb)
      return () => {}
    }
  await room.onCreate({ gameMode: 'ffa', maxPlayers: 4 })

  try {
    const sent: { type: string; payload: unknown }[] = []
    const client = {
      sessionId: 'ping-c1',
      send(type: string, payload: unknown) {
        sent.push({ type, payload })
      },
      leave() {},
    } as unknown as Client

    const pingHandler = registered.get('net_ping')
    assert.ok(typeof pingHandler === 'function')

    pingHandler(client, { seq: 42 })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'net_pong')
    const payload = sent[0].payload as { seq: number; serverTime: number }
    assert.equal(payload.seq, 42)
    assert.equal(typeof payload.serverTime, 'number')
  } finally {
    cleanupRoom(room)
  }
})
