import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { estimateCostUsd, modelContextLimit } from './pricing.ts'
import type { SubagentSnapshot, TimeWindow, TokenTotals } from './types.ts'

const CHUNK_BYTES = 256 * 1024
const DEFAULT_MAX_INITIAL_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_SUBAGENT_INITIAL_BYTES = 2 * 1024 * 1024
const MAX_BYTES_PER_TICK = 8 * 1024 * 1024
const MAX_LINE_BYTES = 2 * 1024 * 1024
const ACTIVE_META_THRESHOLD_MS = 300_000
const ACTIVE_NO_META_THRESHOLD_MS = 60_000
const SPARKLINE_BUCKETS = 12
const SPARKLINE_BUCKET_MS = 5 * 60_000
const MAX_READ_SUBAGENTS = 64
const UUID_PATTERN =
  /conversationId["'\s:=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

interface TurnRecord {
  id: string
  timestamp: number
  model: string | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  thinking: number
  costUsd: number
  contextTokens: number
}

interface PendingAgySpawn {
  role: string
  stepIndex: number
}

interface LastAgyStep {
  type: string
  status: string
  hasToolCalls: boolean
}

interface CachedFile {
  path: string
  kind: 'claude' | 'agy'
  offset: number
  mtimeMs: number
  size: number
  partial: boolean
  discardUntilNewline: boolean
  turns: Map<string, TurnRecord>
  firstTimestamp: number | null
  lastTimestamp: number
  latestModel: string | null
  latestContextTokens: number
  // For agy subagent discovery and accurate completion detection
  pendingSpawns: PendingAgySpawn[]
  subagentRoles: Map<string, string>
  lastStep: LastAgyStep | null
}

interface CachedMeta {
  mtimeMs: number
  role: string
  model: string | null
  finished: boolean
}

export interface SessionTelemetry {
  model: string | null
  lastActivityAt: number
  firstTimestamp: number | null
  contextTokens: number
  contextLimit: number | null
  contextPercent: number | null
  cacheHitPercent: number | null
  tokens: TokenTotals
  windowTokens: TokenTotals
  hourlyUsd: number
  sparkline: number[]
  subagents: SubagentSnapshot[]
  activeSubagents: number
  windowSubagents: number
  totalSubagents: number
  partial: boolean
}

export interface TranscriptCacheOptions {
  maxInitialBytes?: number
  maxSubagentInitialBytes?: number
  agyBrainDir?: string
}

export function emptyTotals(): TokenTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    thinking: 0,
    total: 0,
    costUsd: 0,
    turns: 0,
  }
}

function addTurn(target: TokenTotals, turn: TurnRecord): void {
  target.input += turn.input
  target.output += turn.output
  target.cacheRead += turn.cacheRead
  target.cacheWrite += turn.cacheWrite
  target.thinking += turn.thinking
  target.total += turn.input + turn.output + turn.cacheRead + turn.cacheWrite + turn.thinking
  target.costUsd += turn.costUsd
  target.turns += 1
}

