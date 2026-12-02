import os from 'node:os'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import type { ResultStoreStatus } from './results.js'

export type AdminEventLevel = 'info' | 'warn' | 'error'
export type AdminEventCategory = 'room' | 'auth' | 'admin' | 'system'

export type AdminEvent = {
  id: number
  at: string
  level: AdminEventLevel
  category: AdminEventCategory
  message: string
}

export type ResourceSample = {
  at: number
  cpuPercent: number
  rssMb: number
  heapUsedMb: number
  heapTotalMb: number
  externalMb: number
  systemMemUsedPercent: number
  eventLoopLagMeanMs: number
  eventLoopLagP95Ms: number
  activeRooms: number
  activePlayers: number
  activeBots: number
  activeBullets: number
  tickAvgMs: number
  tickP95Ms: number
  inputsPerSec: number
}

export type AdminPlayerSnapshot = {
  sessionId: string
  accountIdShort: string
  name: string
  skin: string
  team: string
  teamColor: string
  hp: number
  isDead: boolean
  kills: number
  deaths: number
  weaponType: string
  ammo: number
  maxAmmo: number
  dashes: number
  isHost: boolean
  connectedAt: string
  lastInputAgoMs: number | null
  tokenExpiresInSec: number | null
}

export type AdminRoomSnapshot = {
  roomId: string
  code: string
  name: string
  gameMode: string
  environment: string
  mapSize: string
  isPrivate: boolean
  phase: string
  clients: number
  maxClients: number
  spectators?: number
  bots: number
  bullets: number
  pickups: number
  powerUps: number
  timeRemaining: number
  killsToWin: number
  hostName: string
  isPaused: boolean
  createdAt: string
  startedAt: string
  players: AdminPlayerSnapshot[]
}

export interface AdminRoomController {
  getAdminSnapshot(): AdminRoomSnapshot
  adminAnnounce(message: string, durationMs?: number): void
  adminKickPlayer(sessionId: string, reason?: string): { ok: boolean; playerName?: string }
  adminKickByAccount?(accountId?: string, username?: string, reason?: string): boolean
  adminCloseRoom(reason?: string): Promise<void>
}

export type MaintenanceState = {
  enabled: boolean
  message: string
}

export type AdminCounters = {
  authSuccessTotal: number
  authFailedTotal: number
  rateLimitMatchmakeBlocked: number
  rateLimitApiBlocked: number
  matchesStartedTotal: number
  matchesFinishedTotal: number
  adminActionsTotal: number
}

export type AdminOverviewResponse = {
  server: {
    startedAt: string
    uptimeSec: number
    nodeVersion: string
    platform: string
    cpuCores: number
    isProduction: boolean
    maxActiveRooms: number
    maintenance: MaintenanceState
  }
  resources: ResourceSample & {
    tickMaxMs: number
    systemTotalMemMb: number
    systemFreeMemMb: number
  }
  history: ResourceSample[]
  rooms: AdminRoomSnapshot[]
  counters: AdminCounters
  resultsStore: ResultStoreStatus
  recentEvents: AdminEvent[]
}

const MAX_HISTORY_SAMPLES = 60
const MAX_EVENTS = 50
const MAX_TICK_SAMPLES = 300
const SAMPLE_INTERVAL_MS = 2000

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 100) / 100
}

function bytesToMb(bytes: number): number {
  return round2(bytes / (1024 * 1024))
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(sortedAsc.length * p) - 1))
  return sortedAsc[idx]
}

export class AdminTelemetry {
  private readonly startedAtMs = Date.now()
  private readonly startedAtIso = new Date(this.startedAtMs).toISOString()
  private readonly rooms = new Map<string, AdminRoomController>()
  private readonly tickSamples: number[] = []
  private readonly history: ResourceSample[] = []
  private readonly recentEvents: AdminEvent[] = []
  private nextEventId = 0

  private maintenanceMode = false
  private maintenanceMessage = ''

  private authSuccessTotal = 0
  private authFailedTotal = 0
  private rateLimitMatchmakeBlocked = 0
  private rateLimitApiBlocked = 0
  private matchesStartedTotal = 0
  private matchesFinishedTotal = 0
  private adminActionsTotal = 0

  private inputWindowCount = 0
  private lastSampleAtMs = Date.now()
  private lastCpuUsage = process.cpuUsage()
  private lastTickMaxMs = 0

  private loopDelayHistogram: IntervalHistogram | null = null
  private sampleTimer: ReturnType<typeof setInterval> | null = null

  registerRoom(code: string, room: AdminRoomController) {
    if (!code || typeof code !== 'string') return
    this.rooms.set(code.toUpperCase(), room)
  }

  unregisterRoom(code?: string) {
    if (!code || typeof code !== 'string') return
    this.rooms.delete(code.toUpperCase())
  }

