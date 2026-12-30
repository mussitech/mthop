import { type Account } from '../accounts.ts'
import type { Bus, Peer } from '../bus.ts'
import { readUsage } from '../usage.ts'
import { HostCollector, type HostCollectorOptions } from './host.ts'
import { modelContextLimit } from './pricing.ts'
import { collectSessionTree, detectOrphans, readProcessList } from './processes.ts'
import {
  emptyTotals,
  SPARKLINE_BUCKETS,
  TranscriptCache,
  type TranscriptCacheOptions,
} from './telemetry.ts'
import type {
  MonitorAlert,
  MonitorSnapshot,
  QuotaAccountSnapshot,
  SessionHealthState,
  SessionMonitor,
  TimeWindow,
} from './types.ts'

const MIB = 1024 * 1024
const QUOTA_REFRESH_MS = 3 * 60_000
const WORKING_IDLE_MS = 90_000
const IDLE_MEM_ALERT_MS = 45 * 60_000
const IDLE_MEM_ALERT_BYTES = 250 * MIB
const ZOMBIE_IDLE_MS = 2 * 3_600_000
const BURN_OUTLIER_SHARE = 45
const BURN_OUTLIER_MIN_USD = 2
const CONTEXT_WARN_PERCENT = 80
const CONTEXT_CRIT_PERCENT = 92
const CACHE_LOW_PERCENT = 50
const CACHE_LOW_MIN_TURNS = 5

export interface MonitorCollectorOptions {
  bus: Bus
  accounts: Account[]
  quota?: boolean
  autoQuota?: boolean
  hostOptions?: HostCollectorOptions
  cacheOptions?: TranscriptCacheOptions
  onQuotaUpdate?: () => void
}

function formatMiB(bytes: number): string {
  if (bytes >= 1024 * MIB) return `${(bytes / (1024 * MIB)).toFixed(1)}G`
  return `${Math.round(bytes / MIB)}M`
}

function formatIdleShort(ms: number): string {
  const min = Math.floor(ms / 60_000)
  if (min < 60) return `${min}m`
  const hrs = Math.floor(min / 60)
  return `${hrs}h`
}

function resolveTool(
  accountName: string,
  accountMap: Map<string, Account>,
): 'claude' | 'agy' | 'unknown' {
  const acc = accountMap.get(accountName)
  if (acc) return acc.tool
  if (accountName === 'agy' || accountName.startsWith('agy-')) return 'agy'
  if (accountName === 'claude' || accountName.startsWith('claude-')) return 'claude'
  return 'unknown'
}

function classifySessionHealth(
  peer: Peer,
  idleMs: number,
  activeSubagents: number,
  cpuPercent: number,
  rssBytes: number,
): SessionHealthState {
  if (peer.status === 'limited') return 'limited'
  if (activeSubagents > 0 || idleMs < WORKING_IDLE_MS || cpuPercent >= 10) return 'working'
  if (
    rssBytes >= IDLE_MEM_ALERT_BYTES &&
    (idleMs >= ZOMBIE_IDLE_MS || (idleMs >= IDLE_MEM_ALERT_MS && peer.status !== 'listening'))
  ) {
    return 'zombie'
  }
  if (peer.status === 'listening') return 'listening'
  return 'idle'
}

export class MonitorCollector {
  readonly #bus: Bus
  readonly #accounts: Account[]
  readonly #accountMap: Map<string, Account>
  readonly #host: HostCollector
  readonly #cache: TranscriptCache
  readonly #quotaEnabled: boolean
  readonly #autoQuota: boolean
  readonly #onQuotaUpdate: (() => void) | undefined
  readonly #quotaState = new Map<string, QuotaAccountSnapshot>()
  #quotaInFlight = false
  #lastQuotaRefreshAt = 0
  #disposed = false
  #quotaAbort: AbortController | null = null