function localMidnightMs(now: number): number {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

export function windowStartMs(window: TimeWindow, now: number): number {
  switch (window) {
    case '15m':
      return now - 15 * 60_000
    case '1h':
      return now - 60 * 60_000
    case 'today':
      return localMidnightMs(now)
    case 'session':
      return 0
  }
}

function computeHourlyUsd(
  window: TimeWindow,
  windowTotals: TokenTotals,
  firstTimestamp: number | null,
  now: number,
): number {
  if (windowTotals.turns === 0 || windowTotals.costUsd <= 0) return 0
  switch (window) {
    case '15m':
      return windowTotals.costUsd * 4
    case '1h':
      return windowTotals.costUsd
    case 'today': {
      const elapsedHours = Math.max(1 / 60, (now - localMidnightMs(now)) / 3_600_000)
      return windowTotals.costUsd / elapsedHours
    }
    case 'session': {
      const start = firstTimestamp ?? now
      const elapsedHours = Math.max(1 / 60, (now - start) / 3_600_000)
      return windowTotals.costUsd / elapsedHours
    }
  }
}

function member(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined
  return Object.entries(obj).find(([name]) => name === key)?.[1]
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return fallback
}

function parseClaudeLine(entry: CachedFile, line: string, fallbackTime: number): void {
  if (!line.includes('"usage"')) return
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return
  }
  const message = member(parsed, 'message')
  const usage = member(message, 'usage')
  if (typeof usage !== 'object' || usage === null) return

  const id = optionalString(member(message, 'id'))
  if (!id) return

  const input = numberOrZero(member(usage, 'input_tokens'))
  const output = numberOrZero(member(usage, 'output_tokens'))
  const cacheRead = numberOrZero(member(usage, 'cache_read_input_tokens'))
  const cacheWrite = numberOrZero(member(usage, 'cache_creation_input_tokens'))
  const outputDetails = member(usage, 'output_tokens_details')
  const thinking = numberOrZero(member(outputDetails, 'thinking_tokens'))
  const model = optionalString(member(message, 'model'))
  const timestamp = parseTimestamp(member(parsed, 'timestamp'), fallbackTime)
  const costUsd = estimateCostUsd(model, { input, output, cacheRead, cacheWrite })
  const contextTokens = input + cacheRead + cacheWrite

  entry.turns.set(id, {
    id,
    timestamp,
    model,
    input,
    output,
    cacheRead,
    cacheWrite,
    thinking,
    costUsd,
    contextTokens,
  })
  if (entry.firstTimestamp === null || timestamp < entry.firstTimestamp) {
    entry.firstTimestamp = timestamp
  }
  if (timestamp >= entry.lastTimestamp) {
    entry.lastTimestamp = timestamp
    if (model) entry.latestModel = model
    if (contextTokens > 0) entry.latestContextTokens = contextTokens
  }
}

function parseAgyLine(entry: CachedFile, line: string, fallbackTime: number): void {
  const hasUsage = line.includes('"input_tokens"') || line.includes('"output_tokens"')
  const hasSpawn = line.includes('invoke_subagent')
  const hasConvId = line.includes('conversationId')

  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return
  }

  const rawType = optionalString(member(parsed, 'type'))
  const rawStatus = optionalString(member(parsed, 'status'))
  const toolCalls = member(parsed, 'tool_calls')
  const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0
  if (rawType) {
    entry.lastStep = { type: rawType, status: rawStatus ?? '', hasToolCalls }
  }

  if (!hasUsage && !hasSpawn && !hasConvId) return

  const rawStep = member(parsed, 'step_index')
  const stepIndex = typeof rawStep === 'number' && Number.isFinite(rawStep) ? rawStep : -1
  const timestamp = parseTimestamp(member(parsed, 'created_at'), fallbackTime)

  if (hasSpawn && Array.isArray(toolCalls)) {
    for (const tc of toolCalls) {
      if (member(tc, 'name') !== 'invoke_subagent') continue
      const args = member(tc, 'args')
      const role =
        optionalString(member(args, 'Role')) ??
        optionalString(member(args, 'TypeName')) ??
        'subagent'
      entry.pendingSpawns.push({ role, stepIndex })
    }
    // Cap pending spawn queue to avoid unbounded growth
    if (entry.pendingSpawns.length > 64) {
      entry.pendingSpawns.splice(0, entry.pendingSpawns.length - 64)
    }
  }

  if (hasConvId && member(parsed, 'type') === 'GENERIC') {
    const content = member(parsed, 'content')
    if (typeof content === 'string') {
      const match = UUID_PATTERN.exec(content)
      const uuid = match?.[1]
      if (uuid && !entry.subagentRoles.has(uuid)) {
        const spawn = entry.pendingSpawns.shift()
        entry.subagentRoles.set(uuid, spawn?.role ?? 'subagent')
      }
    }
  }

  if (hasUsage) {
    const rawIn = member(parsed, 'input_tokens')
    const rawOut = member(parsed, 'output_tokens')
    if (typeof rawIn !== 'number' && typeof rawOut !== 'number') return

    const id = stepIndex >= 0 ? `step:${stepIndex}` : `t:${timestamp}:${entry.turns.size}`
    const input = numberOrZero(rawIn)
    const output = numberOrZero(rawOut)
    const cacheRead = numberOrZero(member(parsed, 'cache_read_tokens'))
    const cacheWrite = 0
    const thinking = 0
    const model = optionalString(member(parsed, 'model'))
    const costUsd = estimateCostUsd(model, { input, output, cacheRead, cacheWrite })
    const contextTokens = input + cacheRead

    entry.turns.set(id, {
      id,
      timestamp,
      model,
      input,
      output,
      cacheRead,
      cacheWrite,
      thinking,
      costUsd,
      contextTokens,
    })
    if (entry.firstTimestamp === null || timestamp < entry.firstTimestamp) {
      entry.firstTimestamp = timestamp
    }
    if (timestamp >= entry.lastTimestamp) {
      entry.lastTimestamp = timestamp
      if (model) entry.latestModel = model
      if (contextTokens > 0) entry.latestContextTokens = contextTokens
    }
  }
}

