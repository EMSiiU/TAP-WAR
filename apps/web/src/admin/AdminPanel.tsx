import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '../auth/supabase'
import {
  AdminApiError,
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
  type AdminEventCategory,
  type AdminOverviewResponse,
  type AdminRoomSnapshot,
  type ModerationSnapshot,
  type ResourceSample,
  type StorageCleanupReport,
  type StorageCleanupServiceStatus,
} from './adminApi'
import './admin.css'

type AdminTab = 'overview' | 'rooms' | 'control' | 'moderation'
type PollIntervalMs = 1000 | 2000 | 5000

const GAME_MODE_LABELS: Record<string, string> = {
  ffa: 'Todos vs Todos',
  tdm: 'Equipos',
  gungame: 'Juego de armas',
  practice: 'Campo de tiro',
}

const PHASE_LABELS: Record<string, string> = {
  waiting: 'En espera',
  playing: 'En partida',
  finished: 'Finalizada',
}

function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(s / 3600)
  const mins = Math.floor((s % 3600) / 60)
  const secs = s % 60
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, '0')}m`
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`
  return `${secs}s`
}

function formatClockTime(isoOrMs: string | number): string {
  const d = new Date(isoOrMs)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleTimeString('es-MX', { hour12: false })
}

type ChartSeries = {
  label: string
  values: number[]
  variant: 'primary' | 'secondary'
}

