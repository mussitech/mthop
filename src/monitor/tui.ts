import { oneLine } from '../text.ts'
import type { MonitorCollector } from './collector.ts'
import { type DashboardState, renderDashboard, sortedAndFilteredRows } from './render.ts'
import type { FilterMode, MonitorSnapshot, SortKey, TimeWindow } from './types.ts'

const ALT_ENTER = '\x1b[?1049h'
const ALT_LEAVE = '\x1b[?1049l'
const CURSOR_HIDE = '\x1b[?25l'
const CURSOR_SHOW = '\x1b[?25h'
const SYNC_START = '\x1b[?2026h'
const SYNC_END = '\x1b[?2026l'
const HOME_CLEAR = '\x1b[H\x1b[J'

const WINDOWS: TimeWindow[] = ['15m', '1h', 'today', 'session']
const SORTS: SortKey[] = ['burn', 'context', 'idle', 'ram', 'name']
const FILTERS: FilterMode[] = ['all', 'active', 'alerts']

export interface MonitorTuiOptions {
  collector: MonitorCollector
  window: TimeWindow
  sort: SortKey
  filter: FilterMode
  intervalMs: number
  insideSession: boolean
  color?: boolean
}

function cycle<T>(items: readonly T[], current: T): T {
  const idx = items.indexOf(current)
  return items[(idx + 1) % items.length] ?? current
}

