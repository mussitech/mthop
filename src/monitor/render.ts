import { oneLine } from '../text.ts'
import type {
  FilterMode,
  MonitorSnapshot,
  OrphanProcess,
  QuotaAccountSnapshot,
  SessionMonitor,
  SortKey,
} from './types.ts'

const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
const ANSI_SEQ = `${ESC}(?:\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|\\[[0-?]*[ -/]*[@-~])`
const ANSI_PATTERN = new RegExp(ANSI_SEQ, 'g')
const ANSI_HEAD_PATTERN = new RegExp(`^${ANSI_SEQ}`)
const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const FG_GOLD = '\x1b[38;2;229;181;103m'
const FG_BORDER = '\x1b[38;2;63;63;70m'
const FG_MUTED = '\x1b[38;2;113;113;122m'
const FG_TEXT = '\x1b[38;2;228;228;231m'
const FG_GREEN = '\x1b[38;2;74;222;128m'
const FG_CYAN = '\x1b[38;2;56;189;248m'
const FG_AMBER = '\x1b[38;2;251;191;36m'
const FG_RED = '\x1b[38;2;248;113;113m'
const BG_SELECT = '\x1b[48;2;39;39;42m'

const SPARK_CHARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']
const GIB = 1024 ** 3
const MIB = 1024 ** 2

export type DashboardRow =
  { kind: 'session'; session: SessionMonitor } | { kind: 'orphan'; orphan: OrphanProcess }

export interface KillPrompt {
  label: string
  pid: number
  kind: 'session' | 'orphan'
}

export interface DashboardState {
  sort: SortKey
  filter: FilterMode
  selectedIndex: number
  scrollOffset: number
  expanded: boolean
  killPrompt: KillPrompt | null
  statusMessage: string | null
  insideSession: boolean
}

export interface RenderViewport {
  width: number
  height: number
  color: boolean
}

export interface RenderOnceOptions {
  width?: number
  height?: number
  color?: boolean
  sort?: SortKey
  filter?: FilterMode
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

export function visibleWidth(text: string): number {
  const plain = stripAnsi(text)
  let width = 0
  let i = 0
  while (i < plain.length) {
    const cp = plain.codePointAt(i)
    if (cp === undefined) break
    i += cp > 0xffff ? 2 : 1
    width += 1
  }
  return width
}

function paint(text: string, codes: string, color: boolean): string {
  if (!color || !codes) return text
  return `${codes}${text}${RESET}`
}

function clipPlain(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= maxWidth) return text
  if (maxWidth === 1) return '…'
  return `${chars.slice(0, maxWidth - 1).join('')}…`
}

function clipVisible(text: string, maxWidth: number, color: boolean): string {
  if (maxWidth <= 0) return ''
  if (visibleWidth(text) <= maxWidth) return text
  const target = maxWidth === 1 ? 0 : maxWidth - 1
  let out = ''
  let count = 0
  let i = 0
  while (i < text.length && count < target) {
    if (text[i] === ESC) {
      const match = ANSI_HEAD_PATTERN.exec(text.slice(i))
      if (match) {
        out += match[0]
        i += match[0].length
        continue
      }
    }
    const cp = text.codePointAt(i)
    if (cp === undefined) break
    const ch = String.fromCodePoint(cp)
    out += ch
    i += ch.length
    count += 1
  }
  out += '…'
  if (color && text.includes(`${ESC}[`)) out += RESET
  return out
}

function padRightVisible(text: string, width: number, color: boolean): string {
  const clipped = clipVisible(text, width, color)
  const pad = Math.max(0, width - visibleWidth(clipped))
  return clipped + ' '.repeat(pad)
}

function padLeftPlain(text: string, width: number): string {
  const clipped = clipPlain(text, width)
  return ' '.repeat(Math.max(0, width - Array.from(clipped).length)) + clipped
}

function padRightPlain(text: string, width: number): string {
  const clipped = clipPlain(text, width)
  return clipped + ' '.repeat(Math.max(0, width - Array.from(clipped).length))
}

function topBorder(width: number, color: boolean): string {
  return paint(`╭${'─'.repeat(Math.max(0, width - 2))}╮`, FG_BORDER, color)
}

function midBorder(width: number, color: boolean): string {
  return paint(`├${'─'.repeat(Math.max(0, width - 2))}┤`, FG_BORDER, color)
}

function bottomBorder(width: number, color: boolean): string {
  return paint(`╰${'─'.repeat(Math.max(0, width - 2))}╯`, FG_BORDER, color)
}

function boxLine(content: string, width: number, color: boolean, selected = false): string {
  const inner = Math.max(0, width - 4)
  const clipped = clipVisible(content, inner, color)
  const pad = ' '.repeat(Math.max(0, inner - visibleWidth(clipped)))
  const left = paint('│', FG_BORDER, color)
  const right = paint('│', FG_BORDER, color)
  if (selected && color) {
    // Re-apply selection background across padded row while keeping foreground codes readable.
    const body = `${BG_SELECT} ${clipped.replaceAll(RESET, `${RESET}${BG_SELECT}`)}${pad} ${RESET}`
    return `${left}${body}${right}`
  }
  return `${left} ${clipped}${pad} ${right}`
}

