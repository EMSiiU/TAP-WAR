import { createClient, type SupabaseClient } from '@supabase/supabase-js'

export const DEFAULT_ORPHAN_MIN_AGE_MS = 10 * 60 * 1000
export const STORAGE_BUCKETS = ['avatars', 'emotes'] as const
export type ManagedBucket = (typeof STORAGE_BUCKETS)[number]

export type StorageObjectMeta = {
  path: string
  updatedAtMs: number | null
}

export type BucketCleanupReport = {
  bucket: ManagedBucket
  scannedFiles: number
  referencedFiles: number
  orphanFiles: number
  deletedFiles: number
  skippedRecent: number
  sampleOrphanPaths: string[]
  errors: string[]
}

export type StorageCleanupReport = {
  at: string
  dryRun: boolean
  minAgeMinutes: number
  totalDeleted: number
  totalOrphans: number
  buckets: BucketCleanupReport[]
}

export type StorageCleanupServiceStatus = {
  configured: boolean
  intervalHours: number
  running: boolean
  lastRunAt: string | null
  lastReport: StorageCleanupReport | null
  lastError: string | null
}

export type StorageCleanupGateway = {
  fetchReferencedPaths: () => Promise<{
    avatars: Set<string>
    emotes: Set<string>
  }>
  listBucketObjects: (bucket: ManagedBucket) => Promise<StorageObjectMeta[]>
  removeBucketObjects: (bucket: ManagedBucket, paths: string[]) => Promise<string[]>
}

export function findOrphanStoragePaths(
  files: readonly StorageObjectMeta[],
  referencedPaths: ReadonlySet<string>,
  nowMs: number,
  minAgeMs = DEFAULT_ORPHAN_MIN_AGE_MS,
): { orphans: string[]; skippedRecent: number } {
  const orphans: string[] = []
  let skippedRecent = 0

  for (const file of files) {
    if (!file.path || referencedPaths.has(file.path)) continue
    if (
      minAgeMs > 0 &&
      file.updatedAtMs !== null &&
      Number.isFinite(file.updatedAtMs) &&
      nowMs - file.updatedAtMs < minAgeMs
    ) {
      skippedRecent += 1
      continue
    }
    orphans.push(file.path)
  }

  return { orphans, skippedRecent }
}

export async function runStorageCleanupWithGateway(
  gateway: StorageCleanupGateway,
  options: {
    dryRun: boolean
    nowMs?: number
    minAgeMs?: number
  },
): Promise<StorageCleanupReport> {
  const nowMs = options.nowMs ?? Date.now()
  const minAgeMs = options.minAgeMs ?? DEFAULT_ORPHAN_MIN_AGE_MS
  const referenced = await gateway.fetchReferencedPaths()
  const buckets: BucketCleanupReport[] = []
  let totalDeleted = 0
  let totalOrphans = 0

  for (const bucket of STORAGE_BUCKETS) {
    const errors: string[] = []
    let files: StorageObjectMeta[] = []
    try {
      files = await gateway.listBucketObjects(bucket)
    } catch (err) {
      errors.push(err instanceof Error ? err.message : `Error listando bucket ${bucket}`)
    }

    const refSet = bucket === 'avatars' ? referenced.avatars : referenced.emotes
    const { orphans, skippedRecent } = findOrphanStoragePaths(files, refSet, nowMs, minAgeMs)
    let deletedFiles = 0

    if (!options.dryRun && orphans.length > 0) {
      for (let i = 0; i < orphans.length; i += 100) {
        const batch = orphans.slice(i, i + 100)
        try {
          const removed = await gateway.removeBucketObjects(bucket, batch)
          deletedFiles += removed.length
        } catch (err) {
          errors.push(err instanceof Error ? err.message : `Error eliminando objetos en ${bucket}`)
        }
      }
    }

    totalOrphans += orphans.length
    totalDeleted += deletedFiles

    buckets.push({
      bucket,
      scannedFiles: files.length,
      referencedFiles: refSet.size,
      orphanFiles: orphans.length,
      deletedFiles,
      skippedRecent,
      sampleOrphanPaths: orphans.slice(0, 15),
      errors,
    })
  }

  return {
    at: new Date(nowMs).toISOString(),
    dryRun: options.dryRun,
    minAgeMinutes: Math.round(minAgeMs / 60_000),
    totalDeleted,
    totalOrphans,
    buckets,
  }
}