export async function runMonitorTui(options: MonitorTuiOptions): Promise<number> {
  const input = process.stdin
  const output = process.stdout
  const color = options.color ?? (output.isTTY && !process.env['NO_COLOR'])

  let currentWindow: TimeWindow = options.window
  let latest: MonitorSnapshot | null = null
  const lifecycle = { stopped: false, refreshing: false, pendingRefresh: false }
  const isStopped = (): boolean => lifecycle.stopped
  let statusTimer: NodeJS.Timeout | undefined

  const state: DashboardState = {
    sort: options.sort,
    filter: options.filter,
    selectedIndex: 0,
    scrollOffset: 0,
    expanded: false,
    killPrompt: null,
    statusMessage: null,
    insideSession: options.insideSession,
  }

  const setStatus = (msg: string | null) => {
    if (statusTimer) {
      clearTimeout(statusTimer)
      statusTimer = undefined
    }
    state.statusMessage = msg
    if (msg) {
      statusTimer = setTimeout(() => {
        state.statusMessage = null
        draw()
      }, 3500)
      statusTimer.unref()
    }
  }

  const clampSelection = (height: number) => {
    if (!latest) return
    const rows = sortedAndFilteredRows(latest, state.sort, state.filter)
    if (rows.length === 0) {
      state.selectedIndex = 0
      state.scrollOffset = 0
      return
    }
    if (state.selectedIndex >= rows.length) state.selectedIndex = rows.length - 1
    if (state.selectedIndex < 0) state.selectedIndex = 0

    // Keep scrollOffset aligned with the selection window across resizes/filters.
    const approxVisible = Math.max(1, height - 13)
    if (state.selectedIndex < state.scrollOffset) {
      state.scrollOffset = state.selectedIndex
    } else if (state.selectedIndex >= state.scrollOffset + approxVisible) {
      state.scrollOffset = state.selectedIndex - approxVisible + 1
    }
    state.scrollOffset = Math.max(0, Math.min(Math.max(0, rows.length - 1), state.scrollOffset))
  }

  const draw = () => {
    if (lifecycle.stopped || !latest) return
    const width = Math.max(60, output.columns || 120)
    const height = Math.max(16, output.rows || 32)
    clampSelection(height)
    const lines = renderDashboard(latest, state, { width, height, color })
    const frame = `${SYNC_START}${HOME_CLEAR}${lines.slice(0, height).join('\n')}${SYNC_END}`
    try {
      output.write(frame)
    } catch {
      // Ignore terminal write errors while exiting.
    }
  }

  const refresh = async (): Promise<void> => {
    if (lifecycle.stopped) return
    if (lifecycle.refreshing) {
      lifecycle.pendingRefresh = true
      return
    }
    lifecycle.refreshing = true
    try {
      const next = await options.collector.collect(currentWindow)
      if (isStopped()) return
      latest = next
      draw()
    } catch (error) {
      if (isStopped()) return
      const detail = error instanceof Error ? oneLine(error.message) : 'refresh failed'
      setStatus(`Refresh error: ${detail}`)
      draw()
      if (!latest) throw error
    } finally {
      lifecycle.refreshing = false
      const shouldRerun = lifecycle.pendingRefresh && !lifecycle.stopped
      if (shouldRerun) {
        lifecycle.pendingRefresh = false
        void refresh()
      }
    }
  }

  return await new Promise<number>((resolve, reject) => {
    let interval: NodeJS.Timeout | undefined

    const cleanup = () => {
      if (lifecycle.stopped) return
      lifecycle.stopped = true
      if (interval) clearInterval(interval)
      if (statusTimer) clearTimeout(statusTimer)
      options.collector.dispose()
      output.off('resize', onResize)
      input.off('data', onData)
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      process.off('SIGHUP', onSignal)
      if (input.isTTY) {
        try {
          input.setRawMode(false)
        } catch {
          // Ensure cursor and alternate screen are always restored.
        }
      }
      input.pause()
      try {
        output.write(`${CURSOR_SHOW}${ALT_LEAVE}`)
      } catch {
        // Ignore errors when the terminal already closed.
      }
    }

    const quit = (code = 0) => {
      cleanup()
      resolve(code)
    }

    const onSignal = () => {
      quit(0)
    }

    const onResize = () => {
      draw()
    }

    const handleKillConfirm = (yes: boolean) => {
      const prompt = state.killPrompt
      state.killPrompt = null
      if (!yes || !prompt) {
        setStatus('Kill cancelled.')
        draw()
        return
      }
      if (state.insideSession) {
        setStatus('Kill disabled inside an agent session.')
        draw()
        return
      }
      const stillPresent =
        prompt.pid > 0 &&
        latest !== null &&
        (prompt.kind === 'session'
          ? latest.sessions.some((s) => s.pid === prompt.pid)
          : latest.orphans.some((o) => o.pid === prompt.pid))
      if (!stillPresent) {
        setStatus(`"${prompt.label}" (PID ${prompt.pid}) is no longer listed.`)
        draw()
        return
      }
      try {
        process.kill(prompt.pid, 'SIGTERM')
        setStatus(`Sent SIGTERM to "${prompt.label}" (PID ${prompt.pid}).`)
        void refresh()
      } catch (error) {
        const msg = error instanceof Error ? oneLine(error.message) : 'failed'
        setStatus(`Could not kill PID ${prompt.pid}: ${msg}`)
      }
      draw()
    }

    const onData = (chunk: Buffer | string) => {
      const raw = typeof chunk === 'string' ? chunk : chunk.toString('utf8')

      if (raw === '\x03') {
        quit(0)
        return
      }

      if (state.killPrompt) {
        if (raw === 'y' || raw === 'Y') handleKillConfirm(true)
        else handleKillConfirm(false)
        return
      }

      if (raw === 'q' || raw === 'Q') {
        quit(0)
        return
      }

      if (raw === '\x1b[A' || raw === '\x1bOA') {
        state.selectedIndex = Math.max(0, state.selectedIndex - 1)
        draw()
        return
      }
      if (raw === '\x1b[B' || raw === '\x1bOB') {
        const max = latest
          ? Math.max(0, sortedAndFilteredRows(latest, state.sort, state.filter).length - 1)
          : 0
        state.selectedIndex = Math.min(max, state.selectedIndex + 1)
        draw()
        return
      }
      if (raw === '\x1b') {
        if (state.expanded) {
          state.expanded = false
          draw()
        }
        return
      }
      if (raw === '\r' || raw === '\n') {
        if (latest) {
          const rows = sortedAndFilteredRows(latest, state.sort, state.filter)
          if (rows.length > 0) {
            state.expanded = !state.expanded
            draw()
          }
        }
        return
      }
      if (raw === 's' || raw === 'S') {
        state.sort = cycle(SORTS, state.sort)
        setStatus(`Sort: ${state.sort}`)
        draw()
        return
      }
      if (raw === 'w' || raw === 'W') {
        currentWindow = cycle(WINDOWS, currentWindow)
        setStatus(`Window: ${currentWindow}`)
        void refresh()
        return
      }
      if (raw === 'f' || raw === 'F') {
        state.filter = cycle(FILTERS, state.filter)
        state.selectedIndex = 0
        state.scrollOffset = 0
        setStatus(`Filter: ${state.filter}`)
        draw()
        return
      }
      if (raw === 'u' || raw === 'U') {
        options.collector.triggerQuotaRefresh(true)
        setStatus('Refreshing quota…')
        draw()
        return
      }
      if (raw === 'k' || raw === 'K') {
        if (state.insideSession) {
          setStatus('Kill is disabled inside an agent session.')
          draw()
          return
        }
        if (!latest) return
        const rows = sortedAndFilteredRows(latest, state.sort, state.filter)
        const selected = rows[state.selectedIndex]
        if (!selected) return
        if (selected.kind === 'session') {
          if (selected.session.pid <= 0) return
          state.killPrompt = {
            kind: 'session',
            label: selected.session.name,
            pid: selected.session.pid,
          }
        } else {
          if (selected.orphan.pid <= 0) return
          state.killPrompt = {
            kind: 'orphan',
            label: `orphan:${selected.orphan.tool}#${selected.orphan.pid}`,
            pid: selected.orphan.pid,
          }
        }
        draw()
      }
    }

    try {
      output.write(`${ALT_ENTER}${CURSOR_HIDE}`)
      if (input.isTTY) input.setRawMode(true)
      input.resume()
      input.on('data', onData)
      output.on('resize', onResize)
      process.on('SIGINT', onSignal)
      process.on('SIGTERM', onSignal)
      process.on('SIGHUP', onSignal)

      interval = setInterval(
        () => {
          void refresh()
        },
        Math.max(500, options.intervalMs),
      )
      interval.unref()

      void refresh().catch((error: unknown) => {
        cleanup()
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    } catch (error) {
      cleanup()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
