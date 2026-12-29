import type { UsageGroup } from '../usage.ts'

export type TimeWindow = '15m' | '1h' | 'today' | 'session'
export type SortKey = 'burn' | 'context' | 'idle' | 'ram' | 'name'
export type FilterMode = 'all' | 'active' | 'alerts'
export type HealthLevel = 'ok' | 'degraded' | 'critical'
export type SessionHealthState = 'working' | 'listening' | 'idle' | 'limited' | 'zombie'

export interface HostHealth {
  level: HealthLevel
  reasons: string[]
  cpuPercent: number
  load1m: number
  load5m: number
  cores: number
  memUsedBytes: number
  memTotalBytes: number
  memPercent: number
  swapUsedBytes: number
  swapTotalBytes: number
  pressureLevel: 1 | 2 | 4 | null
  sampledAt: number
}

export interface TokenTotals {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  thinking: number
  total: number
  costUsd: number
  turns: number
}

export interface SubagentSnapshot {
  id: string
  role: string
  model: string | null
  status: 'active' | 'done'
  startedAt: number | null
  lastActivityAt: number
  durationMs: number
  tokens: TokenTotals
  contextTokens: number
}

export interface ProcessEntry {
  pid: number
  ppid: number
  cpuPercent: number
  rssBytes: number
  tty: string
  elapsedSec: number
  comm: string
  args: string
}

export interface ChildProcessInfo {
  pid: number
  name: string
  cpuPercent: number
  rssBytes: number
}

export interface BackgroundTaskInfo {
  pid: number
  label: string
  elapsedSec: number
  cpuPercent: number
  rssBytes: number
}

export interface OrphanProcess {
  pid: number
  tool: 'claude' | 'agy'
  tty: string
  elapsedSec: number
  cpuPercent: number
  rssBytes: number
  reason: 'unmanaged' | 'detached'
}

export interface SessionMonitor {
  name: string
  account: string
  tool: 'claude' | 'agy' | 'unknown'
  cwd: string
  pid: number
  status: 'listening' | 'online' | 'limited'
  health: SessionHealthState
  model: string | null
  limited: boolean
  usedAt: number
  lastActivityAt: number
  idleMs: number
  rssBytes: number
  cpuPercent: number
  children: ChildProcessInfo[]
  backgroundTasks: BackgroundTaskInfo[]
  subagents: SubagentSnapshot[]
  activeSubagents: number
  windowSubagents: number
  totalSubagents: number
  tokens: TokenTotals
  windowTokens: TokenTotals
  hourlyUsd: number
  burnSharePercent: number
  contextTokens: number
  contextLimit: number | null
  contextPercent: number | null
  cacheHitPercent: number | null
  pendingMessages: number
  overdueAsks: number
  partialTranscript: boolean
  sparkline: number[]
  flags: string[]
}

export interface QuotaAccountSnapshot {
  account: string
  tool: 'claude' | 'agy'
  groups: UsageGroup[] | null
  updatedAt: number | null
  loading: boolean
}

export interface MonitorAlert {
  level: 'warn' | 'critical'
  code: string
  subject: string
  message: string
}

export interface MonitorSnapshot {
  window: TimeWindow
  generatedAt: number
  host: HostHealth
  sessions: SessionMonitor[]
  orphans: OrphanProcess[]
  quota: QuotaAccountSnapshot[]
  quotaEnabled: boolean
  alerts: MonitorAlert[]
  totalHourlyUsd: number
  totalWindowTokens: number
  activeSessions: number
  activeSubagents: number
  totalWindowSubagents: number
  totalBackgroundTasks: number
  globalSparkline: number[]
}