function formatBytes(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GB`
  if (bytes >= MIB) return `${Math.round(bytes / MIB)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

function formatBytesCompact(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)}G`
  if (bytes >= MIB) return `${Math.round(bytes / MIB)}M`
  return `${Math.round(bytes / 1024)}K`
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${Math.round(count / 1_000)}k`
  return String(count)
}

function formatUsd(usd: number): string {
  if (usd >= 100) return `$${usd.toFixed(0)}`
  return `$${usd.toFixed(2)}`
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const min = Math.floor(totalSec / 60)
  if (min < 60) return `${min}m`
  const hrs = Math.floor(min / 60)
  if (hrs < 24) return `${hrs}h${String(min % 60).padStart(2, '0')}m`
  const days = Math.floor(hrs / 24)
  return `${days}d${hrs % 24}h`
}

function formatIdle(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.floor(ms / 1000))}s`
  const min = Math.floor(ms / 60_000)
  if (min < 60) return `${min}m`
  const hrs = Math.floor(min / 60)
  if (hrs < 24) return `${hrs}h`
  return `${Math.floor(hrs / 24)}d`
}

function formatSparkline(values: number[], color: boolean): string {
  const max = Math.max(...values, 0)
  if (max <= 0) return paint(SPARK_CHARS[0]?.repeat(values.length) ?? '', FG_MUTED, color)
  const chars = values.map((v) => {
    const idx = Math.min(SPARK_CHARS.length - 1, Math.max(0, Math.round((v / max) * 7)))
    return SPARK_CHARS[idx] ?? '▁'
  })
  return paint(chars.join(''), FG_GOLD, color)
}

function makeBar(fraction: number, width: number, fillColor: string, color: boolean): string {
  const clamped = Math.max(0, Math.min(1, fraction))
  const exact = clamped * width
  const full = Math.floor(exact)
  const half = exact - full >= 0.4 && full < width ? 1 : 0
  const empty = Math.max(0, width - full - half)
  const filledStr = '━'.repeat(full) + (half ? '╸' : '')
  const emptyStr = '─'.repeat(empty)
  return paint(filledStr, fillColor, color) + paint(emptyStr, FG_BORDER, color)
}

function thresholdColor(pct: number): string {
  if (pct >= 90) return FG_RED
  if (pct >= 75) return FG_AMBER
  return FG_GREEN
}

function quotaColor(pctLeft: number): string {
  if (pctLeft <= 15) return FG_RED
  if (pctLeft <= 35) return FG_AMBER
  return FG_GREEN
}

function shortAccount(account: string): string {
  const safe = oneLine(account)
  if (safe === 'claude') return 'cld'
  if (safe.startsWith('claude-')) return safe.slice(7, 13)
  return safe.slice(0, 6)
}

function statusBadge(
  health: SessionMonitor['health'],
  color: boolean,
): { text: string; fg: string } {
  switch (health) {
    case 'working':
      return { text: paint('●', FG_GREEN, color), fg: FG_GREEN }
    case 'listening':
      return { text: paint('○', FG_CYAN, color), fg: FG_CYAN }
    case 'limited':
      return { text: paint('!', FG_AMBER, color), fg: FG_AMBER }
    case 'zombie':
      return { text: paint('▲', FG_RED, color), fg: FG_RED }
    case 'idle':
      return { text: paint('·', FG_MUTED, color), fg: FG_MUTED }
  }
}

function hostBadge(
  level: MonitorSnapshot['host']['level'],
  reasons: string[],
  color: boolean,
): string {
  const detail = reasons.length > 0 ? ` (${reasons.join(' · ')})` : ''
  switch (level) {
    case 'ok':
      return paint('● OK', FG_GREEN, color)
    case 'degraded':
      return paint(`▲ DEGRADED${detail}`, FG_AMBER, color)
    case 'critical':
      return paint(`✕ CRITICAL${detail}`, FG_RED, color)
  }
}

export function sortedAndFilteredRows(
  snapshot: MonitorSnapshot,
  sort: SortKey,
  filter: FilterMode,
): DashboardRow[] {
  const sessions = snapshot.sessions.filter((s) => {
    if (filter === 'active') return s.health === 'working' || s.activeSubagents > 0
    if (filter === 'alerts') return s.flags.length > 0
    return true
  })

  sessions.sort((a, b) => {
    switch (sort) {
      case 'burn':
        return b.hourlyUsd - a.hourlyUsd || b.rssBytes - a.rssBytes || a.name.localeCompare(b.name)
      case 'context':
        return (b.contextPercent ?? -1) - (a.contextPercent ?? -1) || a.name.localeCompare(b.name)
      case 'idle':
        return b.idleMs - a.idleMs || a.name.localeCompare(b.name)
      case 'ram':
        return b.rssBytes - a.rssBytes || a.name.localeCompare(b.name)
      case 'name':
        return a.name.localeCompare(b.name)
    }
  })

  const rows: DashboardRow[] = sessions.map((session) => ({ kind: 'session', session }))
  if (filter !== 'active') {
    for (const orphan of snapshot.orphans) {
      if (filter === 'alerts' && orphan.reason !== 'detached') continue
      rows.push({ kind: 'orphan', orphan })
    }
  }
  return rows
}

function renderQuotaLines(
  quota: QuotaAccountSnapshot[],
  quotaEnabled: boolean,
  innerWidth: number,
  color: boolean,
): string[] {
  if (!quotaEnabled || quota.length === 0) return []
  const lines: string[] = []
  const barLen = innerWidth >= 110 ? 8 : 6
  const parts: string[] = []

  for (const item of quota) {
    const label = paint(shortAccount(item.account), FG_GOLD, color)
    if (!item.groups || item.groups.length === 0) {
      parts.push(`${label} ${paint(item.loading ? 'loading…' : 'n/a', FG_MUTED, color)}`)
      continue
    }
    const group = item.groups[0]
    if (!group) continue
    const fiveH = group.limits.find((l) => l.window === '5h')
    const week = group.limits.find((l) => l.window === 'week')
    const segs: string[] = [label]
    if (fiveH) {
      segs.push(
        `${paint('5h', FG_MUTED, color)} ${makeBar(fiveH.percentLeft / 100, barLen, quotaColor(fiveH.percentLeft), color)} ${paint(`${fiveH.percentLeft}%`, quotaColor(fiveH.percentLeft), color)}`,
      )
    }
    if (week) {
      segs.push(
        `${paint('wk', FG_MUTED, color)} ${makeBar(week.percentLeft / 100, barLen, quotaColor(week.percentLeft), color)} ${paint(`${week.percentLeft}%`, quotaColor(week.percentLeft), color)}`,
      )
    }
    parts.push(segs.join(' '))
  }

  let current = `${paint('Quota', FG_MUTED, color)}  `
  const prefix = current
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? ''
    const sep = current === prefix ? '' : paint('  ·  ', FG_BORDER, color)
    if (
      current !== prefix &&
      visibleWidth(current) + visibleWidth(sep) + visibleWidth(part) > innerWidth
    ) {
      lines.push(current)
      current = `       ${part}`
    } else {
      current += sep + part
    }
  }
  if (current !== prefix) lines.push(current)
  return lines
}

interface ColumnLayout {
  showAcc: boolean
  showSubs: boolean
  showBg: boolean
  showShare: boolean
  showCtx: boolean
  showCache: boolean
  showIdle: boolean
  nameWidth: number
  shareBarWidth: number
}

function computeColumns(innerWidth: number): ColumnLayout {
  // Base columns always shown: pointer(2) + ST(2) + NAME + EST $/H(7) + RAM(6)
  const showAcc = innerWidth >= 66
  const showSubs = innerWidth >= 60
  const showBg = innerWidth >= 96
  const showIdle = innerWidth >= 56
  const showCtx = innerWidth >= 76
  const showCache = innerWidth >= 88
  const showShare = innerWidth >= 100
  const shareBarWidth = innerWidth >= 118 ? 6 : 4

  let fixed = 2 + 2 + 1 + 1 + 7 + 1 + 6 // pointer(2), ST, name gap, EST $/H, RAM
  if (showAcc) fixed += 7 // 6 + gap
  if (showSubs) fixed += 6 // 5 + gap
  if (showBg) fixed += 3 // 2 + gap
  if (showShare) fixed += shareBarWidth + 5 + 1 // bar + space + 100% + gap
  if (showCtx) fixed += 5 // 4 + gap
  if (showCache) fixed += 6 // 5 + gap
  if (showIdle) fixed += 5 // 4 + gap

  const nameWidth = Math.max(12, Math.min(34, innerWidth - fixed))
  return {
    showAcc,
    showSubs,
    showBg,
    showShare,
    showCtx,
    showCache,
    showIdle,
    nameWidth,
    shareBarWidth,
  }
}

function renderTableHeader(cols: ColumnLayout, color: boolean): string {
  const parts = [' ', padRightPlain('ST', 2), padRightPlain('SESSION', cols.nameWidth)]
  if (cols.showAcc) parts.push(padRightPlain('ACC', 6))
  if (cols.showSubs) parts.push(padLeftPlain('SUBS', 5))
  if (cols.showBg) parts.push(padLeftPlain('BG', 2))
  parts.push(padLeftPlain('EST $/H', 7))
  if (cols.showShare) parts.push(padLeftPlain('SHARE', cols.shareBarWidth + 5))
  if (cols.showCtx) parts.push(padLeftPlain('CTX', 4))
  if (cols.showCache) parts.push(padLeftPlain('CACHE', 5))
  if (cols.showIdle) parts.push(padLeftPlain('IDLE', 4))
  parts.push(padLeftPlain('RAM', 6))
  return paint(parts.join(' '), FG_MUTED, color)
}

function renderSessionRow(
  s: SessionMonitor,
  cols: ColumnLayout,
  color: boolean,
  selected: boolean,
): string {
  const pointer = selected ? paint('▸', FG_GOLD, color) : ' '
  const badge = statusBadge(s.health, color)
  const flagMark = s.flags.length > 0 ? paint('!', FG_AMBER, color) : ' '
  const st = `${badge.text}${flagMark}`
  const name = paint(padRightPlain(oneLine(s.name), cols.nameWidth), FG_TEXT, color)

  const parts = [pointer, st, name]
  if (cols.showAcc) parts.push(paint(padRightPlain(shortAccount(s.account), 6), FG_MUTED, color))
  if (cols.showSubs) {
    const winCount = Math.max(s.activeSubagents, s.windowSubagents)
    if (s.activeSubagents > 0) {
      parts.push(paint(padLeftPlain(`${s.activeSubagents}/${winCount}`, 5), FG_CYAN, color))
    } else if (winCount > 0) {
      parts.push(paint(padLeftPlain(`0/${winCount}`, 5), FG_MUTED, color))
    } else {
      parts.push(paint(padLeftPlain('-', 5), FG_MUTED, color))
    }
  }
  if (cols.showBg) {
    const count = s.backgroundTasks.length
    if (count > 0) {
      const hasLong = s.backgroundTasks.some((task) => task.elapsedSec >= 3600)
      parts.push(paint(padLeftPlain(String(count), 2), hasLong ? FG_AMBER : FG_CYAN, color))
    } else {
      parts.push(paint(padLeftPlain('-', 2), FG_MUTED, color))
    }
  }
  const burnStr = s.hourlyUsd > 0 ? formatUsd(s.hourlyUsd) : '-'
  parts.push(paint(padLeftPlain(burnStr, 7), s.hourlyUsd >= 5 ? FG_GOLD : FG_TEXT, color))

  if (cols.showShare) {
    const bar = makeBar(s.burnSharePercent / 100, cols.shareBarWidth, FG_GOLD, color)
    const pct = padLeftPlain(`${Math.round(s.burnSharePercent)}%`, 4)
    parts.push(`${bar} ${paint(pct, s.burnSharePercent >= 45 ? FG_AMBER : FG_MUTED, color)}`)
  }
  if (cols.showCtx) {
    const ctxText = s.contextPercent !== null ? `${Math.round(s.contextPercent)}%` : '-'
    const ctxFg =
      s.contextPercent === null
        ? FG_MUTED
        : s.contextPercent >= 90
          ? FG_RED
          : s.contextPercent >= 80
            ? FG_AMBER
            : FG_TEXT
    parts.push(paint(padLeftPlain(ctxText, 4), ctxFg, color))
  }
  if (cols.showCache) {
    const cacheText = s.cacheHitPercent !== null ? `${Math.round(s.cacheHitPercent)}%` : '-'
    const cacheFg =
      s.cacheHitPercent === null ? FG_MUTED : s.cacheHitPercent < 50 ? FG_AMBER : FG_GREEN
    parts.push(paint(padLeftPlain(cacheText, 5), cacheFg, color))
  }
  if (cols.showIdle) {
    const idleFg = s.idleMs >= 45 * 60_000 ? FG_AMBER : FG_MUTED
    parts.push(paint(padLeftPlain(formatIdle(s.idleMs), 4), idleFg, color))
  }
  const ramFg = s.rssBytes >= 1024 * MIB ? FG_AMBER : FG_TEXT
  parts.push(paint(padLeftPlain(formatBytesCompact(s.rssBytes), 6), ramFg, color))
  return parts.join(' ')
}

export function orphanLabel(o: OrphanProcess): string {
  const name = `${o.tool}#${o.pid}`
  return o.reason === 'detached' ? `orphan:${name}` : name
}

