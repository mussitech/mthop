import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { cpus, freemem, loadavg, platform, totalmem } from 'node:os'
import { promisify } from 'node:util'
import type { HealthLevel, HostHealth } from './types.ts'

const execFileAsync = promisify(execFile)
const EXEC_TIMEOUT_MS = 2000
const GIB = 1024 ** 3
const MIB = 1024 ** 2
const KIB = 1024

interface CpuTotals {
  idle: number
  total: number
}

export interface VmStatMemory {
  memUsedBytes: number
  memTotalBytes: number
}

export interface SwapUsage {
  usedBytes: number
  totalBytes: number
}

export interface LinuxMeminfo {
  memUsedBytes: number
  memTotalBytes: number
  swapUsedBytes: number
  swapTotalBytes: number
}

export interface HostCollectorOptions {
  skipCpuDelay?: boolean
}

function readCpuTotals(): CpuTotals {
  let idle = 0
  let total = 0
  for (const cpu of cpus()) {
    const t = cpu.times
    idle += t.idle
    total += t.user + t.nice + t.sys + t.idle + t.irq
  }
  return { idle, total }
}

function computeCpuPercent(prev: CpuTotals, next: CpuTotals): number {
  const totalDelta = next.total - prev.total
  if (totalDelta <= 0) return 0
  const idleDelta = next.idle - prev.idle
  const busy = ((totalDelta - idleDelta) / totalDelta) * 100
  return Math.max(0, Math.min(100, busy))
}

function parsePageCount(output: string, label: string): number | undefined {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`^${escaped}:\\s+(\\d+)\\.?`, 'm').exec(output)
  return match ? Number(match[1]) : undefined
}

export function parseVmStat(output: string, totalBytes: number): VmStatMemory {
  const pageSizeMatch = /page size of (\d+) bytes/i.exec(output)
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096

  const anonymous = parsePageCount(output, 'Anonymous pages')
  const wired = parsePageCount(output, 'Pages wired down')
  const compressor = parsePageCount(output, 'Pages occupied by compressor')
  const purgeable = parsePageCount(output, 'Pages purgeable') ?? 0

  if (anonymous !== undefined && wired !== undefined && compressor !== undefined) {
    const used = (anonymous + wired + compressor - purgeable) * pageSize
    return {
      memUsedBytes: Math.max(0, Math.min(totalBytes, used)),
      memTotalBytes: totalBytes,
    }
  }

  const free = parsePageCount(output, 'Pages free') ?? 0
  const inactive = parsePageCount(output, 'Pages inactive') ?? 0
  const speculative = parsePageCount(output, 'Pages speculative') ?? 0
  const available = (free + inactive + speculative + purgeable) * pageSize
  return {
    memUsedBytes: Math.max(0, Math.min(totalBytes, totalBytes - available)),
    memTotalBytes: totalBytes,
  }
}

function parseUnitBytes(value: number, unit: string): number {
  switch (unit.toUpperCase()) {
    case 'G':
      return value * GIB
    case 'M':
      return value * MIB
    case 'K':
      return value * KIB
    default:
      return value
  }
}

export function parseSwapUsage(output: string): SwapUsage {
  const totalMatch = /total\s*=\s*([0-9.]+)\s*([KMG]?)/i.exec(output)
  const usedMatch = /used\s*=\s*([0-9.]+)\s*([KMG]?)/i.exec(output)
  const totalBytes = totalMatch ? parseUnitBytes(Number(totalMatch[1]), totalMatch[2] ?? '') : 0
  const usedBytes = usedMatch ? parseUnitBytes(Number(usedMatch[1]), usedMatch[2] ?? '') : 0
  return {
    usedBytes: Math.max(0, usedBytes),
    totalBytes: Math.max(0, totalBytes),
  }
}

function parsePressureLevel(value: string): 1 | 2 | 4 | null {
  const trimmed = value.trim()
  if (trimmed === '1') return 1
  if (trimmed === '2') return 2
  if (trimmed === '4') return 4
  return null
}