  getRoom(code?: string): AdminRoomController | undefined {
    if (!code || typeof code !== 'string') return undefined
    return this.rooms.get(code.trim().toUpperCase())
  }

  getAllRooms(): AdminRoomController[] {
    return [...this.rooms.values()]
  }

  getMaintenance(): MaintenanceState {
    return {
      enabled: this.maintenanceMode,
      message: this.maintenanceMessage,
    }
  }

  setMaintenance(enabled: boolean, message?: string, actor?: string): MaintenanceState {
    this.maintenanceMode = Boolean(enabled)
    const trimmed = typeof message === 'string' ? message.trim().slice(0, 160) : ''
    this.maintenanceMessage = this.maintenanceMode
      ? trimmed || 'Servidor en mantenimiento. No se pueden crear nuevas salas en este momento.'
      : ''
    const actorTag = actor ? ` por ${actor}` : ''
    this.logEvent(
      this.maintenanceMode ? 'warn' : 'info',
      'admin',
      `Modo mantenimiento ${this.maintenanceMode ? 'activado' : 'desactivado'}${actorTag}.`,
    )
    return this.getMaintenance()
  }

  recordAuthSuccess() {
    this.authSuccessTotal += 1
  }

  recordAuthFailure() {
    this.authFailedTotal += 1
  }

  recordRateLimitBlocked(bucket: 'matchmake' | 'api') {
    if (bucket === 'matchmake') this.rateLimitMatchmakeBlocked += 1
    else this.rateLimitApiBlocked += 1
  }

  recordMatchStarted() {
    this.matchesStartedTotal += 1
  }

  recordMatchFinished() {
    this.matchesFinishedTotal += 1
  }

  recordAdminAction(summary?: string) {
    this.adminActionsTotal += 1
    if (summary) {
      this.logEvent('info', 'admin', summary)
    }
  }

  recordInputMessage() {
    this.inputWindowCount += 1
  }

  recordTickDuration(ms: number) {
    if (!Number.isFinite(ms) || ms < 0) return
    this.tickSamples.push(ms)
    if (this.tickSamples.length > MAX_TICK_SAMPLES) {
      this.tickSamples.shift()
    }
  }

  logEvent(level: AdminEventLevel, category: AdminEventCategory, message: string) {
    const clean = message.trim().slice(0, 220)
    if (!clean) return
    const event: AdminEvent = {
      id: ++this.nextEventId,
      at: new Date().toISOString(),
      level,
      category,
      message: clean,
    }
    this.recentEvents.unshift(event)
    if (this.recentEvents.length > MAX_EVENTS) {
      this.recentEvents.length = MAX_EVENTS
    }
  }

  startSampling(intervalMs = SAMPLE_INTERVAL_MS) {
    if (this.sampleTimer) return
    if (!this.loopDelayHistogram) {
      this.loopDelayHistogram = monitorEventLoopDelay({ resolution: 20 })
      this.loopDelayHistogram.enable()
    }
    this.lastSampleAtMs = Date.now()
    this.lastCpuUsage = process.cpuUsage()
    this.captureSample()
    this.sampleTimer = setInterval(() => {
      this.captureSample()
    }, intervalMs)
    this.sampleTimer.unref()
  }

  stopSampling() {
    if (this.sampleTimer) {
      clearInterval(this.sampleTimer)
      this.sampleTimer = null
    }
    if (this.loopDelayHistogram) {
      this.loopDelayHistogram.disable()
      this.loopDelayHistogram = null
    }
  }