function renderOrphanRow(
  o: OrphanProcess,
  cols: ColumnLayout,
  color: boolean,
  selected: boolean,
): string {
  const pointer = selected ? paint('▸', FG_GOLD, color) : ' '
  const detached = o.reason === 'detached'
  const badge = detached ? paint('✕', FG_RED, color) : paint('○', FG_MUTED, color)
  const st = `${badge} `
  const name = paint(
    padRightPlain(orphanLabel(o), cols.nameWidth),
    detached ? FG_RED : FG_TEXT,
    color,
  )

  const parts = [pointer, st, name]
  if (cols.showAcc) parts.push(paint(padRightPlain(o.reason.slice(0, 6), 6), FG_MUTED, color))
  if (cols.showSubs) parts.push(padLeftPlain('-', 5))
  if (cols.showBg) parts.push(padLeftPlain('-', 2))
  parts.push(padLeftPlain('-', 7))
  if (cols.showShare) parts.push(padLeftPlain(oneLine(o.tty), cols.shareBarWidth + 5))
  if (cols.showCtx) parts.push(padLeftPlain('-', 4))
  if (cols.showCache) parts.push(padLeftPlain('-', 5))
  if (cols.showIdle)
    parts.push(paint(padLeftPlain(formatIdle(o.elapsedSec * 1000), 4), FG_MUTED, color))
  parts.push(paint(padLeftPlain(formatBytesCompact(o.rssBytes), 6), FG_TEXT, color))
  return parts.join(' ')
}

