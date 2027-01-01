import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import type { BackgroundTaskInfo, ChildProcessInfo, OrphanProcess, ProcessEntry } from './types.ts'

const execFileAsync = promisify(execFile)
const PS_TIMEOUT_MS = 3000
const NOTABLE_RSS_BYTES = 50 * 1024 * 1024
const NOTABLE_CPU_PERCENT = 2
const KIB = 1024

const TRIVIAL_SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'login'])
const EXCLUDED_BASENAMES = new Set(['claude-mem', 'mthop', 'grep', 'ripgrep', 'rg', 'awk', 'sed'])

export function parseElapsedSeconds(etime: string): number {
  const trimmed = etime.trim()
  if (!trimmed) return 0
  let days = 0
  let clock = trimmed
  const dashIndex = trimmed.indexOf('-')
  if (dashIndex !== -1) {
    days = Number(trimmed.slice(0, dashIndex))
    if (!Number.isFinite(days) || days < 0) return 0
    clock = trimmed.slice(dashIndex + 1)
  }
  const parts = clock.split(':').map(Number)
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0
  let hours = 0
  let minutes = 0
  let seconds = 0
  if (parts.length === 3) {
    hours = parts[0] ?? 0
    minutes = parts[1] ?? 0
    seconds = parts[2] ?? 0
  } else if (parts.length === 2) {
    minutes = parts[0] ?? 0
    seconds = parts[1] ?? 0
  } else if (parts.length === 1) {
    seconds = parts[0] ?? 0
  }
  return days * 86_400 + hours * 3600 + minutes * 60 + seconds
}

function firstArgToken(args: string): string {
  const trimmed = args.trim()
  const spaceIndex = trimmed.search(/\s/)
  return spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex)
}

export function parsePsOutput(stdout: string): ProcessEntry[] {
  const entries: ProcessEntry[] = []
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^(\d+)\s+(\d+)\s+([0-9.,]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const cpuPercent = Number((match[3] ?? '0').replace(',', '.'))
    const rssBytes = Number(match[4]) * KIB
    const tty = match[5] ?? '??'
    const elapsedSec = parseElapsedSeconds(match[6] ?? '')
    const args = (match[7] ?? '').trim()
    const comm = firstArgToken(args)
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue
    entries.push({
      pid,
      ppid,
      cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : 0,
      rssBytes: Number.isFinite(rssBytes) ? rssBytes : 0,
      tty,
      elapsedSec,
      comm,
      args,
    })
  }
  return entries
}

export async function readProcessList(): Promise<ProcessEntry[]> {
  // Windows has no ps, and looks in the current folder first: a project could bring its own.
  if (process.platform === 'win32') return []
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-axo', 'pid=,ppid=,pcpu=,rss=,tty=,etime=,args='],
      { timeout: PS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
    )
    return parsePsOutput(stdout)
  } catch {
    return []
  }
}

function buildChildrenMap(procs: ProcessEntry[]): Map<number, ProcessEntry[]> {
  const children = new Map<number, ProcessEntry[]>()
  for (const proc of procs) {
    let list = children.get(proc.ppid)
    if (!list) {
      list = []
      children.set(proc.ppid, list)
    }
    list.push(proc)
  }
  return children
}

function executableToken(proc: ProcessEntry): string {
  const source = proc.args.trim() || proc.comm.trim()
  const first = source.split(/\s+/, 1)[0] ?? ''
  return first.replace(/^-/, '')
}

function displayName(proc: ProcessEntry): string {
  const tok = executableToken(proc)
  return basename(tok) || basename(proc.comm) || String(proc.pid)
}

function isTrivialWrapper(proc: ProcessEntry): boolean {
  const base = displayName(proc).toLowerCase()
  if (TRIVIAL_SHELLS.has(base)) return true
  if (/\bmthop(?:\.js)?\s+listen\b/.test(proc.args)) return true
  return false
}

const INTERNAL_NODE_WATCHER =
  /node\s+-e\s+const\s+f=require\(['"]fs['"]\),p=require\(['"]path['"]\),o=require\(['"]os['"]\)/