function buildPolylinePoints(
  values: number[],
  maxVal: number,
  width: number,
  height: number,
  padX: number,
  padY: number,
): string {
  if (values.length === 0) return ''
  const plotW = width - padX * 2
  const plotH = height - padY * 2
  const denom = Math.max(1e-6, maxVal)
  if (values.length === 1) {
    const y = padY + plotH * (1 - Math.min(1, Math.max(0, values[0] / denom)))
    return `${padX},${y.toFixed(1)} ${(padX + plotW).toFixed(1)},${y.toFixed(1)}`
  }
  return values
    .map((v, idx) => {
      const x = padX + (idx / (values.length - 1)) * plotW
      const y = padY + plotH * (1 - Math.min(1, Math.max(0, v / denom)))
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

function MetricChart({
  title,
  currentLabel,
  series,
  unit,
  suggestedMax,
  threshold,
}: {
  title: string
  currentLabel: string
  series: ChartSeries[]
  unit: string
  suggestedMax?: number
  threshold?: number
}) {
  const width = 360
  const height = 110
  const padX = 8
  const padY = 10
  const allValues = series.flatMap((s) => s.values)
  const rawMax = Math.max(suggestedMax ?? 1, threshold ?? 0, ...allValues)
  const maxVal = rawMax <= 0 ? 1 : rawMax * 1.15

  const primaryPoints = buildPolylinePoints(series[0]?.values ?? [], maxVal, width, height, padX, padY)
  const primaryArea = primaryPoints
    ? `${padX},${height - padY} ${primaryPoints} ${width - padX},${height - padY}`
    : ''
  const secondaryPoints = series[1]
    ? buildPolylinePoints(series[1].values, maxVal, width, height, padX, padY)
    : ''

  const thresholdY =
    typeof threshold === 'number' && threshold > 0
      ? padY + (height - padY * 2) * (1 - Math.min(1, threshold / maxVal))
      : null

  return (
    <article className="admin-panel-box">
      <div className="admin-box-header">
        <h2>{title}</h2>
        <span className="admin-box-meta">{currentLabel}</span>
      </div>
      <svg
        className="admin-chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${title}: ${currentLabel}`}
      >
        <line x1={padX} y1={padY} x2={width - padX} y2={padY} className="admin-chart-gridline" />
        <line
          x1={padX}
          y1={height / 2}
          x2={width - padX}
          y2={height / 2}
          className="admin-chart-gridline"
        />
        <line
          x1={padX}
          y1={height - padY}
          x2={width - padX}
          y2={height - padY}
          className="admin-chart-gridline"
        />
        {thresholdY !== null && (
          <line
            x1={padX}
            y1={thresholdY.toFixed(1)}
            x2={width - padX}
            y2={thresholdY.toFixed(1)}
            className="admin-chart-threshold"
          />
        )}
        {primaryArea && <polygon points={primaryArea} className="admin-chart-area-primary" />}
        {primaryPoints && <polyline points={primaryPoints} className="admin-chart-line-primary" />}
        {secondaryPoints && (
          <polyline points={secondaryPoints} className="admin-chart-line-secondary" />
        )}
      </svg>
      <div className="admin-chart-legend">
        {series.map((s) => {
          const latest = s.values.at(-1)
          return (
            <span key={s.label} className="admin-legend-item">
              <span className={`admin-dot is-${s.variant}`} aria-hidden="true" />
              {s.label}: {latest !== undefined ? `${latest}${unit}` : '—'}
            </span>
          )
        })}
        {typeof threshold === 'number' && (
          <span className="admin-legend-item">Presupuesto tick: {threshold}{unit}</span>
        )}
      </div>
    </article>
  )
}

export default function AdminPanel({
  serverUrl,
  onBack,
}: {
  serverUrl: string
  onBack: () => void
}) {
  const [tab, setTab] = useState<AdminTab>('overview')
  const [pollMs, setPollMs] = useState<PollIntervalMs>(2000)
  const [liveEnabled, setLiveEnabled] = useState(true)
  const [refreshTick, setRefreshTick] = useState(0)

  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const [busyAction, setBusyAction] = useState(false)

  // Salas y conexiones
  const [roomSearch, setRoomSearch] = useState('')
  const [modeFilter, setModeFilter] = useState('all')
  const [phaseFilter, setPhaseFilter] = useState('all')
  const [confirmCloseCode, setConfirmCloseCode] = useState<string | null>(null)

  // Control y eventos
  const [announceTarget, setAnnounceTarget] = useState('')
  const [announceText, setAnnounceText] = useState('')
  const [maintenanceInput, setMaintenanceInput] = useState('')
  const [eventFilter, setEventFilter] = useState<'all' | AdminEventCategory>('all')

  // Moderación y Storage
  const [moderation, setModeration] = useState<ModerationSnapshot | null>(null)
  const [storageStatus, setStorageStatus] = useState<StorageCleanupServiceStatus | null>(null)
  const [storageReport, setStorageReport] = useState<StorageCleanupReport | null>(null)
  const [confirmPurgeStorage, setConfirmPurgeStorage] = useState(false)
  const [suspendUsername, setSuspendUsername] = useState('')
  const [suspendAccountId, setSuspendAccountId] = useState('')
  const [suspendDuration, setSuspendDuration] = useState(60)
  const [suspendReason, setSuspendReason] = useState('')

  const getFreshToken = useCallback(async (): Promise<string> => {
    if (!supabase) throw new AdminApiError(401, 'Supabase no está configurado.')
    const {
      data: { session },
      error: sessionErr,
    } = await supabase.auth.getSession()
    if (sessionErr || !session?.access_token) {
      throw new AdminApiError(401, 'Tu sesión expiró. Vuelve a iniciar sesión.')
    }
    return session.access_token
  }, [])

  const runLoad = useCallback(
    async (isAlive: () => boolean) => {
      try {
        const token = await getFreshToken()
        const data = await fetchAdminOverview(serverUrl, token)
        if (!isAlive()) return
        setOverview(data)
        setError('')
      } catch (err) {
        if (!isAlive()) return
        setError(
          err instanceof Error
            ? err.message
            : 'No se pudo consultar el estado del servidor en tiempo real.',
        )
      } finally {
        if (isAlive()) setLoading(false)
      }
    },
    [serverUrl, getFreshToken],
  )

  useEffect(() => {
    let active = true
    const isAlive = () => active
    queueMicrotask(() => {
      if (active) void runLoad(isAlive)
    })
    if (!liveEnabled) {
      return () => {
        active = false
      }
    }
    const timer = window.setInterval(() => {
      void runLoad(isAlive)
    }, pollMs)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [runLoad, liveEnabled, pollMs, refreshTick])

  const triggerImmediateRefresh = useCallback(() => {
    setRefreshTick((n) => n + 1)
  }, [])

  const loadModerationAndStorage = useCallback(async () => {
    try {
      const token = await getFreshToken()
      const [modSnap, storSnap] = await Promise.all([
        fetchAdminModeration(serverUrl, token),
        fetchStorageStatus(serverUrl, token),
      ])
      setModeration(modSnap)
      setStorageStatus(storSnap)
      if (storSnap.lastReport) {
        setStorageReport(storSnap.lastReport)
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No se pudo cargar el estado de moderación y Storage.',
      )
    }
  }, [serverUrl, getFreshToken])

  useEffect(() => {
    if (tab !== 'moderation') return
    let active = true
    queueMicrotask(() => {
      if (active) void loadModerationAndStorage()
    })
    return () => {
      active = false
    }
  }, [tab, loadModerationAndStorage])

  async function handleSuspendSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (busyAction) return
    setBusyAction(true)
    setError('')
    setActionNotice('')
    try {
      const token = await getFreshToken()
      const res = await suspendAdminAccount(serverUrl, token, {
        ...(suspendUsername.trim() ? { username: suspendUsername.trim() } : {}),
        ...(suspendAccountId.trim() ? { accountId: suspendAccountId.trim() } : {}),
        reason: suspendReason.trim(),
        durationMinutes: suspendDuration,
      })
      setSuspendUsername('')
      setSuspendAccountId('')
      setSuspendReason('')
      setActionNotice(
        `Cuenta ${res.suspension.username || res.suspension.accountId} suspendida${res.kickedRooms > 0 ? ` y expulsada de ${res.kickedRooms} sala(s)` : ''}.`,
      )
      await loadModerationAndStorage()
      triggerImmediateRefresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo suspender la cuenta.')
    } finally {
      setBusyAction(false)
    }
  }

  async function handleLiftSuspension(suspensionId: string) {
    if (busyAction) return
    setBusyAction(true)
    setError('')
    setActionNotice('')
    try {
      const token = await getFreshToken()
      const res = await liftAdminSuspension(serverUrl, token, suspensionId)
      setActionNotice(
        `Suspensión levantada para ${res.suspension.username || res.suspension.accountId || suspensionId}.`,
      )
      await loadModerationAndStorage()
      triggerImmediateRefresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo levantar la suspensión.')
    } finally {
      setBusyAction(false)
    }
  }

  async function handleStorageCleanup(dryRun: boolean) {
    if (busyAction) return
    if (!dryRun && !confirmPurgeStorage) {
      setConfirmPurgeStorage(true)
      return
    }
    setConfirmPurgeStorage(false)
    setBusyAction(true)
    setError('')
    setActionNotice('')
    try {
      const token = await getFreshToken()
      const res = await runAdminStorageCleanup(serverUrl, token, dryRun)
      setStorageReport(res.report)
      setActionNotice(
        dryRun
          ? `Escaneo completado: ${res.report.totalOrphans} archivo(s) huérfano(s) detectado(s).`
          : `Purga completada: ${res.report.totalDeleted} archivo(s) eliminado(s) de Storage.`,
      )
      await loadModerationAndStorage()
      triggerImmediateRefresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo ejecutar la limpieza de Storage.')
    } finally {
      setBusyAction(false)
    }
  }

  async function handleKickPlayer(roomCode: string, sessionId: string, playerName: string) {
    if (busyAction) return
    setBusyAction(true)
    setError('')
    setActionNotice('')
    try {
      const token = await getFreshToken()
      await kickRoomPlayer(serverUrl, token, roomCode, sessionId)
      setActionNotice(`Se expulsó a ${playerName || sessionId} de la sala ${roomCode}.`)
      triggerImmediateRefresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo expulsar al jugador.')
    } finally {
      setBusyAction(false)
    }
  }

  async function handleCloseRoom(roomCode: string) {
    if (busyAction) return
    if (confirmCloseCode !== roomCode) {
      setConfirmCloseCode(roomCode)
      return
    }
    setConfirmCloseCode(null)
    setBusyAction(true)
    setError('')
    setActionNotice('')
    try {
      const token = await getFreshToken()
      await closeAdminRoom(serverUrl, token, roomCode)
      setActionNotice(`Sala ${roomCode} cerrada por administración.`)
      triggerImmediateRefresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cerrar la sala.')
    } finally {
      setBusyAction(false)
    }
  }

  async function handleSendAnnouncement(event: React.FormEvent) {
    event.preventDefault()
    const trimmed = announceText.trim()
    if (!trimmed || busyAction) return
    setBusyAction(true)
    setError('')
    setActionNotice('')
    try {
      const token = await getFreshToken()
      const res = await sendAdminAnnouncement(serverUrl, token, {
        message: trimmed,
        ...(announceTarget ? { roomCode: announceTarget } : {}),
      })
      setAnnounceText('')
      setActionNotice(
        announceTarget
          ? `Aviso enviado a la sala ${announceTarget}.`
          : `Aviso global enviado a ${res.deliveredRooms} sala(s).`,
      )
      triggerImmediateRefresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo enviar el aviso.')
    } finally {
      setBusyAction(false)
    }
  }

  async function handleToggleMaintenance(nextEnabled: boolean) {
    if (busyAction) return
    setBusyAction(true)
    setError('')
    setActionNotice('')
    try {
      const token = await getFreshToken()
      const res = await updateMaintenanceMode(
        serverUrl,
        token,
        nextEnabled,
        maintenanceInput.trim() || undefined,
      )
      setActionNotice(
        res.maintenance.enabled
          ? 'Modo mantenimiento activado: no se podrán crear nuevas salas.'
          : 'Modo mantenimiento desactivado.',
      )
      triggerImmediateRefresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo actualizar el modo mantenimiento.')
    } finally {
      setBusyAction(false)
    }
  }

  async function handleRetryResults() {
    if (busyAction) return
    setBusyAction(true)
    setError('')
    setActionNotice('')
    try {
      const token = await getFreshToken()
      const res = await retryAdminResults(serverUrl, token)
      setActionNotice(
        `Reintento completado. Pendientes actuales en cola: ${res.resultsStore.pendingCount}.`,
      )
      triggerImmediateRefresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo reintentar la cola de resultados.')
    } finally {
      setBusyAction(false)
    }
  }

  const history: ResourceSample[] = overview?.history ?? []

  const filteredRooms = useMemo<AdminRoomSnapshot[]>(() => {
    const rooms = overview?.rooms ?? []
    const needle = roomSearch.trim().toLowerCase()
    return rooms.filter((room) => {
      if (modeFilter !== 'all' && room.gameMode !== modeFilter) return false
      if (phaseFilter !== 'all' && room.phase !== phaseFilter) return false
      if (!needle) return true
      if (room.code.toLowerCase().includes(needle) || room.name.toLowerCase().includes(needle)) {
        return true
      }
      return room.players.some((p) => p.name.toLowerCase().includes(needle))
    })
  }, [overview?.rooms, roomSearch, modeFilter, phaseFilter])

  const filteredEvents = useMemo(() => {
    const events = overview?.recentEvents ?? []
    if (eventFilter === 'all') return events
    return events.filter((ev) => ev.category === eventFilter)
  }, [overview?.recentEvents, eventFilter])

  const maintenanceActive = overview?.server.maintenance.enabled ?? false
  const res = overview?.resources
  const counters = overview?.counters
  const resultsStore = overview?.resultsStore

  return (
    <main className="admin-page">
      <header className="admin-header">
        <div>
          <span className="admin-eyebrow">TAP-WAR · ADMINISTRACIÓN EN TIEMPO REAL</span>
          <h1>Centro de control y recursos</h1>
          <p className="admin-subtitle">
            {overview
              ? `Node ${overview.server.nodeVersion} (${overview.server.platform}) · ${overview.server.cpuCores} núcleos · Uptime ${formatDuration(overview.server.uptimeSec)}`
              : 'Conectando con la telemetría del servidor…'}
          </p>
        </div>

        <div className="admin-header-controls">
          <span
            className={`admin-live-pill${maintenanceActive ? ' is-maintenance' : !liveEnabled ? ' is-paused' : ''}`}
          >
            {maintenanceActive ? 'MANTENIMIENTO' : liveEnabled ? 'EN VIVO' : 'PAUSADO'}
          </span>

          <label className="admin-subtitle" htmlFor="admin-poll-select">
            Frecuencia
          </label>
          <select
            id="admin-poll-select"
            value={pollMs}
            onChange={(e) => setPollMs(Number(e.target.value) as PollIntervalMs)}
          >
            <option value={1000}>1 s</option>
            <option value={2000}>2 s</option>
            <option value={5000}>5 s</option>
          </select>

          <button type="button" onClick={() => setLiveEnabled((prev) => !prev)}>
            {liveEnabled ? 'Pausar' : 'Reanudar'}
          </button>
          <button type="button" onClick={triggerImmediateRefresh} disabled={loading}>
            Actualizar
          </button>
          <button type="button" className="admin-btn-primary" onClick={onBack}>
            Volver al lobby
          </button>
        </div>
      </header>

      <nav className="admin-tabs" aria-label="Secciones del panel de administración">
        <button
          type="button"
          aria-current={tab === 'overview' ? 'page' : undefined}
          onClick={() => setTab('overview')}
        >
          Resumen y recursos
        </button>
        <button
          type="button"
          aria-current={tab === 'rooms' ? 'page' : undefined}
          onClick={() => setTab('rooms')}
        >
          Salas y conexiones ({overview?.rooms.length ?? 0})
        </button>
        <button
          type="button"
          aria-current={tab === 'control' ? 'page' : undefined}
          onClick={() => setTab('control')}
        >
          Control y eventos ({overview?.recentEvents.length ?? 0})
        </button>
        <button
          type="button"
          aria-current={tab === 'moderation' ? 'page' : undefined}
          onClick={() => setTab('moderation')}
        >
          Moderación y Storage
        </button>
        <span className="admin-last-updated">
          Última muestra: {res ? formatClockTime(res.at) : '—'}
        </span>
      </nav>

      {maintenanceActive && overview && (
        <div className="admin-banner is-warn" role="status">
          Modo mantenimiento activo: {overview.server.maintenance.message}
        </div>
      )}
      {error && (
        <div className="admin-banner is-error" role="alert">
          {error}
        </div>
      )}
      {actionNotice && (
        <div className="admin-banner is-success" role="status">
          {actionNotice}
        </div>
      )}

      {overview && res && (
        <section className="admin-kpi-grid" aria-label="Indicadores principales">
          <article className="admin-kpi-card">
            <span className="admin-kpi-label">Jugadores en línea</span>
            <strong className="admin-kpi-value">{res.activePlayers}</strong>
            <span className="admin-kpi-detail">
              +{res.activeBots} NPCs · {res.inputsPerSec} inputs/s
            </span>
          </article>
          <article className="admin-kpi-card">
            <span className="admin-kpi-label">Salas activas</span>
            <strong className="admin-kpi-value">
              {res.activeRooms} / {overview.server.maxActiveRooms}
            </strong>
            <span className="admin-kpi-detail">{res.activeBullets} proyectiles en vuelo</span>
          </article>
          <article className={`admin-kpi-card${res.cpuPercent >= 80 ? ' is-warn' : ''}`}>
            <span className="admin-kpi-label">CPU del proceso</span>
            <strong className="admin-kpi-value">{res.cpuPercent}%</strong>
            <span className="admin-kpi-detail">{overview.server.cpuCores} núcleos lógicos</span>
          </article>
          <article className="admin-kpi-card">
            <span className="admin-kpi-label">Memoria RSS / Heap</span>
            <strong className="admin-kpi-value">{res.rssMb} MB</strong>
            <span className="admin-kpi-detail">
              Heap {res.heapUsedMb}/{res.heapTotalMb} MB · SO {res.systemMemUsedPercent}%
            </span>
          </article>
          <article className={`admin-kpi-card${res.tickP95Ms >= 33.3 ? ' is-warn' : ''}`}>
            <span className="admin-kpi-label">Simulación / Event Loop</span>
            <strong className="admin-kpi-value">{res.tickAvgMs} ms</strong>
            <span className="admin-kpi-detail">
              p95 {res.tickP95Ms} ms · Lag {res.eventLoopLagP95Ms} ms
            </span>
          </article>
          <article className={`admin-kpi-card${(resultsStore?.pendingCount ?? 0) > 0 ? ' is-warn' : ''}`}>
            <span className="admin-kpi-label">Cola de resultados</span>
            <strong className="admin-kpi-value">
              {resultsStore?.configured ? resultsStore.pendingCount : 'OFF'}
            </strong>
            <span className="admin-kpi-detail">
              {resultsStore?.configured
                ? `En envío: ${resultsStore.busyCount}`
                : 'Sin SUPABASE_SECRET_KEY'}
            </span>
          </article>
        </section>
      )}

      {loading && !overview && (
        <div className="admin-panel-box">
          <p role="status">Cargando telemetría en tiempo real…</p>
        </div>
      )}

      {overview && res && tab === 'overview' && (
        <>
          <section className="admin-chart-grid" aria-label="Gráficas de recursos en tiempo real">
            <MetricChart
              title="CPU del proceso y Event Loop Lag"
              currentLabel={`${res.cpuPercent}% CPU · Lag p95 ${res.eventLoopLagP95Ms} ms`}
              unit=""
              suggestedMax={100}
              series={[
                { label: 'CPU (%)', values: history.map((h) => h.cpuPercent), variant: 'primary' },
                {
                  label: 'Lag p95 (ms)',
                  values: history.map((h) => h.eventLoopLagP95Ms),
                  variant: 'secondary',
                },
              ]}
            />
            <MetricChart
              title="Uso de memoria (RSS y Heap utilizado)"
              currentLabel={`RSS ${res.rssMb} MB · Heap ${res.heapUsedMb} MB`}
              unit=" MB"
              suggestedMax={Math.max(128, res.rssMb)}
              series={[
                { label: 'RSS', values: history.map((h) => h.rssMb), variant: 'primary' },
                { label: 'Heap usado', values: history.map((h) => h.heapUsedMb), variant: 'secondary' },
              ]}
            />
            <MetricChart
              title="Conexiones e inputs por segundo"
              currentLabel={`${res.activePlayers} jugadores · ${res.inputsPerSec} msg/s`}
              unit=""
              suggestedMax={20}
              series={[
                { label: 'Inputs/s', values: history.map((h) => h.inputsPerSec), variant: 'primary' },
                {
                  label: 'Jugadores',
                  values: history.map((h) => h.activePlayers),
                  variant: 'secondary',
                },
              ]}
            />
            <MetricChart
              title="Duración del tick de simulación (30 Hz)"
              currentLabel={`Prom ${res.tickAvgMs} ms · p95 ${res.tickP95Ms} ms · Max ${res.tickMaxMs} ms`}
              unit=" ms"
              suggestedMax={10}
              threshold={33.3}
              series={[
                { label: 'Tick prom', values: history.map((h) => h.tickAvgMs), variant: 'primary' },
                { label: 'Tick p95', values: history.map((h) => h.tickP95Ms), variant: 'secondary' },
              ]}
            />
          </section>

          <section className="admin-split-grid" aria-label="Salud y persistencia">
            <article className="admin-panel-box">
              <h2>Seguridad y tráfico acumulado</h2>
              <div className="admin-kv-list">
                <div className="admin-kv-item">
                  <span>Autenticaciones OK / Fallidas</span>
                  <strong>
                    {counters?.authSuccessTotal ?? 0} / {counters?.authFailedTotal ?? 0}
                  </strong>
                </div>
                <div className="admin-kv-item">
                  <span>Rate limit (Matchmake / API)</span>
                  <strong>
                    {counters?.rateLimitMatchmakeBlocked ?? 0} / {counters?.rateLimitApiBlocked ?? 0}
                  </strong>
                </div>
                <div className="admin-kv-item">
                  <span>Partidas iniciadas / finalizadas</span>
                  <strong>
                    {counters?.matchesStartedTotal ?? 0} / {counters?.matchesFinishedTotal ?? 0}
                  </strong>
                </div>
                <div className="admin-kv-item">
                  <span>RAM del sistema libre / total</span>
                  <strong>
                    {res.systemFreeMemMb} / {res.systemTotalMemMb} MB
                  </strong>
                </div>
              </div>
            </article>

            <article className="admin-panel-box">
              <div className="admin-box-header">
                <h2>Persistencia de resultados (ResultStore)</h2>
                <button
                  type="button"
                  onClick={() => void handleRetryResults()}
                  disabled={busyAction || !resultsStore?.configured}
                >
                  Reintentar cola
                </button>
              </div>
              <div className="admin-kv-list">
                <div className="admin-kv-item">
                  <span>Estado</span>
                  <strong>{resultsStore?.configured ? 'Activo' : 'Deshabilitado'}</strong>
                </div>
                <div className="admin-kv-item">
                  <span>Pendientes / En envío</span>
                  <strong>
                    {resultsStore?.pendingCount ?? 0} / {resultsStore?.busyCount ?? 0}
                  </strong>
                </div>
                <div className="admin-kv-item">
                  <span>Último guardado OK</span>
                  <strong>
                    {resultsStore?.lastSuccessAt ? formatClockTime(resultsStore.lastSuccessAt) : '—'}
                  </strong>
                </div>
                <div className="admin-kv-item">
                  <span>Último fallo</span>
                  <strong>
                    {resultsStore?.lastErrorMessage
                      ? `${formatClockTime(resultsStore.lastErrorAt ?? '')} · ${resultsStore.lastErrorMessage}`
                      : 'Ninguno'}
                  </strong>
                </div>
              </div>
            </article>
          </section>
        </>
      )}

      {overview && tab === 'rooms' && (
        <section className="admin-panel-box" aria-label="Salas y jugadores conectados">
          <div className="admin-toolbar">
            <input
              type="search"
              placeholder="Buscar por código, nombre de sala o jugador…"
              value={roomSearch}
              onChange={(e) => setRoomSearch(e.target.value)}
              aria-label="Buscar salas o jugadores"
            />
            <select
              value={modeFilter}
              onChange={(e) => setModeFilter(e.target.value)}
              aria-label="Filtrar por modo"
            >
              <option value="all">Todos los modos</option>
              <option value="ffa">Todos vs Todos</option>
              <option value="tdm">Equipos</option>
              <option value="gungame">Juego de armas</option>
              <option value="practice">Campo de tiro</option>
            </select>
            <select
              value={phaseFilter}
              onChange={(e) => setPhaseFilter(e.target.value)}
              aria-label="Filtrar por fase"
            >
              <option value="all">Todas las fases</option>
              <option value="waiting">En espera</option>
              <option value="playing">En partida</option>
              <option value="finished">Finalizada</option>
            </select>
          </div>

          {filteredRooms.length === 0 ? (
            <p className="admin-empty">No hay salas activas que coincidan con el filtro.</p>
          ) : (
            <div className="admin-rooms-list">
              {filteredRooms.map((room) => (
                <article key={room.code} className="admin-room-card">
                  <div className="admin-room-header">
                    <div>
                      <div className="admin-room-title">
                        <span className="admin-room-code">{room.code}</span>
                        <strong>{room.name}</strong>
                        <span className={`admin-badge is-${room.phase}`}>
                          {PHASE_LABELS[room.phase] ?? room.phase}
                        </span>
                        <span className="admin-badge">
                          {GAME_MODE_LABELS[room.gameMode] ?? room.gameMode}
                        </span>
                        {room.isPrivate && <span className="admin-badge is-private">Privada</span>}
                      </div>
                      <div className="admin-room-meta">
                        Mapa: {room.environment}/{room.mapSize} · Jugadores: {room.clients}/{room.maxClients}
                        {room.bots > 0 ? ` (+${room.bots} bots)` : ''} · Balas: {room.bullets} · Tiempo:{' '}
                        {formatDuration(room.timeRemaining)} · Anfitrión: {room.hostName || '—'}
                      </div>
                    </div>

                    <div className="admin-room-actions">
                      <button
                        type="button"
                        onClick={() => {
                          setAnnounceTarget(room.code)
                          setTab('control')
                        }}
                      >
                        Anunciar aquí
                      </button>
                      <button
                        type="button"
                        className="admin-btn-danger"
                        disabled={busyAction}
                        onClick={() => void handleCloseRoom(room.code)}
                      >
                        {confirmCloseCode === room.code ? 'Confirmar cierre' : 'Cerrar sala'}
                      </button>
                    </div>
                  </div>

                  {room.players.length > 0 && (
                    <div className="admin-table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Jugador</th>
                            <th>Cuenta</th>
                            <th>Equipo</th>
                            <th>HP</th>
                            <th>K / D</th>
                            <th>Arma / Munición</th>
                            <th>Último input</th>
                            <th>Token</th>
                            <th>Acción</th>
                          </tr>
                        </thead>
                        <tbody>
                          {room.players.map((p) => (
                            <tr key={p.sessionId}>
                              <td>
                                <strong>{p.name}</strong> {p.isHost ? '(Host)' : ''}
                              </td>
                              <td>{p.accountIdShort || '—'}</td>
                              <td>{p.team || p.teamColor}</td>
                              <td>{p.isDead ? 'Caído' : `${p.hp} HP`}</td>
                              <td>
                                {p.kills} / {p.deaths}
                              </td>
                              <td>
                                {p.weaponType} ({p.maxAmmo > 0 ? `${p.ammo}/${p.maxAmmo}` : 'Melé'})
                              </td>
                              <td>{p.lastInputAgoMs !== null ? `${p.lastInputAgoMs} ms` : 'Inactivo'}</td>
                              <td>
                                {p.tokenExpiresInSec !== null
                                  ? formatDuration(p.tokenExpiresInSec)
                                  : '—'}
                              </td>
                              <td>
                                <div className="admin-table-actions">
                                  <button
                                    type="button"
                                    className="admin-btn-danger"
                                    disabled={busyAction}
                                    onClick={() => void handleKickPlayer(room.code, p.sessionId, p.name)}
                                  >
                                    Expulsar
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyAction}
                                    onClick={() => {
                                      setSuspendUsername(p.name)
                                      setTab('moderation')
                                    }}
                                  >
                                    Suspender
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>
      )}

      {overview && tab === 'control' && (
        <section className="admin-split-grid" aria-label="Control operativo y eventos">
          <article className="admin-panel-box">
            <h2>Aviso en vivo a salas</h2>
            <p className="admin-subtitle">
              Muestra un banner en pantalla dentro de las arenas activas (máximo 140 caracteres).
            </p>
            <form className="admin-form-stack" onSubmit={(e) => void handleSendAnnouncement(e)}>
              <div className="admin-form-row">
                <select
                  value={announceTarget}
                  onChange={(e) => setAnnounceTarget(e.target.value)}
                  aria-label="Destino del aviso"
                >
                  <option value="">Todas las salas activas ({overview.rooms.length})</option>
                  {overview.rooms.map((r) => (
                    <option key={r.code} value={r.code}>
                      Sala {r.code} — {r.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="admin-form-row">
                <input
                  type="text"
                  maxLength={140}
                  placeholder="Ej. Reinicio programado en 5 minutos…"
                  value={announceText}
                  onChange={(e) => setAnnounceText(e.target.value)}
                  aria-label="Mensaje del aviso"
                />
                <button
                  type="submit"
                  className="admin-btn-primary"
                  disabled={busyAction || !announceText.trim()}
                >
                  Enviar aviso
                </button>
              </div>
            </form>

            <hr />

            <h2>Modo mantenimiento</h2>
            <p className="admin-subtitle">
              Bloquea la creación de nuevas salas (HTTP 503) manteniendo activas las partidas en curso.
            </p>
            <div className="admin-form-stack">
              <input
                type="text"
                maxLength={160}
                placeholder="Mensaje opcional para jugadores en el lobby…"
                value={maintenanceInput}
                onChange={(e) => setMaintenanceInput(e.target.value)}
                aria-label="Mensaje de mantenimiento"
              />
              <div className="admin-form-row">
                {maintenanceActive ? (
                  <button
                    type="button"
                    className="admin-btn-primary"
                    disabled={busyAction}
                    onClick={() => void handleToggleMaintenance(false)}
                  >
                    Desactivar mantenimiento
                  </button>
                ) : (
                  <button
                    type="button"
                    className="admin-btn-danger"
                    disabled={busyAction}
                    onClick={() => void handleToggleMaintenance(true)}
                  >
                    Activar mantenimiento
                  </button>
                )}
              </div>
            </div>
          </article>

          <article className="admin-panel-box">
            <div className="admin-box-header">
              <h2>Registro de eventos recientes</h2>
              <select
                value={eventFilter}
                onChange={(e) => setEventFilter(e.target.value as 'all' | AdminEventCategory)}
                aria-label="Filtrar eventos por categoría"
              >
                <option value="all">Todas las categorías</option>
                <option value="room">Salas</option>
                <option value="auth">Autenticación</option>
                <option value="admin">Administración</option>
                <option value="system">Sistema</option>
              </select>
            </div>

            {filteredEvents.length === 0 ? (
              <p className="admin-empty">Sin eventos registrados en esta categoría.</p>
            ) : (
              <div className="admin-events-list">
                {filteredEvents.map((ev) => (
                  <div key={ev.id} className={`admin-event-row is-${ev.level}`}>
                    <span className="admin-event-time">{formatClockTime(ev.at)}</span>
                    <span className="admin-event-cat">{ev.category}</span>
                    <span>{ev.message}</span>
                  </div>
                ))}
              </div>
            )}
          </article>
        </section>
      )}

      {overview && tab === 'moderation' && (
        <>
          <section className="admin-split-grid" aria-label="Moderación de cuentas y limpieza de Storage">
            <article className="admin-panel-box">
              <h2>Suspender cuenta temporalmente</h2>
              <p className="admin-subtitle">
                Bloquea la entrada en la arena (`verifyArenaAccount`) y expulsa de salas activas al instante.
              </p>
              <form className="admin-form-stack" onSubmit={(e) => void handleSuspendSubmit(e)}>
                <div className="admin-form-row">
                  <input
                    type="text"
                    placeholder="Username (ej. Jugador1)"
                    maxLength={20}
                    value={suspendUsername}
                    onChange={(e) => setSuspendUsername(e.target.value)}
                    aria-label="Username a suspender"
                  />
                  <select
                    value={suspendDuration}
                    onChange={(e) => setSuspendDuration(Number(e.target.value))}
                    aria-label="Duración de la suspensión"
                  >
                    <option value={15}>15 minutos</option>
                    <option value={60}>1 hora</option>
                    <option value={1440}>24 horas</option>
                    <option value={10080}>7 días</option>
                    <option value={0}>Indefinida</option>
                  </select>
                </div>
                <div className="admin-form-row">
                  <input
                    type="text"
                    placeholder="UUID de cuenta opcional (opcional si indicas username)"
                    maxLength={36}
                    value={suspendAccountId}
                    onChange={(e) => setSuspendAccountId(e.target.value)}
                    aria-label="UUID opcional a suspender"
                  />
                </div>
                <div className="admin-form-row">
                  <input
                    type="text"
                    placeholder="Motivo de la suspensión (obligatorio)…"
                    maxLength={160}
                    value={suspendReason}
                    onChange={(e) => setSuspendReason(e.target.value)}
                    aria-label="Motivo de suspensión"
                    required
                  />
                  <button
                    type="submit"
                    className="admin-btn-danger"
                    disabled={
                      busyAction ||
                      !suspendReason.trim() ||
                      (!suspendUsername.trim() && !suspendAccountId.trim())
                    }
                  >
                    Aplicar suspensión
                  </button>
                </div>
              </form>

              <div className="admin-box-header admin-subsection-head">
                <h2>Suspensiones activas ({moderation?.activeSuspensions.length ?? 0})</h2>
              </div>
              {!moderation || moderation.activeSuspensions.length === 0 ? (
                <p className="admin-empty">No hay suspensiones activas actualmente.</p>
              ) : (
                <div className="admin-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Objetivo</th>
                        <th>Motivo</th>
                        <th>Expira</th>
                        <th>Por</th>
                        <th>Acción</th>
                      </tr>
                    </thead>
                    <tbody>
                      {moderation.activeSuspensions.map((s) => (
                        <tr key={s.id}>
                          <td>
                            <strong>{s.username || s.accountId?.slice(0, 8) || '—'}</strong>
                          </td>
                          <td>{s.reason}</td>
                          <td>{s.expiresAt ? formatClockTime(s.expiresAt) : 'Indefinida'}</td>
                          <td>{s.createdBy}</td>
                          <td>
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => void handleLiftSuspension(s.id)}
                            >
                              Levantar
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </article>

            <article className="admin-panel-box">
              <div className="admin-box-header">
                <h2>Limpieza de Supabase Storage</h2>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void loadModerationAndStorage()}
                >
                  Recargar estado
                </button>
              </div>
              <p className="admin-subtitle">
                Detecta y elimina archivos en `avatars` y `emotes` sin referencia en `profiles` (con 10 min de margen).
              </p>

              <div className="admin-kv-list">
                <div className="admin-kv-item">
                  <span>Servicio Storage</span>
                  <strong>{storageStatus?.configured ? 'Disponible' : 'Requiere SUPABASE_SECRET_KEY'}</strong>
                </div>
                <div className="admin-kv-item">
                  <span>Programación automática</span>
                  <strong>
                    {storageStatus && storageStatus.intervalHours > 0
                      ? `Cada ${storageStatus.intervalHours} h`
                      : 'Solo manual'}
                  </strong>
                </div>
              </div>

              <div className="admin-form-row admin-subsection-head">
                <button
                  type="button"
                  className="admin-btn-primary"
                  disabled={busyAction || !storageStatus?.configured}
                  onClick={() => void handleStorageCleanup(true)}
                >
                  Escanear huérfanos (dry-run)
                </button>
                <button
                  type="button"
                  className="admin-btn-danger"
                  disabled={busyAction || !storageStatus?.configured}
                  onClick={() => void handleStorageCleanup(false)}
                >
                  {confirmPurgeStorage ? 'Confirmar purga definitiva' : 'Purgar huérfanos'}
                </button>
              </div>

              {storageReport && (
                <div className="admin-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Bucket</th>
                        <th>Escaneados</th>
                        <th>En uso</th>
                        <th>Huérfanos</th>
                        <th>Eliminados</th>
                        <th>Recientes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {storageReport.buckets.map((b) => (
                        <tr key={b.bucket}>
                          <td><strong>{b.bucket}</strong></td>
                          <td>{b.scannedFiles}</td>
                          <td>{b.referencedFiles}</td>
                          <td>{b.orphanFiles}</td>
                          <td>{b.deletedFiles}</td>
                          <td>{b.skippedRecent}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </article>
          </section>

          <section className="admin-panel-box" aria-label="Historial de moderación">
            <div className="admin-box-header">
              <h2>Historial de moderación y bloqueos ({moderation?.history.length ?? 0})</h2>
            </div>
            {!moderation || moderation.history.length === 0 ? (
              <p className="admin-empty">Sin acciones de moderación registradas.</p>
            ) : (
              <div className="admin-events-list">
                {moderation.history.map((entry) => (
                  <div
                    key={entry.id}
                    className={`admin-event-row${entry.kind === 'suspend' ? ' is-warn' : ''}`}
                  >
                    <span className="admin-event-time">{formatClockTime(entry.at)}</span>
                    <span className="admin-event-cat">{entry.kind}</span>
                    <span>
                      <strong>{entry.target}</strong> · {entry.detail} ({entry.actor})
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </main>
  )
}