function renderCompactInspector(
  row: DashboardRow | undefined,
  window: MonitorSnapshot['window'],
  color: boolean,
): string[] {
  if (!row) {
    return [paint('No item selected.', FG_MUTED, color), paint(' ', FG_MUTED, color)]
  }
  if (row.kind === 'orphan') {
    const o = row.orphan
    return [
      `${o.reason === 'detached' ? paint('Orphan', FG_AMBER, color) : paint('Unmanaged', FG_MUTED, color)} ${o.tool} PID ${o.pid} · ${o.reason} · tty ${oneLine(o.tty)} · up ${formatDuration(o.elapsedSec * 1000)}`,
      `${paint('Usage', FG_MUTED, color)}  CPU ${o.cpuPercent.toFixed(1)}% · RAM ${formatBytes(o.rssBytes)} · press k to send SIGTERM`,
    ]
  }
  const s = row.session
  const model = oneLine(s.model ?? 'unknown')
  const cwd = oneLine(s.cwd)
  const partialTag = s.partialTranscript ? paint(' (tail)', FG_MUTED, color) : ''
  const ctxInfo =
    s.contextLimit !== null
      ? `  ${paint('·', FG_BORDER, color)}  ${paint('Ctx', FG_MUTED, color)} ${formatTokens(s.contextTokens)}/${formatTokens(s.contextLimit)} (${Math.round(s.contextPercent ?? 0)}%)`
      : s.contextTokens > 0
        ? `  ${paint('·', FG_BORDER, color)}  ${paint('Ctx', FG_MUTED, color)} ${formatTokens(s.contextTokens)}`
        : ''
  const line1 = `${paint('Model', FG_MUTED, color)} ${paint(model, FG_GOLD, color)}${partialTag}${ctxInfo}  ${paint('·', FG_BORDER, color)}  ${paint('cwd', FG_MUTED, color)} ${cwd}`
  const bgPart =
    s.backgroundTasks.length > 0
      ? `${paint('BG', FG_MUTED, color)} ${s.backgroundTasks.length}: ${s.backgroundTasks
          .slice(0, 2)
          .map((t) => `${oneLine(t.label)} (${formatDuration(t.elapsedSec * 1000)})`)
          .join(', ')}${s.backgroundTasks.length > 2 ? ` +${s.backgroundTasks.length - 2}` : ''}`
      : `${paint('Children', FG_MUTED, color)} ${
          s.children.length > 0
            ? s.children
                .slice(0, 3)
                .map((c) => `${oneLine(c.name)}(${formatBytes(c.rssBytes)})`)
                .join(', ')
            : 'none'
        }`
  const busParts = [`${s.pendingMessages} pending`]
  if (s.overdueAsks > 0) busParts.push(paint(`${s.overdueAsks} overdue`, FG_RED, color))
  const winCount = Math.max(s.activeSubagents, s.windowSubagents)
  const line2 = `${paint('Subs', FG_MUTED, color)} ${s.activeSubagents} active · ${winCount} in ${window} · ${s.totalSubagents} total  ${paint('·', FG_BORDER, color)}  ${bgPart}  ${paint('·', FG_BORDER, color)}  ${paint('Bus', FG_MUTED, color)} ${busParts.join(', ')}`
  return [line1, line2]
}