function isInfrastructureProcess(proc: ProcessEntry): boolean {
  const args = proc.args
  const lower = args.toLowerCase()
  const base = displayName(proc).toLowerCase()

  if (base === 'caffeinate') return true
  if (/(?:^|[\s/])mcp-servers?(?:[-/]|$)/i.test(args) || /(?:^|\s)mcp(?:\s|$)/i.test(args)) {
    return true
  }
  if (/\bmthop\S*\s+(?:hook|listen|send|ask|reply)\b/i.test(args)) return true
  if (args.includes('exec 3<&0;')) return true
  if (lower.includes('protocol.ext.allow=never') && base === 'git') return true
  if (
    /\/\.claude[^/]*\/plugins\//i.test(args) ||
    /(?:^|\/|-)statusline[^/\s]*\.(?:m?js|ts|sh)\b/i.test(args) ||
    /\/\.claude[^/]*\/hooks\/.*statusline/i.test(args)
  ) {
    return true
  }
  if (INTERNAL_NODE_WATCHER.test(args)) return true
  return false
}

function isWrapperProcess(proc: ProcessEntry): boolean {
  const base = displayName(proc).toLowerCase()
  if (base === 'time' || base === 'env' || base === 'nohup') return true
  if (base === 'zsh' || base === 'sh' || base === 'bash') {
    const tokens = proc.args.trim().split(/\s+/)
    // A shell running `-c ...` or interactive shell without a script file is a wrapper.
    if (tokens.includes('-c') || tokens.length === 1) return true
    const script = tokens[1] ?? ''
    return script.startsWith('-')
  }
  return false
}

function labelFromProcess(proc: ProcessEntry): string {
  const tokens = proc.args.trim().split(/\s+/).filter(Boolean)
  const exe = tokens[0] ?? proc.comm
  const base = basename(exe.replace(/^-/, ''))
  const lowerBase = base.toLowerCase()

  if (lowerBase === 'sleep' && tokens[1]) {
    return `sleep ${tokens[1]}`
  }
  if (lowerBase === 'gh' && tokens[1]) {
    const sub = tokens[2] && !tokens[2].startsWith('-') ? ` ${tokens[2]}` : ''
    return `gh ${tokens[1]}${sub}`
  }
  if (
    lowerBase === 'bash' ||
    lowerBase === 'sh' ||
    lowerBase === 'zsh' ||
    lowerBase === 'node' ||
    lowerBase === 'bun' ||
    lowerBase === 'deno' ||
    lowerBase === 'python' ||
    lowerBase === 'python3'
  ) {
    const script = tokens.slice(1).find((tok) => !tok.startsWith('-'))
    if (script) {
      if (script.toLowerCase().includes('vitest')) return 'vitest'
      return basename(script)
    }
  }
  return base || String(proc.pid)
}

function extractTaskLabel(root: ProcessEntry, childrenMap: Map<number, ProcessEntry[]>): string {
  let current = root
  const visited = new Set<number>()
  for (let depth = 0; depth < 6; depth++) {
    if (visited.has(current.pid)) break
    visited.add(current.pid)
    if (!isWrapperProcess(current)) {
      return labelFromProcess(current)
    }
    const kids = (childrenMap.get(current.pid) ?? []).filter((kid) => !isInfrastructureProcess(kid))
    if (kids.length === 0) break
    const nonWrapper = kids.find((kid) => !isWrapperProcess(kid))
    current = nonWrapper ?? kids[0] ?? current
  }

  // Fallback for a wrapper shell whose target already exited or has not forked yet.
  const afterAnd = /&&\s*(.+)$/.exec(current.args)
  if (afterAnd?.[1]) {
    const segment = afterAnd[1].trim().split(/\s+/).slice(0, 2)
    if (segment[0]) {
      const cmd = basename(segment[0])
      if (cmd === 'sleep' && segment[1]) return `sleep ${segment[1]}`
      if (cmd === 'bash' || cmd === 'sh' || cmd === 'node') {
        if (segment[1] && !segment[1].startsWith('-')) return basename(segment[1])
      }
      return cmd
    }
  }
  return labelFromProcess(current)
}