  constructor(options: MonitorCollectorOptions) {
    this.#bus = options.bus
    this.#accounts = options.accounts
    this.#accountMap = new Map(options.accounts.map((acc) => [acc.name, acc]))
    this.#host = new HostCollector(options.hostOptions)
    this.#cache = new TranscriptCache(options.cacheOptions)
    this.#quotaEnabled = options.quota ?? true
    this.#autoQuota = options.autoQuota ?? true
    this.#onQuotaUpdate = options.onQuotaUpdate

    for (const acc of this.#accounts) {
      this.#quotaState.set(acc.name, {
        account: acc.name,
        tool: acc.tool,
        groups: null,
        updatedAt: null,
        loading: this.#quotaEnabled,
      })
    }
  }

  #isDisposed(): boolean {
    return this.#disposed
  }

  dispose(): void {
    this.#disposed = true
    if (this.#quotaAbort) {
      this.#quotaAbort.abort()
      this.#quotaAbort = null
    }
  }

  triggerQuotaRefresh(force = false): void {
    if (this.#disposed || !this.#quotaEnabled || this.#quotaInFlight) return
    const now = Date.now()
    if (
      !force &&
      this.#lastQuotaRefreshAt > 0 &&
      now - this.#lastQuotaRefreshAt < QUOTA_REFRESH_MS
    ) {
      return
    }
    this.#quotaInFlight = true
    this.#lastQuotaRefreshAt = now
    const controller = new AbortController()
    this.#quotaAbort = controller

    for (const acc of this.#accounts) {
      const current = this.#quotaState.get(acc.name)
      if (current) current.loading = true
    }

    const tasks = this.#accounts.map(async (acc) => {
      try {
        const groups = await readUsage(acc, controller.signal)
        if (this.#isDisposed()) return
        this.#quotaState.set(acc.name, {
          account: acc.name,
          tool: acc.tool,
          groups: groups ?? null,
          updatedAt: Date.now(),
          loading: false,
        })
      } catch {
        if (this.#isDisposed()) return
        const prev = this.#quotaState.get(acc.name)
        this.#quotaState.set(acc.name, {
          account: acc.name,
          tool: acc.tool,
          groups: prev?.groups ?? null,
          updatedAt: prev?.updatedAt ?? null,
          loading: false,
        })
      }
      if (!this.#isDisposed()) this.#onQuotaUpdate?.()
    })

    void Promise.allSettled(tasks).finally(() => {
      if (this.#quotaAbort === controller) this.#quotaAbort = null
      this.#quotaInFlight = false
      if (!this.#isDisposed()) this.#onQuotaUpdate?.()
    })
  }

  async collect(window: TimeWindow, now = Date.now()): Promise<MonitorSnapshot> {
    if (this.#quotaEnabled && this.#autoQuota) this.triggerQuotaRefresh(false)

    const [host, procs] = await Promise.all([this.#host.sample(), readProcessList()])
    if (this.#isDisposed()) {
      return {
        window,
        generatedAt: now,
        host,
        sessions: [],
        orphans: [],
        quota: [],
        quotaEnabled: this.#quotaEnabled,
        alerts: [],
        totalHourlyUsd: 0,
        totalWindowTokens: 0,
        activeSessions: 0,
        activeSubagents: 0,
        totalWindowSubagents: 0,
        totalBackgroundTasks: 0,
        globalSparkline: Array<number>(SPARKLINE_BUCKETS).fill(0),
      }
    }
    const peers = this.#bus.peers().filter((peer) => peer.status !== 'offline')
    const busStats = this.#bus.monitorStats(now)

    const managedRootPids: number[] = []
    for (const peer of peers) {
      if (peer.pid > 0) managedRootPids.push(peer.pid)
    }

    const globalSparkline = Array<number>(SPARKLINE_BUCKETS).fill(0)
    const sessions: SessionMonitor[] = []

    for (const peer of peers) {
      const tool = resolveTool(peer.account, this.#accountMap)
      const tree = collectSessionTree(procs, peer.pid)
      const stats = busStats.get(peer.name) ?? { pending: 0, overdueAsks: 0 }

      const telemetry =
        tool === 'claude' && peer.transcript
          ? this.#cache.readClaudeSession(peer.transcript, window, now)
          : tool === 'agy' && peer.conversation
            ? this.#cache.readAgySession(peer.conversation, window, now)
            : peer.transcript
              ? this.#cache.readClaudeSession(peer.transcript, window, now)
              : null

      const lastActivityAt = Math.max(peer.usedAt, telemetry?.lastActivityAt ?? 0)
      const idleMs = lastActivityAt > 0 ? Math.max(0, now - lastActivityAt) : 0
      const activeSubagents = telemetry?.activeSubagents ?? 0
      const health = classifySessionHealth(
        peer,
        idleMs,
        activeSubagents,
        tree.cpuPercent,
        tree.rssBytes,
      )

      const sparkline = telemetry?.sparkline ?? Array<number>(SPARKLINE_BUCKETS).fill(0)
      for (let i = 0; i < SPARKLINE_BUCKETS; i++) {
        globalSparkline[i] = (globalSparkline[i] ?? 0) + (sparkline[i] ?? 0)
      }

      const contextTokens = telemetry?.contextTokens ?? 0
      const contextLimit = telemetry?.model
        ? modelContextLimit(telemetry.model, contextTokens)
        : contextTokens > 0
          ? (telemetry?.contextLimit ?? modelContextLimit(null, contextTokens))
          : null
      const contextPercent =
        contextLimit && contextLimit > 0
          ? Math.min(100, (contextTokens / contextLimit) * 100)
          : null

      const flags: string[] = []
      if (health === 'limited') flags.push('limited')
      if (health === 'zombie') flags.push('zombie')
      if (contextPercent !== null && contextPercent >= CONTEXT_WARN_PERCENT) flags.push('ctx')
      if (
        telemetry?.cacheHitPercent !== null &&
        telemetry?.cacheHitPercent !== undefined &&
        telemetry.cacheHitPercent < CACHE_LOW_PERCENT &&
        telemetry.tokens.turns >= CACHE_LOW_MIN_TURNS
      ) {
        flags.push('cache')
      }
      if (idleMs >= IDLE_MEM_ALERT_MS && tree.rssBytes >= IDLE_MEM_ALERT_BYTES) {
        flags.push('idle-ram')
      }
      if (stats.overdueAsks > 0) flags.push('overdue')
      if (tree.backgroundTasks.some((task) => task.elapsedSec >= 3600)) flags.push('bg-long')

      sessions.push({
        name: peer.name,
        account: peer.account,
        tool,
        cwd: peer.cwd,
        pid: peer.pid,
        status: peer.status === 'offline' ? 'online' : peer.status,
        health,
        model: telemetry?.model ?? null,
        limited: peer.limit !== null,
        usedAt: peer.usedAt,
        lastActivityAt,
        idleMs,
        rssBytes: tree.rssBytes,
        cpuPercent: tree.cpuPercent,
        children: tree.children,
        backgroundTasks: tree.backgroundTasks,
        subagents: telemetry?.subagents ?? [],
        activeSubagents,
        windowSubagents: telemetry?.windowSubagents ?? 0,
        totalSubagents: telemetry?.totalSubagents ?? 0,
        tokens: telemetry?.tokens ?? emptyTotals(),
        windowTokens: telemetry?.windowTokens ?? emptyTotals(),
        hourlyUsd: telemetry?.hourlyUsd ?? 0,
        burnSharePercent: 0,
        contextTokens,
        contextLimit,
        contextPercent,
        cacheHitPercent: telemetry?.cacheHitPercent ?? null,
        pendingMessages: stats.pending,
        overdueAsks: stats.overdueAsks,
        partialTranscript: telemetry?.partial ?? false,
        sparkline,
        flags,
      })
    }

    const totalHourlyUsd = sessions.reduce((sum, s) => sum + s.hourlyUsd, 0)
    const totalWindowTokens = sessions.reduce((sum, s) => sum + s.windowTokens.total, 0)
    for (const s of sessions) {
      s.burnSharePercent = totalHourlyUsd > 0 ? (s.hourlyUsd / totalHourlyUsd) * 100 : 0
      if (s.burnSharePercent >= BURN_OUTLIER_SHARE && s.hourlyUsd >= BURN_OUTLIER_MIN_USD) {
        s.flags.push('burn')
      }
    }

    const orphans = detectOrphans(procs, managedRootPids)
    const alerts = this.#buildAlerts(host, sessions, orphans)
    const activeSessions = sessions.filter((s) => s.health === 'working').length
    const activeSubagents = sessions.reduce((sum, s) => sum + s.activeSubagents, 0)
    const totalWindowSubagents = sessions.reduce((sum, s) => sum + s.windowSubagents, 0)
    const totalBackgroundTasks = sessions.reduce((sum, s) => sum + s.backgroundTasks.length, 0)

    return {
      window,
      generatedAt: now,
      host,
      sessions,
      orphans,
      quota: [...this.#quotaState.values()],
      quotaEnabled: this.#quotaEnabled,
      alerts,
      totalHourlyUsd,
      totalWindowTokens,
      activeSessions,
      activeSubagents,
      totalWindowSubagents,
      totalBackgroundTasks,
      globalSparkline,
    }
  }

  #buildAlerts(
    host: MonitorSnapshot['host'],
    sessions: SessionMonitor[],
    orphans: MonitorSnapshot['orphans'],
  ): MonitorAlert[] {
    const alerts: MonitorAlert[] = []

    if (host.level === 'critical') {
      alerts.push({
        level: 'critical',
        code: 'host-critical',
        subject: 'host',
        message: `host critical: ${host.reasons.join(', ')}`,
      })
    } else if (host.level === 'degraded') {
      alerts.push({
        level: 'warn',
        code: 'host-degraded',
        subject: 'host',
        message: `host degraded: ${host.reasons.join(', ')}`,
      })
    }

    for (const s of sessions) {
      if (s.health === 'limited') {
        alerts.push({
          level: 'critical',
          code: 'limited',
          subject: s.name,
          message: `${s.name}: stopped at limit`,
        })
      }
      if (s.burnSharePercent >= BURN_OUTLIER_SHARE && s.hourlyUsd >= BURN_OUTLIER_MIN_USD) {
        alerts.push({
          level: 'warn',
          code: 'burn-outlier',
          subject: s.name,
          message: `${s.name}: ${Math.round(s.burnSharePercent)}% burn ($${s.hourlyUsd.toFixed(2)}/h)`,
        })
      }
      if (s.contextPercent !== null && s.contextPercent >= CONTEXT_WARN_PERCENT) {
        alerts.push({
          level: s.contextPercent >= CONTEXT_CRIT_PERCENT ? 'critical' : 'warn',
          code: 'context-high',
          subject: s.name,
          message: `${s.name}: ctx ${Math.round(s.contextPercent)}%`,
        })
      }
      if (
        s.cacheHitPercent !== null &&
        s.cacheHitPercent < CACHE_LOW_PERCENT &&
        s.tokens.turns >= CACHE_LOW_MIN_TURNS
      ) {
        alerts.push({
          level: 'warn',
          code: 'cache-low',
          subject: s.name,
          message: `${s.name}: cache ${Math.round(s.cacheHitPercent)}%`,
        })
      }
      if (s.idleMs >= IDLE_MEM_ALERT_MS && s.rssBytes >= IDLE_MEM_ALERT_BYTES) {
        alerts.push({
          level: s.health === 'zombie' ? 'critical' : 'warn',
          code: s.health === 'zombie' ? 'zombie' : 'idle-ram',
          subject: s.name,
          message: `${s.name}: idle ${formatIdleShort(s.idleMs)} holding ${formatMiB(s.rssBytes)}`,
        })
      }
      if (s.overdueAsks > 0) {
        alerts.push({
          level: 'warn',
          code: 'overdue-ask',
          subject: s.name,
          message: `${s.name}: ${s.overdueAsks} overdue ask${s.overdueAsks === 1 ? '' : 's'}`,
        })
      }
      for (const task of s.backgroundTasks) {
        if (task.elapsedSec >= 3600) {
          alerts.push({
            level: 'warn',
            code: 'bg-long',
            subject: s.name,
            message: `${s.name}: bg task ${task.label} (${formatIdleShort(task.elapsedSec * 1000)})`,
          })
        }
      }
    }

    const detached = orphans.filter((o) => o.reason === 'detached')
    if (detached.length > 0) {
      const totalRss = detached.reduce((sum, o) => sum + o.rssBytes, 0)
      alerts.push({
        level: 'critical',
        code: 'orphans',
        subject: 'orphans',
        message: `${detached.length} orphan${detached.length === 1 ? '' : 's'} (${formatMiB(totalRss)})`,
      })
    }

    alerts.sort((a, b) => {
      if (a.level !== b.level) return a.level === 'critical' ? -1 : 1
      return 0
    })
    return alerts
  }
}