function renderExpandedInspector(
  row: DashboardRow | undefined,
  maxLines: number,
  color: boolean,
): string[] {
  if (!row) return [paint('No item selected.', FG_MUTED, color)]
  if (row.kind === 'orphan') {
    const o = row.orphan
    return [
      paint(
        `${o.reason === 'detached' ? 'ORPHAN' : 'UNMANAGED'} PROCESS · ${o.tool} (PID ${o.pid})`,
        BOLD + FG_GOLD,
        color,
      ),
      `${paint('Reason', FG_MUTED, color)}  ${o.reason}   ${paint('TTY', FG_MUTED, color)} ${oneLine(o.tty)}   ${paint('Elapsed', FG_MUTED, color)} ${formatDuration(o.elapsedSec * 1000)}`,
      `${paint('CPU', FG_MUTED, color)}     ${o.cpuPercent.toFixed(1)}%   ${paint('RAM', FG_MUTED, color)} ${formatBytes(o.rssBytes)}`,
      paint('Press k to terminate with SIGTERM, or Esc to return.', FG_MUTED, color),
    ]
  }

  const s = row.session
  const lines: string[] = []
  const badge = statusBadge(s.health, color)
  const partialTag = s.partialTranscript ? ' · tail-sampled' : ''
  lines.push(
    `${badge.text} ${paint(oneLine(s.name), BOLD + FG_GOLD, color)}  ${paint(`${oneLine(s.account)} · pid ${s.pid} · ${oneLine(s.model ?? 'unknown')}${partialTag}`, FG_MUTED, color)}`,
  )
  lines.push(`${paint('cwd', FG_MUTED, color)}     ${oneLine(s.cwd)}`)
  const ctxStr =
    s.contextLimit !== null
      ? `${formatTokens(s.contextTokens)}/${formatTokens(s.contextLimit)} (${Math.round(s.contextPercent ?? 0)}%)`
      : formatTokens(s.contextTokens)
  lines.push(
    `${paint('Est.', FG_MUTED, color)}    ${paint(`${formatUsd(s.hourlyUsd)}/h`, FG_GOLD, color)} ${paint('API-eq', FG_MUTED, color)} (${Math.round(s.burnSharePercent)}%)  ${formatSparkline(s.sparkline, color)}  ${paint('Ctx', FG_MUTED, color)} ${ctxStr}  ${paint('Cache', FG_MUTED, color)} ${s.cacheHitPercent !== null ? `${Math.round(s.cacheHitPercent)}%` : '-'}`,
  )
  lines.push(
    `${paint('Tokens', FG_MUTED, color)}  in ${formatTokens(s.tokens.input)} · out ${formatTokens(s.tokens.output)} · cacheR ${formatTokens(s.tokens.cacheRead)} · cacheW ${formatTokens(s.tokens.cacheWrite)} · think ${formatTokens(s.tokens.thinking)} · ${s.tokens.turns} turns · ${formatUsd(s.tokens.costUsd)}`,
  )
  lines.push(
    `${paint('Bus', FG_MUTED, color)}     ${s.pendingMessages} pending · ${s.overdueAsks} overdue asks · idle ${formatIdle(s.idleMs)} · CPU ${s.cpuPercent.toFixed(1)}% · RAM ${formatBytes(s.rssBytes)}`,
  )
  if (s.limited) {
    lines.push(`${paint('Limit', FG_RED, color)}   stopped at a usage or rate limit`)
  }
  lines.push('')
  lines.push(
    paint(
      `SUBAGENTS (${s.activeSubagents} active / ${s.totalSubagents} total)`,
      BOLD + FG_MUTED,
      color,
    ),
  )
  const subBudget = Math.max(1, maxLines - lines.length - 4)
  if (s.subagents.length === 0) {
    lines.push(paint('  none read', FG_MUTED, color))
  } else {
    const sortedSubs = [...s.subagents].sort((a, b) => {
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1
      return b.lastActivityAt - a.lastActivityAt
    })
    for (const sub of sortedSubs.slice(0, subBudget)) {
      const dot =
        sub.status === 'active' ? paint('●', FG_GREEN, color) : paint('·', FG_MUTED, color)
      const role = padRightPlain(oneLine(sub.role), 24)
      const model = padRightPlain(oneLine(sub.model ?? '-'), 18)
      const tok = padLeftPlain(formatTokens(sub.tokens.total), 6)
      const cost = padLeftPlain(formatUsd(sub.tokens.costUsd), 6)
      const dur = padLeftPlain(formatDuration(sub.durationMs), 6)
      lines.push(
        `  ${dot} ${role} ${paint(model, FG_MUTED, color)} ${tok} ${cost} ${paint(dur, FG_MUTED, color)}`,
      )
    }
    if (s.subagents.length > subBudget) {
      lines.push(paint(`  … +${s.subagents.length - subBudget} more`, FG_MUTED, color))
    }
  }
  lines.push('')
  lines.push(paint(`BACKGROUND TASKS (${s.backgroundTasks.length})`, BOLD + FG_MUTED, color))
  if (s.backgroundTasks.length === 0) {
    lines.push(paint('  none', FG_MUTED, color))
  } else {
    for (const task of s.backgroundTasks.slice(0, 6)) {
      const dur = formatDuration(task.elapsedSec * 1000)
      const durColor = task.elapsedSec >= 3600 ? FG_AMBER : FG_MUTED
      lines.push(
        `  ${paint('●', task.elapsedSec >= 3600 ? FG_AMBER : FG_CYAN, color)} ${padRightPlain(oneLine(task.label), 24)} pid ${padLeftPlain(String(task.pid), 6)}  ${paint(padLeftPlain(dur, 7), durColor, color)}  ${task.cpuPercent.toFixed(1)}% CPU  ${formatBytes(task.rssBytes)}`,
      )
    }
  }
  lines.push('')
  lines.push(paint(`NOTABLE CHILDREN (${s.children.length})`, BOLD + FG_MUTED, color))
  if (s.children.length === 0) {
    lines.push(paint('  none', FG_MUTED, color))
  } else {
    for (const child of s.children.slice(0, 4)) {
      lines.push(
        `  pid ${padLeftPlain(String(child.pid), 6)}  ${padRightPlain(oneLine(child.name), 20)}  ${formatBytes(child.rssBytes)}  ${child.cpuPercent.toFixed(1)}% CPU`,
      )
    }
  }
  return lines.slice(0, Math.max(1, maxLines))
}