function aggregateSubtree(
  root: ProcessEntry,
  childrenMap: Map<number, ProcessEntry[]>,
): { rssBytes: number; cpuPercent: number } {
  let rssBytes = 0
  let cpuPercent = 0
  const visited = new Set<number>()
  const stack = [root]
  while (stack.length > 0) {
    const proc = stack.pop()
    if (!proc || visited.has(proc.pid)) continue
    visited.add(proc.pid)
    rssBytes += proc.rssBytes
    cpuPercent += proc.cpuPercent
    const kids = childrenMap.get(proc.pid)
    if (kids) {
      for (const kid of kids) {
        if (!visited.has(kid.pid)) stack.push(kid)
      }
    }
  }
  return { rssBytes, cpuPercent }
}

export interface SessionTreeStats {
  pids: Set<number>
  rssBytes: number
  cpuPercent: number
  children: ChildProcessInfo[]
  backgroundTasks: BackgroundTaskInfo[]
}

export function collectSessionTree(procs: ProcessEntry[], rootPid: number): SessionTreeStats {
  const pids = new Set<number>()
  if (rootPid <= 0) return { pids, rssBytes: 0, cpuPercent: 0, children: [], backgroundTasks: [] }

  const byPid = new Map<number, ProcessEntry>()
  for (const proc of procs) byPid.set(proc.pid, proc)
  const childrenMap = buildChildrenMap(procs)

  let rssBytes = 0
  let cpuPercent = 0
  const notable: ChildProcessInfo[] = []
  let mainToolPid: number | null = null

  const rootEntry = byPid.get(rootPid)
  if (rootEntry && classifyCliTool(rootEntry) !== null) {
    mainToolPid = rootPid
  }

  const stack = [rootPid]
  while (stack.length > 0) {
    const pid = stack.pop()
    if (pid === undefined || pids.has(pid)) continue
    pids.add(pid)
    const entry = byPid.get(pid)
    if (entry) {
      rssBytes += entry.rssBytes
      cpuPercent += entry.cpuPercent
      const isDirectMainTool = entry.ppid === rootPid && classifyCliTool(entry) !== null
      if (isDirectMainTool && mainToolPid === null) mainToolPid = entry.pid
      if (
        pid !== rootPid &&
        !isDirectMainTool &&
        !isTrivialWrapper(entry) &&
        !isInfrastructureProcess(entry) &&
        (entry.rssBytes >= NOTABLE_RSS_BYTES || entry.cpuPercent >= NOTABLE_CPU_PERCENT)
      ) {
        notable.push({
          pid: entry.pid,
          name: displayName(entry),
          cpuPercent: entry.cpuPercent,
          rssBytes: entry.rssBytes,
        })
      }
    }
    const kids = childrenMap.get(pid)
    if (kids) {
      for (const kid of kids) {
        if (!pids.has(kid.pid)) stack.push(kid.pid)
      }
    }
  }

  const backgroundTasks: BackgroundTaskInfo[] = []
  if (mainToolPid !== null) {
    const directKids = childrenMap.get(mainToolPid) ?? []
    for (const kid of directKids) {
      if (isInfrastructureProcess(kid)) continue
      const totals = aggregateSubtree(kid, childrenMap)
      const label = extractTaskLabel(kid, childrenMap)
      backgroundTasks.push({
        pid: kid.pid,
        label,
        elapsedSec: kid.elapsedSec,
        cpuPercent: totals.cpuPercent,
        rssBytes: totals.rssBytes,
      })
    }
    backgroundTasks.sort((a, b) => b.rssBytes - a.rssBytes || b.elapsedSec - a.elapsedSec)
  }

  notable.sort((a, b) => b.rssBytes - a.rssBytes || b.cpuPercent - a.cpuPercent)
  return { pids, rssBytes, cpuPercent, children: notable, backgroundTasks }
}

