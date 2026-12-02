export type NetworkQualityLevel = 'good' | 'fair' | 'poor' | 'offline'

export type NetworkQualitySnapshot = {
  rttMs: number | null
  jitterMs: number
  packetLossPct: number
  quality: NetworkQualityLevel
  hasPacketLossWarning: boolean
}

type PingEntry =
  | { status: 'pending'; sentAtMs: number }
  | { status: 'ack'; rttMs: number }
  | { status: 'lost' }

export class NetworkQualityTracker {
  private readonly windowSize: number
  private readonly timeoutMs: number
  private readonly entries = new Map<number, PingEntry>()
  private readonly order: number[] = []

  constructor(options?: { windowSize?: number; timeoutMs?: number }) {
    this.windowSize = Math.max(1, options?.windowSize ?? 10)
    this.timeoutMs = Math.max(200, options?.timeoutMs ?? 4000)
  }

  recordPingSent(seq: number, sentAtMs: number) {
    if (!Number.isInteger(seq) || !Number.isFinite(sentAtMs)) return
    this.entries.set(seq, { status: 'pending', sentAtMs })
    this.order.push(seq)
    this.trimWindow()
  }

  recordPongReceived(seq: number, receivedAtMs: number) {
    const entry = this.entries.get(seq)
    if (!entry || entry.status !== 'pending' || !Number.isFinite(receivedAtMs)) return
    const rttMs = Math.max(0, Math.round(receivedAtMs - entry.sentAtMs))
    this.entries.set(seq, { status: 'ack', rttMs })
  }

  expirePending(nowMs: number) {
    if (!Number.isFinite(nowMs)) return
    for (const [seq, entry] of this.entries) {
      if (entry.status === 'pending' && nowMs - entry.sentAtMs >= this.timeoutMs) {
        this.entries.set(seq, { status: 'lost' })
      }
    }
  }

  reset() {
    this.entries.clear()
    this.order.length = 0
  }

  getSnapshot(nowMs: number, isConnected = true): NetworkQualitySnapshot {
    this.expirePending(nowMs)

    if (!isConnected) {
      return {
        rttMs: null,
        jitterMs: 0,
        packetLossPct: 0,
        quality: 'offline',
        hasPacketLossWarning: false,
      }
    }

    const ackRtts: number[] = []
    let lostCount = 0
    for (const seq of this.order) {
      const entry = this.entries.get(seq)
      if (!entry) continue
      if (entry.status === 'ack') ackRtts.push(entry.rttMs)
      else if (entry.status === 'lost') lostCount += 1
    }

    const completed = ackRtts.length + lostCount
    const packetLossPct = completed > 0 ? Math.round((lostCount / completed) * 100) : 0
    const rttMs = ackRtts.length > 0 ? ackRtts[ackRtts.length - 1] : null

    let jitterMs = 0
    if (ackRtts.length >= 2) {
      let diffSum = 0
      for (let i = 1; i < ackRtts.length; i += 1) {
        diffSum += Math.abs(ackRtts[i] - ackRtts[i - 1])
      }
      jitterMs = Math.round(diffSum / (ackRtts.length - 1))
    }

    let quality: NetworkQualityLevel = 'good'
    if (packetLossPct >= 10 || (rttMs !== null && rttMs >= 160)) {
      quality = 'poor'
    } else if (packetLossPct >= 5 || (rttMs !== null && rttMs >= 90)) {
      quality = 'fair'
    }

    return {
      rttMs,
      jitterMs,
      packetLossPct,
      quality,
      hasPacketLossWarning: packetLossPct >= 5,
    }
  }

  private trimWindow() {
    while (this.order.length > this.windowSize) {
      const oldest = this.order.shift()
      if (oldest !== undefined) {
        this.entries.delete(oldest)
      }
    }
  }
}