export function renderDashboard(
  snapshot: MonitorSnapshot,
  state: DashboardState,
  viewport: RenderViewport,
): string[] {
  const width = Math.max(60, viewport.width)
  const height = Math.max(16, viewport.height)
  const inner = width - 4
  const color = viewport.color
  const orphanCount = snapshot.orphans.filter((o) => o.reason === 'detached').length
  const unmanagedCount = snapshot.orphans.length - orphanCount
  const rows = sortedAndFilteredRows(snapshot, state.sort, state.filter)
  const selectedIndex =
    rows.length === 0 ? 0 : Math.max(0, Math.min(rows.length - 1, state.selectedIndex))
  const selectedRow = rows[selectedIndex]

  const lines: string[] = []
  lines.push(topBorder(width, color))

  // 1. Header bar
  const title = paint('◆ mthop monitor', BOLD + FG_GOLD, color)
  const badgeFull = hostBadge(snapshot.host.level, snapshot.host.reasons, color)
  const badgeShort = hostBadge(snapshot.host.level, [], color)
  const bgSummary =
    snapshot.totalBackgroundTasks > 0 ? ` · ${snapshot.totalBackgroundTasks} bg` : ''
  const counts = paint(
    `${snapshot.activeSessions} active · ${snapshot.activeSubagents} subs${bgSummary} · ${orphanCount} orphans`,
    FG_MUTED,
    color,
  )
  const burnRight = `${paint(`${formatUsd(snapshot.totalHourlyUsd)}/h`, BOLD + FG_GOLD, color)} ${paint(`API-eq [${snapshot.window}]`, FG_MUTED, color)} ${formatSparkline(snapshot.globalSparkline, color)}`
  const fullLeft = `${title}  ${badgeFull}  ${counts}`
  const compactLeft = `${title}  ${badgeShort}  ${counts}`
  let headerLine: string
  if (visibleWidth(fullLeft) + visibleWidth(burnRight) + 1 <= inner) {
    headerLine = `${fullLeft}${' '.repeat(inner - visibleWidth(fullLeft) - visibleWidth(burnRight))}${burnRight}`
  } else if (visibleWidth(compactLeft) + visibleWidth(burnRight) + 1 <= inner) {
    headerLine = `${compactLeft}${' '.repeat(inner - visibleWidth(compactLeft) - visibleWidth(burnRight))}${burnRight}`
  } else {
    const minLeft = `${title}  ${badgeShort}`
    const minGap = Math.max(1, inner - visibleWidth(minLeft) - visibleWidth(burnRight))
    headerLine = `${minLeft}${' '.repeat(minGap)}${burnRight}`
  }
  lines.push(boxLine(headerLine, width, color))

  // 2. System & Quota panel
  lines.push(midBorder(width, color))
  const h = snapshot.host
  const compactHost = inner < 96
  const barLen = compactHost ? 5 : 10
  const cpuBar = makeBar(h.cpuPercent / 100, barLen, thresholdColor(h.cpuPercent), color)
  const ramBar = makeBar(h.memPercent / 100, barLen, thresholdColor(h.memPercent), color)
  let hostLine: string
  if (compactHost) {
    const swapPart =
      h.swapUsedBytes > 0
        ? `  ${paint('SWP', FG_MUTED, color)} ${(h.swapUsedBytes / GIB).toFixed(1)}/${(h.swapTotalBytes / GIB).toFixed(1)}G`
        : ''
    const loadPart = `  ${paint('LD', FG_MUTED, color)} ${h.load1m.toFixed(1)}/${h.load5m.toFixed(1)}`
    hostLine = `${paint('CPU', FG_MUTED, color)} ${cpuBar} ${padLeftPlain(`${Math.round(h.cpuPercent)}%`, 4)}  ${paint('RAM', FG_MUTED, color)} ${ramBar} ${formatBytesCompact(h.memUsedBytes)}/${formatBytesCompact(h.memTotalBytes)} ${Math.round(h.memPercent)}%${swapPart}${loadPart}`
  } else {
    const swapPart =
      h.swapUsedBytes > 0
        ? `  ${paint('SWAP', FG_MUTED, color)} ${formatBytes(h.swapUsedBytes)}/${formatBytes(h.swapTotalBytes)}`
        : ''
    const loadPart = `  ${paint('LOAD', FG_MUTED, color)} ${h.load1m.toFixed(1)}/${h.load5m.toFixed(1)}`
    hostLine = `${paint('CPU', FG_MUTED, color)} ${cpuBar} ${padLeftPlain(`${Math.round(h.cpuPercent)}%`, 4)}  ${paint('RAM', FG_MUTED, color)} ${ramBar} ${formatBytes(h.memUsedBytes)}/${formatBytes(h.memTotalBytes)} (${Math.round(h.memPercent)}%)${swapPart}${loadPart}`
  }
  lines.push(boxLine(hostLine, width, color))

  for (const qLine of renderQuotaLines(snapshot.quota, snapshot.quotaEnabled, inner, color)) {
    lines.push(boxLine(qLine, width, color))
  }

  if (snapshot.alerts.length > 0) {
    const alertTokens = snapshot.alerts.slice(0, 3).map((a) => {
      const icon = a.level === 'critical' ? paint('✕', FG_RED, color) : paint('▲', FG_AMBER, color)
      const txt = paint(oneLine(a.message), a.level === 'critical' ? FG_RED : FG_AMBER, color)
      return `${icon} ${txt}`
    })
    const more =
      snapshot.alerts.length > 3 ? paint(` (+${snapshot.alerts.length - 3})`, FG_MUTED, color) : ''
    lines.push(
      boxLine(`${paint('Alerts', FG_MUTED, color)} ${alertTokens.join('  ')}${more}`, width, color),
    )
  }

  // Reserve space for footer + inspector + borders
  lines.push(midBorder(width, color))

  if (state.expanded) {
    // 4b. Expanded View replaces the table area
    const bodyHeight = Math.max(6, height - lines.length - 3)
    const expLines = renderExpandedInspector(selectedRow, bodyHeight, color)
    for (const expLine of expLines) {
      lines.push(boxLine(expLine, width, color))
    }
  } else {
    // 3. Main table
    const cols = computeColumns(inner)
    const filterInfo = paint(`sort:${state.sort}  filter:${state.filter}`, FG_MUTED, color)
    const unmanagedTitle = unmanagedCount > 0 ? `  UNMANAGED (${unmanagedCount})` : ''
    const secTitle = paint(
      `SESSIONS (${snapshot.sessions.length})${unmanagedTitle}  ORPHANS (${orphanCount})`,
      BOLD + FG_GOLD,
      color,
    )
    const secGap = Math.max(1, inner - visibleWidth(secTitle) - visibleWidth(filterInfo))
    lines.push(boxLine(`${secTitle}${' '.repeat(secGap)}${filterInfo}`, width, color))
    lines.push(boxLine(renderTableHeader(cols, color), width, color))

    // Fixed remaining lines after table: midBorder(1) + inspector(2) + midBorder(1) + footer(1) + bottomBorder(1) = 6
    const availableForTable = Math.max(1, height - lines.length - 6)
    const needsPager = rows.length > availableForTable
    const maxTableRows = needsPager ? Math.max(1, availableForTable - 1) : availableForTable
    let scroll = state.scrollOffset
    if (selectedIndex < scroll) scroll = selectedIndex
    if (selectedIndex >= scroll + maxTableRows) scroll = selectedIndex - maxTableRows + 1
    scroll = Math.max(0, Math.min(Math.max(0, rows.length - maxTableRows), scroll))
    state.scrollOffset = scroll

    const visibleRows = rows.slice(scroll, scroll + maxTableRows)
    if (visibleRows.length === 0) {
      lines.push(
        boxLine(
          paint('No running sessions or orphans match this filter.', FG_MUTED, color),
          width,
          color,
        ),
      )
    } else {
      visibleRows.forEach((row, idx) => {
        const absoluteIdx = scroll + idx
        const isSelected = absoluteIdx === selectedIndex
        const content =
          row.kind === 'session'
            ? renderSessionRow(row.session, cols, color, isSelected)
            : renderOrphanRow(row.orphan, cols, color, isSelected)
        lines.push(boxLine(padRightVisible(content, inner, color), width, color, isSelected))
      })
    }

    if (needsPager) {
      const end = Math.min(rows.length, scroll + maxTableRows)
      lines.push(
        boxLine(
          paint(`Showing ${scroll + 1}-${end} of ${rows.length} (↑/↓ to scroll)`, FG_MUTED, color),
          width,
          color,
        ),
      )
    }

    // 4a. Compact 2-line inspector drawer
    lines.push(midBorder(width, color))
    for (const inspLine of renderCompactInspector(selectedRow, snapshot.window, color)) {
      lines.push(boxLine(inspLine, width, color))
    }
  }

  // 5. Footer
  lines.push(midBorder(width, color))
  let footer: string
  const killHint = state.insideSession ? 'k locked' : 'k kill'
  if (state.killPrompt) {
    footer = paint(
      `Kill "${oneLine(state.killPrompt.label)}" (PID ${state.killPrompt.pid})? [y/N]`,
      BOLD + FG_RED,
      color,
    )
  } else if (state.statusMessage) {
    footer = paint(oneLine(state.statusMessage), FG_AMBER, color)
  } else if (state.expanded) {
    footer = paint(`Esc back · ${killHint} · w window · u quota · q quit`, FG_MUTED, color)
  } else {
    const hints =
      width < 95
        ? `↑↓ nav · ⏎ inspect · s sort · w win · f filter · u quota · ${killHint} · q quit`
        : `↑/↓ select · Enter inspect · s sort · w window · f filter · u quota · ${killHint} · q quit`
    footer = paint(hints, FG_MUTED, color)
  }
  lines.push(boxLine(footer, width, color))
  lines.push(bottomBorder(width, color))

  return lines
}

export function renderOnce(snapshot: MonitorSnapshot, options: RenderOnceOptions = {}): string {
  const width = options.width ?? (process.stdout.columns || 120)
  const color = options.color ?? (process.stdout.isTTY && !process.env['NO_COLOR'])
  const height =
    options.height ?? Math.max(24, 16 + snapshot.sessions.length + snapshot.orphans.length)

  const state: DashboardState = {
    sort: options.sort ?? 'burn',
    filter: options.filter ?? 'all',
    selectedIndex: 0,
    scrollOffset: 0,
    expanded: false,
    killPrompt: null,
    statusMessage: null,
    insideSession: false,
  }
  return `${renderDashboard(snapshot, state, { width, height, color }).join('\n')}\n`
}