function classifyCliTool(proc: ProcessEntry): 'claude' | 'agy' | null {
  const args = proc.args.trim()
  const exe = executableToken(proc)
  const exeLower = exe.toLowerCase()
  const exeBase = basename(exe).toLowerCase()

  if (exeBase === 'claude' || exeBase === 'agy') {
    if (exeLower.includes('claude-mem') || exeLower.includes('/hooks/')) return null
    return exeBase
  }

  // Handle interpreter wrappers like `node /path/to/claude ...` only when it's not mthop or helper.
  if (exeBase === 'node' || exeBase === 'bun' || exeBase === 'deno') {
    const tokens = args.split(/\s+/)
    const script = tokens[1] ?? ''
    const scriptLower = script.toLowerCase()
    const scriptBase = basename(script).toLowerCase()
    if (EXCLUDED_BASENAMES.has(scriptBase)) return null
    if (scriptLower.includes('claude-mem') || scriptLower.includes('/mthop/')) return null
    if (scriptBase === 'claude' || scriptBase === 'claude.js') return 'claude'
    if (scriptBase === 'agy' || scriptBase === 'agy.js') return 'agy'
  }

  return null
}

function isEditorOrHelper(proc: ProcessEntry): boolean {
  const exeLower = executableToken(proc).toLowerCase()
  const commLower = proc.comm.toLowerCase()
  const pathCheck = `${exeLower} ${commLower}`
  return (
    pathCheck.includes('helper') ||
    pathCheck.includes('.app/contents/') ||
    pathCheck.includes('vscode') ||
    pathCheck.includes('cursor') ||
    pathCheck.includes('electron') ||
    pathCheck.includes('claude-mem') ||
    pathCheck.includes('mthop')
  )
}

function hasTerminal(proc: ProcessEntry): boolean {
  return proc.tty !== '?' && proc.tty !== '??'
}

// On Linux the systemd user manager adopts processes whose parent died, instead of PID 1.
function isReaper(proc: ProcessEntry): boolean {
  return proc.pid === 1 || (displayName(proc) === 'systemd' && /\s--user\b/.test(proc.args))
}

function lostItsParent(proc: ProcessEntry, byPid: Map<number, ProcessEntry>): boolean {
  let current = proc
  const visited = new Set<number>()
  while (!visited.has(current.pid)) {
    visited.add(current.pid)
    if (current.ppid === 1) return true
    const parent = byPid.get(current.ppid)
    if (!parent) return false
    if (isReaper(parent)) return true
    // A shell that only wraps the command can outlive whoever started it. With a terminal, the
    // shell is the user's own.
    if (hasTerminal(proc) || !isWrapperProcess(parent)) return false
    current = parent
  }
  return false
}

export function detectOrphans(
  procs: ProcessEntry[],
  managedRootPids: Iterable<number>,
): OrphanProcess[] {
  const managedPids = new Set<number>()
  const childrenMap = buildChildrenMap(procs)
  const stack = [...managedRootPids].filter((pid) => pid > 0)
  while (stack.length > 0) {
    const pid = stack.pop()
    if (pid === undefined || managedPids.has(pid)) continue
    managedPids.add(pid)
    const kids = childrenMap.get(pid)
    if (kids) {
      for (const kid of kids) {
        if (!managedPids.has(kid.pid)) stack.push(kid.pid)
      }
    }
  }

  const byPid = new Map(procs.map((proc) => [proc.pid, proc]))
  const orphans: OrphanProcess[] = []
  for (const proc of procs) {
    if (managedPids.has(proc.pid)) continue
    if (proc.pid === process.pid) continue
    if (isEditorOrHelper(proc)) continue
    const tool = classifyCliTool(proc)
    if (!tool) continue
    const detached = lostItsParent(proc, byPid)
    // Without a terminal but with a live parent, it belongs to that program: a browser, a plugin.
    if (!detached && !hasTerminal(proc)) continue
    orphans.push({
      pid: proc.pid,
      tool,
      tty: proc.tty,
      elapsedSec: proc.elapsedSec,
      cpuPercent: proc.cpuPercent,
      rssBytes: proc.rssBytes,
      reason: detached ? 'detached' : 'unmanaged',
    })
  }

  orphans.sort(
    (a, b) =>
      Number(b.reason === 'detached') - Number(a.reason === 'detached') ||
      b.rssBytes - a.rssBytes ||
      b.elapsedSec - a.elapsedSec,
  )
  return orphans
}