function parseMeminfoKiB(output: string, key: string): number | undefined {
  const match = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(output)
  return match ? Number(match[1]) * KIB : undefined
}

export function parseLinuxMeminfo(output: string): LinuxMeminfo {
  const memTotalBytes = parseMeminfoKiB(output, 'MemTotal') ?? totalmem()
  const memAvailableBytes = parseMeminfoKiB(output, 'MemAvailable')
  const memFreeBytes = parseMeminfoKiB(output, 'MemFree') ?? 0
  const buffersBytes = parseMeminfoKiB(output, 'Buffers') ?? 0
  const cachedBytes = parseMeminfoKiB(output, 'Cached') ?? 0
  const available = memAvailableBytes ?? memFreeBytes + buffersBytes + cachedBytes
  const swapTotalBytes = parseMeminfoKiB(output, 'SwapTotal') ?? 0
  const swapFreeBytes = parseMeminfoKiB(output, 'SwapFree') ?? 0
  return {
    memUsedBytes: Math.max(0, Math.min(memTotalBytes, memTotalBytes - available)),
    memTotalBytes,
    swapUsedBytes: Math.max(0, swapTotalBytes - swapFreeBytes),
    swapTotalBytes,
  }
}

function formatGigabytes(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)}G`
}

export interface HostHealthInput {
  cpuPercent: number
  load1m: number
  cores: number
  memPercent: number
  swapUsedBytes: number
  pressureLevel: 1 | 2 | 4 | null
}

export function classifyHostHealth(input: HostHealthInput): {
  level: HealthLevel
  reasons: string[]
} {
  const cores = Math.max(1, input.cores)
  const loadRatio = input.load1m / cores
  const loadReason = `load ${input.load1m.toFixed(1)}/${cores}c`
  const criticalReasons: string[] = []
  const degradedReasons: string[] = []

  if (input.pressureLevel === 4) criticalReasons.push('mem pressure critical')
  else if (input.pressureLevel === 2) degradedReasons.push('mem pressure warn')

  if (input.memPercent >= 92) criticalReasons.push(`RAM ${Math.round(input.memPercent)}%`)
  else if (input.memPercent >= 82) degradedReasons.push(`RAM ${Math.round(input.memPercent)}%`)

  if (input.cpuPercent >= 95) criticalReasons.push(`CPU ${Math.round(input.cpuPercent)}%`)
  else if (input.cpuPercent >= 85) degradedReasons.push(`CPU ${Math.round(input.cpuPercent)}%`)

  if (loadRatio >= 2.0) criticalReasons.push(loadReason)
  else if (loadRatio >= 1.4) degradedReasons.push(loadReason)

  if (input.swapUsedBytes >= 16 * GIB && input.memPercent >= 85) {
    criticalReasons.push(`swap ${formatGigabytes(input.swapUsedBytes)}`)
  } else if (
    input.swapUsedBytes >= 12 * GIB ||
    (input.swapUsedBytes >= 4 * GIB && input.memPercent >= 78) ||
    (input.pressureLevel === null && input.swapUsedBytes >= 8 * GIB)
  ) {
    degradedReasons.push(`swap ${formatGigabytes(input.swapUsedBytes)}`)
  }

  if (criticalReasons.length > 0) {
    return { level: 'critical', reasons: [...criticalReasons, ...degradedReasons] }
  }
  if (degradedReasons.length > 0) {
    return { level: 'degraded', reasons: degradedReasons }
  }
  return { level: 'ok', reasons: [] }
}

async function readDarwinMemory(totalBytes: number): Promise<{
  memUsedBytes: number
  swapUsedBytes: number
  swapTotalBytes: number
  pressureLevel: 1 | 2 | 4 | null
}> {
  const [vmResult, sysctlResult] = await Promise.allSettled([
    execFileAsync('vm_stat', [], { timeout: EXEC_TIMEOUT_MS }),
    execFileAsync('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'vm.swapusage'], {
      timeout: EXEC_TIMEOUT_MS,
    }),
  ])

  const mem =
    vmResult.status === 'fulfilled'
      ? parseVmStat(vmResult.value.stdout, totalBytes)
      : { memUsedBytes: Math.max(0, totalBytes - freemem()), memTotalBytes: totalBytes }

  let pressureLevel: 1 | 2 | 4 | null = null
  let swap: SwapUsage = { usedBytes: 0, totalBytes: 0 }
  if (sysctlResult.status === 'fulfilled') {
    const lines = sysctlResult.value.stdout.trim().split('\n')
    pressureLevel = parsePressureLevel(lines[0] ?? '')
    swap = parseSwapUsage(lines.slice(1).join(' '))
  }

  return {
    memUsedBytes: mem.memUsedBytes,
    swapUsedBytes: swap.usedBytes,
    swapTotalBytes: swap.totalBytes,
    pressureLevel,
  }
}

async function readLinuxMemory(totalBytes: number): Promise<{
  memUsedBytes: number
  memTotalBytes: number
  swapUsedBytes: number
  swapTotalBytes: number
  pressureLevel: 1 | 2 | 4 | null
}> {
  try {
    const content = await readFile('/proc/meminfo', 'utf8')
    return { ...parseLinuxMeminfo(content), pressureLevel: null }
  } catch {
    return {
      memUsedBytes: Math.max(0, totalBytes - freemem()),
      memTotalBytes: totalBytes,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressureLevel: null,
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class HostCollector {
  #prevCpu: CpuTotals | null = null
  readonly #skipCpuDelay: boolean

  constructor(options: HostCollectorOptions = {}) {
    this.#skipCpuDelay = options.skipCpuDelay ?? false
  }

  async sample(): Promise<HostHealth> {
    const cpuStart = this.#prevCpu ?? readCpuTotals()
    const needDelay = this.#prevCpu === null && !this.#skipCpuDelay
    const totalBytes = totalmem()
    const currentPlatform = platform()

    const memoryPromise =
      currentPlatform === 'darwin'
        ? readDarwinMemory(totalBytes)
        : currentPlatform === 'linux'
          ? readLinuxMemory(totalBytes)
          : Promise.resolve({
              memUsedBytes: Math.max(0, totalBytes - freemem()),
              swapUsedBytes: 0,
              swapTotalBytes: 0,
              pressureLevel: null as 1 | 2 | 4 | null,
            })

    const delayPromise = needDelay ? delay(120) : Promise.resolve()
    const [memory] = await Promise.all([memoryPromise, delayPromise])

    const cpuEnd = readCpuTotals()
    this.#prevCpu = cpuEnd
    const cpuPercent = computeCpuPercent(cpuStart, cpuEnd)

    const [load1m = 0, load5m = 0] = loadavg()
    const cores = Math.max(1, cpus().length)
    const memTotalBytes =
      'memTotalBytes' in memory && typeof memory.memTotalBytes === 'number'
        ? memory.memTotalBytes
        : totalBytes
    const memPercent = memTotalBytes > 0 ? (memory.memUsedBytes / memTotalBytes) * 100 : 0

    const { level, reasons } = classifyHostHealth({
      cpuPercent,
      load1m,
      cores,
      memPercent,
      swapUsedBytes: memory.swapUsedBytes,
      pressureLevel: memory.pressureLevel,
    })

    return {
      level,
      reasons,
      cpuPercent,
      load1m,
      load5m,
      cores,
      memUsedBytes: memory.memUsedBytes,
      memTotalBytes,
      memPercent,
      swapUsedBytes: memory.swapUsedBytes,
      swapTotalBytes: memory.swapTotalBytes,
      pressureLevel: memory.pressureLevel,
      sampledAt: Date.now(),
    }
  }
}
