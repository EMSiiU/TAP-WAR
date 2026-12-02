import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RECONNECT_TTL_MS,
  clearReconnectionSession,
  loadReconnectionSession,
  saveReconnectionSession,
  type StorageLike,
} from '../src/game/reconnection.ts'
import { NetworkQualityTracker } from '../src/game/netQuality.ts'

function memoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v)
    },
    removeItem: (k) => {
      map.delete(k)
    },
  }
}

test('reconnection.ts guarda, valida cuenta/vigencia de 30s y limpia al expirar', () => {
  const storage = memoryStorage()
  saveReconnectionSession(
    {
      token: 'room-1:tok',
      roomCode: 'AB12CD',
      accountId: 'acc-1',
      savedAt: 10_000,
    },
    storage,
  )

  // Otra cuenta no puede reclamar la reserva.
  assert.equal(loadReconnectionSession('acc-2', 15_000, storage), null)

  // Dentro de 30 s (< RECONNECT_TTL_MS) devuelve la sesión.
  const loaded = loadReconnectionSession('acc-1', 10_000 + RECONNECT_TTL_MS - 1, storage)
  assert.equal(loaded?.token, 'room-1:tok')
  assert.equal(loaded?.roomCode, 'AB12CD')

  // Al vencer (>= 30 s) devuelve null y limpia el registro.
  assert.equal(loadReconnectionSession('acc-1', 10_000 + RECONNECT_TTL_MS, storage), null)
  assert.equal(loadReconnectionSession('acc-1', 10_001, storage), null)

  saveReconnectionSession(
    { token: 't2', roomCode: 'ZX99AA', accountId: 'acc-1', savedAt: 50_000 },
    storage,
  )
  clearReconnectionSession(storage)
  assert.equal(loadReconnectionSession('acc-1', 51_000, storage), null)
})

test('NetworkQualityTracker calcula RTT, jitter, pérdida de paquetes y niveles de calidad', () => {
  const tracker = new NetworkQualityTracker({ windowSize: 5, timeoutMs: 1000 })

  assert.equal(tracker.getSnapshot(0, false).quality, 'offline')

  // Pings estables bajos -> good
  tracker.recordPingSent(1, 100)
  tracker.recordPongReceived(1, 130) // 30 ms
  tracker.recordPingSent(2, 200)
  tracker.recordPongReceived(2, 240) // 40 ms
  const good = tracker.getSnapshot(250, true)
  assert.equal(good.rttMs, 40)
  assert.equal(good.jitterMs, 10)
  assert.equal(good.packetLossPct, 0)
  assert.equal(good.quality, 'good')
  assert.equal(good.hasPacketLossWarning, false)

  // Ping con 110 ms -> fair
  tracker.recordPingSent(3, 300)
  tracker.recordPongReceived(3, 410)
  const fair = tracker.getSnapshot(420, true)
  assert.equal(fair.rttMs, 110)
  assert.equal(fair.quality, 'fair')

  // Pings expirados sin pong -> packet loss >= 10% -> poor y advertencia activa
  tracker.recordPingSent(4, 500)
  const poor = tracker.getSnapshot(1600, true)
  assert.equal(poor.packetLossPct, 25)
  assert.equal(poor.quality, 'poor')
  assert.equal(poor.hasPacketLossWarning, true)
})
