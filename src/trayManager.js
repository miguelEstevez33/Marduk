import { spawn } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline'
import { extractErrorInfo } from './errors.js'

const STOP_TIMEOUT_MS = 1500

/**
 * Parses a single JSON action line emitted by the tray PowerShell host.
 *
 * @param {string} line
 * @returns {Readonly<{ action: string, path?: string }> | null}
 */
export function parseTrayActionLine(line) {
  if (typeof line !== 'string' || line.trim().length === 0) {
    return null
  }

  try {
    const parsed = JSON.parse(line)
    if (!parsed || typeof parsed.action !== 'string' || parsed.action.trim().length === 0) {
      return null
    }
    return Object.freeze({
      action: parsed.action.trim(),
      path: typeof parsed.path === 'string' && parsed.path.length > 0 ? parsed.path : undefined
    })
  } catch {
    return null
  }
}

/**
 * Manages the optional Windows System Tray WinForms host over stdin/stdout JSON lines.
 *
 * @param {{
 *   scriptPath: string,
 *   handlers: Record<string, (payload?: { action: string, path?: string }) => Promise<void> | void>,
 *   logger?: {
 *     info?: (msg: string, ctx?: Record<string, unknown>) => Promise<void>,
 *     warn?: (msg: string, ctx?: Record<string, unknown>) => Promise<void>
 *   },
 *   spawnFn?: typeof spawn,
 *   platform?: string
 * }} deps
 * @returns {Readonly<{
 *   start: () => boolean,
 *   stop: () => Promise<void>,
 *   updateState: (state: { paused?: boolean, recent?: ReadonlyArray<{ label: string, folder: string }> }) => void,
 *   isRunning: () => boolean
 * }>}
 */
export function createTrayManager(deps) {
  const spawnFn = deps.spawnFn ?? spawn
  const platform = deps.platform ?? process.platform
  const resolvedScript = path.resolve(deps.scriptPath)

  let child = null
  let rl = null

  function isRunning() {
    return child !== null && child.exitCode === null && !child.killed
  }

  function writeCommand(payload) {
    if (!isRunning() || !child.stdin?.writable) {
      return
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch {
      // Ignore broken pipe while shutting down.
    }
  }

  function updateState(state) {
    writeCommand({
      type: 'state',
      ...state
    })
  }

  function start() {
    if (platform !== 'win32' || isRunning()) {
      return false
    }

    child = spawnFn(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-STA', '-File', resolvedScript],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      }
    )

    rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const parsed = parseTrayActionLine(line)
      if (!parsed) {
        return
      }
      const handler = deps.handlers?.[parsed.action]
      if (typeof handler === 'function') {
        void Promise.resolve(handler(parsed)).catch((error) => {
          const info = extractErrorInfo(error)
          void deps.logger?.warn?.('Error ejecutando acción desde bandeja del sistema', {
            accion: parsed.action,
            codigo: info.code,
            detalle: info.message
          })
        })
      }
    })

    child.stderr?.on('data', (chunk) => {
      const message = String(chunk).trim()
      if (message.length > 0) {
        void deps.logger?.warn?.('Advertencia en host de bandeja', { detalle: message })
      }
    })

    child.on('error', (error) => {
      const info = extractErrorInfo(error)
      void deps.logger?.warn?.('No se pudo iniciar ícono de bandeja', {
        codigo: info.code,
        detalle: info.message
      })
    })

    child.on('exit', () => {
      rl?.close()
      rl = null
      child = null
    })

    return true
  }

  async function stop() {
    const active = child
    if (!active) {
      return
    }

    writeCommand({ type: 'shutdown' })
    try {
      active.stdin?.end()
    } catch {
      // Ignore closed stdin
    }

    await new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve()
        }
      }

      const timer = setTimeout(() => {
        try {
          active.kill()
        } catch {
          // Process already exited
        }
        done()
      }, STOP_TIMEOUT_MS)

      active.once('exit', done)
    })

    rl?.close()
    rl = null
    child = null
  }

  return Object.freeze({
    start,
    stop,
    updateState,
    isRunning
  })
}
