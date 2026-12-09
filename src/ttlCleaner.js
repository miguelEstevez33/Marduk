import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { TtlCleanupError, extractErrorInfo } from './errors.js'
import { assertNonEmptySafeString, resolveSafePath } from './pathUtils.js'

const execFileAsync = promisify(execFile)
const MS_PER_DAY = 86_400_000
const RECYCLE_PS_SCRIPT = [
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:DAEMON_TARGET_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')"
].join('; ')

/**
 * Moves a file to the Windows Recycle Bin using an injection-safe PowerShell invocation.
 *
 * @param {string} filePath
 * @param {{ execFileFn?: (file: string, args: string[], opts: object) => Promise<unknown> }} [deps]
 * @returns {Promise<void>}
 */
export async function sendToRecycleBin(filePath, deps = {}) {
  assertNonEmptySafeString(filePath, 'filePath')

  const execFn = deps.execFileFn ?? execFileAsync
  const resolved = path.resolve(filePath)

  try {
    await execFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', RECYCLE_PS_SCRIPT],
      {
        env: { ...process.env, DAEMON_TARGET_PATH: resolved },
        windowsHide: true,
        timeout: 15000
      }
    )
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new TtlCleanupError(`Failed to send "${path.basename(resolved)}" to Recycle Bin: ${info.message}`, {
      filePath: resolved,
      code: info.code
    })
  }
}

/**
 * Sweeps a single TTL policy directory and returns counts + cleaned item records.
 *
 * @param {object} policy
 * @param {string} baseDir
 * @param {{ nowMs: number, dryRun: boolean, recycleFn: (p: string) => Promise<void>, logger?: object }} runtime
 * @returns {Promise<{ scanned: number, cleaned: number, errors: number, items: Array<Readonly<object>> }>}
 */
async function sweepPolicyDirectory(policy, baseDir, runtime) {
  const dirPath = resolveSafePath(baseDir, policy.directory)
  let entries
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true })
  } catch (error) {
    const info = extractErrorInfo(error)
    if (info.code === 'ENOENT') {
      return { scanned: 0, cleaned: 0, errors: 0, items: [] }
    }
    await runtime.logger?.warn?.('No se pudo leer carpeta para limpieza TTL', {
      politica: policy.name,
      carpeta: dirPath,
      codigo: info.code
    })
    return { scanned: 0, cleaned: 0, errors: 1, items: [] }
  }

  const maxAgeMs = policy.maxAgeDays * MS_PER_DAY
  const extFilter = policy.extensions ?? []
  let scanned = 0
  let cleaned = 0
  let errors = 0
  const items = []

  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      continue
    }

    const filePath = path.join(dirPath, entry.name)
    const ext = path.extname(entry.name).toLowerCase()
    if (extFilter.length > 0 && !extFilter.includes(ext)) {
      continue
    }

    scanned += 1
    try {
      const stats = await fs.stat(filePath)
      const ageMs = runtime.nowMs - stats.mtimeMs
      if (ageMs < maxAgeMs) {
        continue
      }

      if (!runtime.dryRun) {
        if (policy.action === 'delete') {
          await fs.unlink(filePath)
        } else {
          await runtime.recycleFn(filePath)
        }
        await runtime.logger?.info?.('Archivo expirado limpiado (TTL)', {
          politica: policy.name,
          archivo: filePath,
          accion: policy.action
        })
      }

      cleaned += 1
      items.push(
        Object.freeze({
          policy: policy.name,
          filePath,
          action: policy.action,
          dryRun: runtime.dryRun,
          ageDays: Math.floor(ageMs / MS_PER_DAY)
        })
      )
    } catch (error) {
      errors += 1
      const info = extractErrorInfo(error)
      await runtime.logger?.warn?.('Error limpiando archivo expirado (TTL)', {
        politica: policy.name,
        archivo: filePath,
        codigo: info.code,
        detalle: info.message
      })
    }
  }

  return { scanned, cleaned, errors, items }
}

/**
 * Executes a single TTL expiration sweep across configured policies.
 *
 * @param {{
 *   baseDir: string,
 *   settings: {
 *     ttlPolicies?: {
 *       enabled?: boolean,
 *       policies?: ReadonlyArray<{
 *         name: string,
 *         directory: string,
 *         extensions?: ReadonlyArray<string>,
 *         maxAgeDays: number,
 *         action: 'recycle' | 'delete'
 *       }>
 *     }
 *   }
 * }} config
 * @param {{
 *   force?: boolean,
 *   dryRun?: boolean,
 *   now?: () => Date,
 *   recycleFn?: typeof sendToRecycleBin,
 *   execFileFn?: (file: string, args: string[], opts: object) => Promise<unknown>,
 *   logger?: {
 *     info?: (msg: string, ctx?: Record<string, unknown>) => Promise<void>,
 *     warn?: (msg: string, ctx?: Record<string, unknown>) => Promise<void>
 *   }
 * }} [deps]
 * @returns {Promise<Readonly<{
 *   scanned: number,
 *   cleaned: number,
 *   errors: number,
 *   items: ReadonlyArray<Readonly<object>>
 * }>>}
 */
export async function runTtlSweep(config, deps = {}) {
  const ttlConfig = config.settings?.ttlPolicies
  if (!ttlConfig || (!ttlConfig.enabled && !deps.force)) {
    return Object.freeze({ scanned: 0, cleaned: 0, errors: 0, items: Object.freeze([]) })
  }

  const now = deps.now ?? (() => new Date())
  const runtime = {
    nowMs: now().getTime(),
    dryRun: Boolean(deps.dryRun),
    recycleFn: deps.recycleFn ?? ((target) => sendToRecycleBin(target, { execFileFn: deps.execFileFn })),
    logger: deps.logger
  }

  let scanned = 0
  let cleaned = 0
  let errors = 0
  const items = []

  for (const policy of ttlConfig.policies ?? []) {
    const result = await sweepPolicyDirectory(policy, config.baseDir, runtime)
    scanned += result.scanned
    cleaned += result.cleaned
    errors += result.errors
    items.push(...result.items)
  }

  return Object.freeze({
    scanned,
    cleaned,
    errors,
    items: Object.freeze(items)
  })
}

/**
 * Creates a periodic TTL cleanup scheduler driven by current configuration.
 *
 * @param {{
 *   getConfig: () => object,
 *   logger?: object,
 *   now?: () => Date,
 *   recycleFn?: typeof sendToRecycleBin
 * }} deps
 * @returns {Readonly<{
 *   start: () => void,
 *   stop: () => void,
 *   runNow: (options?: { force?: boolean, dryRun?: boolean }) => Promise<Readonly<object>>
 * }>}
 */
export function createTtlScheduler(deps) {
  let timer = null
  let runningSweep = false

  async function runNow(options = {}) {
    if (runningSweep) {
      return Object.freeze({ scanned: 0, cleaned: 0, errors: 0, items: Object.freeze([]) })
    }
    runningSweep = true
    try {
      return await runTtlSweep(deps.getConfig(), {
        logger: deps.logger,
        now: deps.now,
        recycleFn: deps.recycleFn,
        ...options
      })
    } finally {
      runningSweep = false
    }
  }

  function start() {
    if (timer) {
      return
    }
    const intervalMinutes = deps.getConfig()?.settings?.ttlPolicies?.intervalMinutes ?? 60
    const intervalMs = intervalMinutes * 60_000
    timer = setInterval(() => {
      void runNow()
    }, intervalMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
  }

  function stop() {
    if (!timer) {
      return
    }
    clearInterval(timer)
    timer = null
  }

  return Object.freeze({
    start,
    stop,
    runNow
  })
}