function createSupabaseGateway(client: SupabaseClient): StorageCleanupGateway {
  return {
    async fetchReferencedPaths() {
      const avatars = new Set<string>()
      const emotes = new Set<string>()
      const pageSize = 1000
      let offset = 0

      for (;;) {
        const { data, error } = await client
          .from('profiles')
          .select('avatar_path, custom_emote_path')
          .range(offset, offset + pageSize - 1)
        if (error) {
          throw new Error(`No se pudieron leer referencias de profiles: ${error.message}`)
        }
        const rows = (data ?? []) as { avatar_path?: string | null; custom_emote_path?: string | null }[]
        for (const row of rows) {
          if (typeof row.avatar_path === 'string' && row.avatar_path) avatars.add(row.avatar_path)
          if (typeof row.custom_emote_path === 'string' && row.custom_emote_path) {
            emotes.add(row.custom_emote_path)
          }
        }
        if (rows.length < pageSize) break
        offset += pageSize
      }

      return { avatars, emotes }
    },

    async listBucketObjects(bucket: ManagedBucket) {
      const results: StorageObjectMeta[] = []
      const folders: string[] = ['']

      while (folders.length > 0) {
        const prefix = folders.shift()!
        let offset = 0
        for (;;) {
          const { data, error } = await client.storage.from(bucket).list(prefix, {
            limit: 100,
            offset,
          })
          if (error) {
            throw new Error(`Error listando ${bucket}/${prefix}: ${error.message}`)
          }
          const items = data ?? []
          for (const item of items) {
            if (!item.name) continue
            const fullPath = prefix ? `${prefix}/${item.name}` : item.name
            if (item.id === null) {
              folders.push(fullPath)
            } else {
              const updatedAtMs = item.updated_at ? Date.parse(item.updated_at) : null
              results.push({
                path: fullPath,
                updatedAtMs: updatedAtMs !== null && Number.isFinite(updatedAtMs) ? updatedAtMs : null,
              })
            }
          }
          if (items.length < 100) break
          offset += 100
        }
      }

      return results
    },

    async removeBucketObjects(bucket: ManagedBucket, paths: string[]) {
      if (paths.length === 0) return []
      const { data, error } = await client.storage.from(bucket).remove(paths)
      if (error) {
        throw new Error(`Error eliminando en ${bucket}: ${error.message}`)
      }
      return (data ?? []).map((item) => item.name).filter((name): name is string => Boolean(name))
    },
  }
}

export class StorageCleanupService {
  private readonly gateway: StorageCleanupGateway | null
  private intervalHours = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private lastRunAt: string | null = null
  private lastReport: StorageCleanupReport | null = null
  private lastError: string | null = null

  constructor(options?: {
    supabaseUrl?: string
    secretKey?: string
    gateway?: StorageCleanupGateway | null
  }) {
    if (options?.gateway !== undefined) {
      this.gateway = options.gateway
      return
    }
    const url = options?.supabaseUrl ?? process.env.SUPABASE_URL
    const secret = options?.secretKey ?? process.env.SUPABASE_SECRET_KEY
    if (url && secret) {
      const client = createClient(url, secret, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      })
      this.gateway = createSupabaseGateway(client)
    } else {
      this.gateway = null
    }
  }

  isConfigured(): boolean {
    return this.gateway !== null
  }

  getStatus(): StorageCleanupServiceStatus {
    return {
      configured: this.isConfigured(),
      intervalHours: this.intervalHours,
      running: this.running,
      lastRunAt: this.lastRunAt,
      lastReport: this.lastReport,
      lastError: this.lastError,
    }
  }

  async run(options: { dryRun: boolean; minAgeMs?: number }): Promise<StorageCleanupReport> {
    if (!this.gateway) {
      throw new Error('Configura SUPABASE_SECRET_KEY en el servidor para limpiar Storage.')
    }
    if (this.running) {
      throw new Error('Ya hay una limpieza de Storage en ejecución.')
    }
    this.running = true
    try {
      const report = await runStorageCleanupWithGateway(this.gateway, options)
      this.lastRunAt = report.at
      this.lastReport = report
      this.lastError = null
      return report
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Error ejecutando limpieza de Storage.'
      throw err
    } finally {
      this.running = false
    }
  }

  startSchedule(
    intervalHours: number,
    onComplete?: (report: StorageCleanupReport) => void,
  ): void {
    this.stopSchedule()
    if (!this.isConfigured() || !Number.isFinite(intervalHours) || intervalHours <= 0) {
      this.intervalHours = 0
      return
    }
    this.intervalHours = Math.round(intervalHours)
    const intervalMs = this.intervalHours * 3_600_000
    this.timer = setInterval(() => {
      void this.run({ dryRun: false })
        .then((report) => onComplete?.(report))
        .catch(() => {})
    }, intervalMs)
    this.timer.unref()
  }

  stopSchedule(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