  captureSample(nowMs = Date.now()): ResourceSample {
    const elapsedMs = Math.max(1, nowMs - this.lastSampleAtMs)
    const cpuDelta = process.cpuUsage(this.lastCpuUsage)
    const cpuTotalUs = cpuDelta.user + cpuDelta.system
    const cores = Math.max(1, os.cpus().length)
    const cpuPercent = round2(Math.min(100, (cpuTotalUs / (elapsedMs * 1000 * cores)) * 100))

    this.lastSampleAtMs = nowMs
    this.lastCpuUsage = process.cpuUsage()

    const mem = process.memoryUsage()
    const totalSysMem = Math.max(1, os.totalmem())
    const freeSysMem = Math.max(0, os.freemem())
    const systemMemUsedPercent = round2(((totalSysMem - freeSysMem) / totalSysMem) * 100)

    let lagMeanMs = 0
    let lagP95Ms = 0
    if (this.loopDelayHistogram) {
      lagMeanMs = round2(Math.max(0, this.loopDelayHistogram.mean / 1e6))
      lagP95Ms = round2(Math.max(0, this.loopDelayHistogram.percentile(95) / 1e6))
      this.loopDelayHistogram.reset()
    }

    const roomSnapshots = this.getRoomSnapshots()
    let activePlayers = 0
    let activeBots = 0
    let activeBullets = 0
    for (const room of roomSnapshots) {
      activePlayers += room.clients
      activeBots += room.bots
      activeBullets += room.bullets
    }

    const tickStats = this.computeTickStats()
    this.lastTickMaxMs = tickStats.maxMs

    const inputsPerSec = round2((this.inputWindowCount * 1000) / elapsedMs)
    this.inputWindowCount = 0

    const sample: ResourceSample = {
      at: nowMs,
      cpuPercent,
      rssMb: bytesToMb(mem.rss),
      heapUsedMb: bytesToMb(mem.heapUsed),
      heapTotalMb: bytesToMb(mem.heapTotal),
      externalMb: bytesToMb(mem.external),
      systemMemUsedPercent,
      eventLoopLagMeanMs: lagMeanMs,
      eventLoopLagP95Ms: lagP95Ms,
      activeRooms: roomSnapshots.length,
      activePlayers,
      activeBots,
      activeBullets,
      tickAvgMs: tickStats.avgMs,
      tickP95Ms: tickStats.p95Ms,
      inputsPerSec,
    }

    this.history.push(sample)
    if (this.history.length > MAX_HISTORY_SAMPLES) {
      this.history.shift()
    }

    return sample
  }

  getHistory(): ResourceSample[] {
    return [...this.history]
  }

  getRecentEvents(): AdminEvent[] {
    return [...this.recentEvents]
  }

  getOverview(options: {
    isProduction: boolean
    maxActiveRooms: number
    resultsStore: ResultStoreStatus
  }): AdminOverviewResponse {
    const rooms = this.getRoomSnapshots()
    const latest = this.history.at(-1) ?? this.captureSample()
    const totalSysMem = Math.max(1, os.totalmem())
    const freeSysMem = Math.max(0, os.freemem())

    let activePlayers = 0
    let activeBots = 0
    let activeBullets = 0
    for (const room of rooms) {
      activePlayers += room.clients
      activeBots += room.bots
      activeBullets += room.bullets
    }

    const tickStats = this.computeTickStats()
    const resourcesSnapshot: ResourceSample = {
      ...latest,
      activeRooms: rooms.length,
      activePlayers,
      activeBots,
      activeBullets,
      tickAvgMs: tickStats.avgMs || latest.tickAvgMs,
      tickP95Ms: tickStats.p95Ms || latest.tickP95Ms,
    }

    return {
      server: {
        startedAt: this.startedAtIso,
        uptimeSec: Math.floor((Date.now() - this.startedAtMs) / 1000),
        nodeVersion: process.version,
        platform: `${process.platform}/${process.arch}`,
        cpuCores: Math.max(1, os.cpus().length),
        isProduction: options.isProduction,
        maxActiveRooms: options.maxActiveRooms,
        maintenance: this.getMaintenance(),
      },
      resources: {
        ...resourcesSnapshot,
        tickMaxMs: Math.max(tickStats.maxMs, this.lastTickMaxMs),
        systemTotalMemMb: bytesToMb(totalSysMem),
        systemFreeMemMb: bytesToMb(freeSysMem),
      },
      history: this.getHistory(),
      rooms,
      counters: {
        authSuccessTotal: this.authSuccessTotal,
        authFailedTotal: this.authFailedTotal,
        rateLimitMatchmakeBlocked: this.rateLimitMatchmakeBlocked,
        rateLimitApiBlocked: this.rateLimitApiBlocked,
        matchesStartedTotal: this.matchesStartedTotal,
        matchesFinishedTotal: this.matchesFinishedTotal,
        adminActionsTotal: this.adminActionsTotal,
      },
      resultsStore: options.resultsStore,
      recentEvents: this.getRecentEvents(),
    }
  }

  private getRoomSnapshots(): AdminRoomSnapshot[] {
    const snapshots: AdminRoomSnapshot[] = []
    for (const room of this.rooms.values()) {
      try {
        snapshots.push(room.getAdminSnapshot())
      } catch {
        // Ignore rooms currently tearing down.
      }
    }
    return snapshots.sort((a, b) => b.clients - a.clients || a.code.localeCompare(b.code))
  }

  private computeTickStats(): { avgMs: number; p95Ms: number; maxMs: number } {
    if (this.tickSamples.length === 0) {
      return { avgMs: 0, p95Ms: 0, maxMs: 0 }
    }
    let sum = 0
    for (const sample of this.tickSamples) sum += sample
    const sorted = [...this.tickSamples].sort((a, b) => a - b)
    return {
      avgMs: round2(sum / sorted.length),
      p95Ms: round2(percentile(sorted, 0.95)),
      maxMs: round2(sorted[sorted.length - 1]),
    }
  }
}

export const adminTelemetry = new AdminTelemetry()