function defaultAgyBrainDir(): string {
  return process.env['MTHOP_AGY_BRAIN'] ?? join(homedir(), '.gemini', 'antigravity-cli', 'brain')
}

export class TranscriptCache {
  readonly #files = new Map<string, CachedFile>()
  readonly #meta = new Map<string, CachedMeta>()
  readonly #maxInitialBytes: number
  readonly #maxSubagentInitialBytes: number
  readonly #agyBrainDir: string | undefined

  constructor(options: TranscriptCacheOptions = {}) {
    this.#maxInitialBytes = options.maxInitialBytes ?? DEFAULT_MAX_INITIAL_BYTES
    this.#maxSubagentInitialBytes =
      options.maxSubagentInitialBytes ??
      Math.min(DEFAULT_MAX_SUBAGENT_INITIAL_BYTES, this.#maxInitialBytes)
    this.#agyBrainDir = options.agyBrainDir
  }

  agyTranscriptPath(conversationId: string): string {
    const brain = this.#agyBrainDir ?? defaultAgyBrainDir()
    return join(brain, conversationId, '.system_generated', 'logs', 'transcript.jsonl')
  }

  #readIncremental(
    filePath: string,
    kind: 'claude' | 'agy',
    maxInitialBytes: number,
  ): CachedFile | null {
    let size: number
    let mtimeMs: number
    try {
      const st = statSync(filePath)
      size = st.size
      mtimeMs = st.mtimeMs
    } catch {
      this.#files.delete(filePath)
      return null
    }

    let entry = this.#files.get(filePath)
    if (entry && entry.size === size && entry.mtimeMs === mtimeMs) {
      return entry
    }

    let startOffset: number
    let skipFirstPartialLine: boolean
    if (!entry || size < entry.offset || entry.kind !== kind) {
      const partial = size > maxInitialBytes
      startOffset = partial ? size - maxInitialBytes : 0
      skipFirstPartialLine = partial
      entry = {
        path: filePath,
        kind,
        offset: startOffset,
        mtimeMs,
        size,
        partial,
        discardUntilNewline: false,
        turns: new Map(),
        firstTimestamp: null,
        lastTimestamp: 0,
        latestModel: null,
        latestContextTokens: 0,
        pendingSpawns: [],
        subagentRoles: new Map(),
        lastStep: null,
      }
      this.#files.set(filePath, entry)
    } else if (size - entry.offset > MAX_BYTES_PER_TICK) {
      startOffset = size - MAX_BYTES_PER_TICK
      skipFirstPartialLine = true
      entry.partial = true
      entry.discardUntilNewline = false
    } else {
      startOffset = entry.offset
      skipFirstPartialLine = entry.discardUntilNewline
    }

    if (size === startOffset) {
      entry.mtimeMs = mtimeMs
      entry.size = size
      return entry
    }

    let fd: number | undefined
    try {
      fd = openSync(filePath, 'r')
      if (skipFirstPartialLine && !entry.discardUntilNewline && startOffset > 0) {
        const prev = Buffer.allocUnsafe(1)
        const n = readSync(fd, prev, 0, 1, startOffset - 1)
        if (n === 1 && prev[0] === 0x0a) {
          skipFirstPartialLine = false
        }
      }

      const chunks: Buffer[] = []
      const chunkBuf = Buffer.allocUnsafe(CHUNK_BYTES)
      let filePos = startOffset

      while (filePos < size) {
        const toRead = Math.min(CHUNK_BYTES, size - filePos)
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, filePos)
        if (bytesRead <= 0) break
        filePos += bytesRead
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)))
      }

      if (chunks.length === 0) {
        entry.offset = filePos
        entry.mtimeMs = mtimeMs
        entry.size = size
        return entry
      }

      const singleChunk = chunks[0]
      const combined = chunks.length === 1 && singleChunk ? singleChunk : Buffer.concat(chunks)
      let lineStart = 0
      let consumedBytes = 0

      for (;;) {
        const nl = combined.indexOf(0x0a, lineStart)
        if (nl === -1) break
        const lineLen = nl - lineStart
        const lineLenWithNl = lineLen + 1

        if (skipFirstPartialLine) {
          skipFirstPartialLine = false
          entry.discardUntilNewline = false
          consumedBytes += lineLenWithNl
          lineStart = nl + 1
          continue
        }

        consumedBytes += lineLenWithNl
        if (lineLen > 0 && lineLen <= MAX_LINE_BYTES) {
          const line = combined.subarray(lineStart, nl).toString('utf8')
          if (kind === 'claude') parseClaudeLine(entry, line, mtimeMs)
          else parseAgyLine(entry, line, mtimeMs)
        } else if (lineLen > MAX_LINE_BYTES) {
          entry.partial = true
        }
        lineStart = nl + 1
      }

      const remaining = combined.length - lineStart
      if (skipFirstPartialLine || remaining > MAX_LINE_BYTES) {
        // Advance past oversized or skipped partial data so we never re-read it each tick.
        consumedBytes += remaining
        entry.discardUntilNewline = true
        if (remaining > MAX_LINE_BYTES) entry.partial = true
      }

      entry.offset = startOffset + consumedBytes
      entry.mtimeMs = mtimeMs
      entry.size = size
    } catch {
      this.#files.delete(filePath)
      return null
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close errors after read failure.
        }
      }
    }

    return entry
  }

  #readMeta(metaPath: string): CachedMeta | null {
    let mtimeMs: number
    try {
      mtimeMs = statSync(metaPath).mtimeMs
    } catch {
      this.#meta.delete(metaPath)
      return null
    }
    const cached = this.#meta.get(metaPath)
    if (cached && cached.mtimeMs === mtimeMs) return cached
    try {
      const parsed: unknown = JSON.parse(readFileSync(metaPath, 'utf8'))
      const agentType = optionalString(member(parsed, 'agentType'))
      const description = optionalString(member(parsed, 'description'))
      const role = agentType ?? description ?? 'subagent'
      const model =
        optionalString(member(parsed, 'pickedEffortModel')) ??
        optionalString(member(parsed, 'model'))
      const finished = member(parsed, 'finished') === true
      const entry: CachedMeta = { mtimeMs, role, model, finished }
      this.#meta.set(metaPath, entry)
      return entry
    } catch {
      return null
    }
  }

  #buildSubagentSnapshot(
    id: string,
    role: string,
    fallbackModel: string | null,
    active: boolean,
    entry: CachedFile,
    now: number,
  ): SubagentSnapshot {
    const tokens = emptyTotals()
    for (const turn of entry.turns.values()) {
      addTurn(tokens, turn)
    }
    const lastActivityAt = Math.max(entry.lastTimestamp, entry.mtimeMs)
    const startedAt = entry.firstTimestamp
    const durationMs =
      startedAt !== null ? Math.max(0, (active ? now : lastActivityAt) - startedAt) : 0
    return {
      id,
      role,
      model: entry.latestModel ?? fallbackModel,
      status: active ? 'active' : 'done',
      startedAt,
      lastActivityAt,
      durationMs,
      tokens,
      contextTokens: entry.latestContextTokens,
    }
  }

  readClaudeSession(
    transcriptPath: string,
    window: TimeWindow,
    now = Date.now(),
  ): SessionTelemetry | null {
    const main = this.#readIncremental(transcriptPath, 'claude', this.#maxInitialBytes)
    if (!main) return null

    const windowStart = windowStartMs(window, now)
    const totalTokens = emptyTotals()
    const windowTokens = emptyTotals()
    const sparkline = Array<number>(SPARKLINE_BUCKETS).fill(0)
    const sparkStart = now - SPARKLINE_BUCKETS * SPARKLINE_BUCKET_MS

    const accumulateEntry = (entry: CachedFile) => {
      for (const turn of entry.turns.values()) {
        addTurn(totalTokens, turn)
        if (turn.timestamp >= windowStart) addTurn(windowTokens, turn)
        if (turn.timestamp >= sparkStart && turn.timestamp <= now + SPARKLINE_BUCKET_MS) {
          const idx = Math.min(
            SPARKLINE_BUCKETS - 1,
            Math.max(0, Math.floor((turn.timestamp - sparkStart) / SPARKLINE_BUCKET_MS)),
          )
          sparkline[idx] = (sparkline[idx] ?? 0) + turn.costUsd
        }
      }
    }

    accumulateEntry(main)

    const subagents: SubagentSnapshot[] = []
    let totalSubagents = 0
    let partial = main.partial
    const subDir = join(transcriptPath.replace(/\.jsonl$/i, ''), 'subagents')

    if (existsSync(subDir)) {
      let names: string[]
      try {
        names = readdirSync(subDir).filter(
          (name) => name.startsWith('agent-') && name.endsWith('.jsonl'),
        )
      } catch {
        names = []
      }
      totalSubagents = names.length

      const candidates: { name: string; path: string; metaPath: string; mtimeMs: number }[] = []
      for (const name of names) {
        const subPath = join(subDir, name)
        try {
          const st = statSync(subPath)
          const metaPath = subPath.replace(/\.jsonl$/i, '.meta.json')
          candidates.push({ name, path: subPath, metaPath, mtimeMs: st.mtimeMs })
        } catch {
          // Ignore disappearing temp files
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)

      let readCount = 0
      let windowSubagents = 0
      for (const candidate of candidates) {
        const meta = this.#readMeta(candidate.metaPath)
        const ageMs = now - candidate.mtimeMs
        const inWindow = candidate.mtimeMs >= windowStart
        const maybeActive =
          meta !== null
            ? !meta.finished && ageMs < ACTIVE_META_THRESHOLD_MS
            : ageMs < ACTIVE_NO_META_THRESHOLD_MS
        if (inWindow || maybeActive) windowSubagents += 1
        const shouldRead = maybeActive || (inWindow && readCount < MAX_READ_SUBAGENTS)

        if (!shouldRead) {
          if (inWindow) partial = true
          continue
        }

        const subEntry = this.#readIncremental(
          candidate.path,
          'claude',
          this.#maxSubagentInitialBytes,
        )
        if (!subEntry) continue
        readCount += 1
        if (subEntry.partial) partial = true
        accumulateEntry(subEntry)

        const subLast = Math.max(subEntry.lastTimestamp, subEntry.mtimeMs)
        const active =
          meta !== null
            ? !meta.finished && now - subLast < ACTIVE_META_THRESHOLD_MS
            : now - subLast < ACTIVE_NO_META_THRESHOLD_MS
        const id = basename(candidate.name, '.jsonl').replace(/^agent-/, '')
        subagents.push(
          this.#buildSubagentSnapshot(
            id,
            meta?.role ?? 'subagent',
            meta?.model ?? null,
            active,
            subEntry,
            now,
          ),
        )
      }

      subagents.sort((a, b) => {
        if (a.status !== b.status) return a.status === 'active' ? -1 : 1
        return b.lastActivityAt - a.lastActivityAt
      })

      const activeSubagents = subagents.filter((sub) => sub.status === 'active').length
      const finalWindowSubagents = Math.max(windowSubagents, activeSubagents)
      const lastActivityAt = Math.max(
        main.lastTimestamp,
        main.mtimeMs,
        ...subagents.map((sub) => sub.lastActivityAt),
      )
      const contextTokens = main.latestContextTokens
      const model = main.latestModel
      const contextLimit = model
        ? modelContextLimit(model, contextTokens)
        : contextTokens > 0
          ? modelContextLimit(null, contextTokens)
          : null
      const contextPercent =
        contextLimit && contextLimit > 0
          ? Math.min(100, (contextTokens / contextLimit) * 100)
          : null
      const cacheDenom = totalTokens.input + totalTokens.cacheRead + totalTokens.cacheWrite
      const cacheHitPercent = cacheDenom > 0 ? (totalTokens.cacheRead / cacheDenom) * 100 : null
      const hourlyUsd = computeHourlyUsd(window, windowTokens, main.firstTimestamp, now)

      return {
        model,
        lastActivityAt,
        firstTimestamp: main.firstTimestamp,
        contextTokens,
        contextLimit,
        contextPercent,
        cacheHitPercent,
        tokens: totalTokens,
        windowTokens,
        hourlyUsd,
        sparkline,
        subagents,
        activeSubagents,
        windowSubagents: finalWindowSubagents,
        totalSubagents,
        partial,
      }
    }

    const activeSubagents = 0
    const lastActivityAt = Math.max(main.lastTimestamp, main.mtimeMs)
    const contextTokens = main.latestContextTokens
    const model = main.latestModel
    const contextLimit = model
      ? modelContextLimit(model, contextTokens)
      : contextTokens > 0
        ? modelContextLimit(null, contextTokens)
        : null
    const contextPercent =
      contextLimit && contextLimit > 0 ? Math.min(100, (contextTokens / contextLimit) * 100) : null
    const cacheDenom = totalTokens.input + totalTokens.cacheRead + totalTokens.cacheWrite
    const cacheHitPercent = cacheDenom > 0 ? (totalTokens.cacheRead / cacheDenom) * 100 : null
    const hourlyUsd = computeHourlyUsd(window, windowTokens, main.firstTimestamp, now)

    return {
      model,
      lastActivityAt,
      firstTimestamp: main.firstTimestamp,
      contextTokens,
      contextLimit,
      contextPercent,
      cacheHitPercent,
      tokens: totalTokens,
      windowTokens,
      hourlyUsd,
      sparkline,
      subagents,
      activeSubagents,
      windowSubagents: 0,
      totalSubagents,
      partial,
    }
  }

  readAgySession(
    conversationId: string,
    window: TimeWindow,
    now = Date.now(),
  ): SessionTelemetry | null {
    const mainPath = this.agyTranscriptPath(conversationId)
    const main = this.#readIncremental(mainPath, 'agy', this.#maxInitialBytes)
    if (!main) return null

    const windowStart = windowStartMs(window, now)
    const totalTokens = emptyTotals()
    const windowTokens = emptyTotals()
    const sparkline = Array<number>(SPARKLINE_BUCKETS).fill(0)
    const sparkStart = now - SPARKLINE_BUCKETS * SPARKLINE_BUCKET_MS
    let partial = main.partial

    const accumulateEntry = (entry: CachedFile) => {
      for (const turn of entry.turns.values()) {
        addTurn(totalTokens, turn)
        if (turn.timestamp >= windowStart) addTurn(windowTokens, turn)
        if (turn.timestamp >= sparkStart && turn.timestamp <= now + SPARKLINE_BUCKET_MS) {
          const idx = Math.min(
            SPARKLINE_BUCKETS - 1,
            Math.max(0, Math.floor((turn.timestamp - sparkStart) / SPARKLINE_BUCKET_MS)),
          )
          sparkline[idx] = (sparkline[idx] ?? 0) + turn.costUsd
        }
      }
    }

    accumulateEntry(main)

    const visited = new Set<string>([conversationId])
    const queue: { id: string; role: string }[] = []
    for (const [subId, role] of main.subagentRoles) {
      if (!visited.has(subId)) {
        visited.add(subId)
        queue.push({ id: subId, role })
      }
    }

    const subagents: SubagentSnapshot[] = []
    let readCount = 0
    while (queue.length > 0 && readCount < MAX_READ_SUBAGENTS) {
      const next = queue.shift()
      if (!next) break
      const subPath = this.agyTranscriptPath(next.id)
      const subEntry = this.#readIncremental(subPath, 'agy', this.#maxSubagentInitialBytes)
      if (!subEntry) continue
      readCount += 1
      if (subEntry.partial) partial = true
      accumulateEntry(subEntry)

      const subLast = Math.max(subEntry.lastTimestamp, subEntry.mtimeMs)
      const finished =
        subEntry.lastStep?.type === 'PLANNER_RESPONSE' &&
        subEntry.lastStep.status === 'DONE' &&
        !subEntry.lastStep.hasToolCalls
      const active = !finished && now - subLast < ACTIVE_META_THRESHOLD_MS

      subagents.push(this.#buildSubagentSnapshot(next.id, next.role, null, active, subEntry, now))

      for (const [childId, childRole] of subEntry.subagentRoles) {
        if (!visited.has(childId)) {
          visited.add(childId)
          queue.push({ id: childId, role: childRole })
        }
      }
    }

    subagents.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1
      return b.lastActivityAt - a.lastActivityAt
    })

    const activeSubagents = subagents.filter((sub) => sub.status === 'active').length
    const windowSubagents = subagents.filter(
      (sub) => sub.status === 'active' || sub.lastActivityAt >= windowStart,
    ).length
    const lastActivityAt = Math.max(
      main.lastTimestamp,
      main.mtimeMs,
      ...subagents.map((sub) => sub.lastActivityAt),
    )
    const contextTokens = main.latestContextTokens
    const model = main.latestModel
    const contextLimit = model
      ? modelContextLimit(model, contextTokens)
      : contextTokens > 0
        ? 1_000_000
        : null
    const contextPercent =
      contextLimit && contextLimit > 0 ? Math.min(100, (contextTokens / contextLimit) * 100) : null
    const cacheDenom = totalTokens.input + totalTokens.cacheRead + totalTokens.cacheWrite
    const cacheHitPercent = cacheDenom > 0 ? (totalTokens.cacheRead / cacheDenom) * 100 : null
    const hourlyUsd = computeHourlyUsd(window, windowTokens, main.firstTimestamp, now)

    return {
      model,
      lastActivityAt,
      firstTimestamp: main.firstTimestamp,
      contextTokens,
      contextLimit,
      contextPercent,
      cacheHitPercent,
      tokens: totalTokens,
      windowTokens,
      hourlyUsd,
      sparkline,
      subagents,
      activeSubagents,
      windowSubagents,
      totalSubagents: Math.max(subagents.length, visited.size - 1),
      partial,
    }
  }
}

export { SPARKLINE_BUCKETS }
