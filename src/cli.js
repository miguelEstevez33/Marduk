import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { organizeExistingFiles } from './batchOrganizer.js'
import { loadConfig } from './config.js'
import { loadDotEnv } from './envLoader.js'
import { extractErrorInfo } from './errors.js'
import { createHistoryStore } from './historyStore.js'
import { createLogger } from './logger.js'
import { getProjectRoot } from './pathUtils.js'
import { runTtlSweep } from './ttlCleaner.js'

const HELP_TEXT = [
  'Comandos disponibles:',
  '  organize [--dry-run]            Organiza archivos existentes en las carpetas vigiladas',
  '  undo [--count N] [--batch]      Revierte el último movimiento (o último lote)',
  '  history [--limit N]             Muestra los últimos movimientos registrados',
  '  clean-ttl [--dry-run]           Ejecuta limpieza de archivos expirados según ttlPolicies',
  ''
].join('\n')

/**
 * Parses CLI flags cleanly into an options object.
 *
 * @param {ReadonlyArray<string>} args
 * @returns {{ dryRun: boolean, batch: boolean, count: number, limit: number }}
 */
export function parseCliFlags(args) {
  let dryRun = false
  let batch = false
  let count = 1
  let limit = 15

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === '--dry-run') {
      dryRun = true
    } else if (token === '--batch') {
      batch = true
    } else if (token === '--count' && args[i + 1]) {
      const parsed = Number.parseInt(args[i + 1], 10)
      if (!Number.isNaN(parsed) && parsed > 0) {
        count = parsed
      }
      i += 1
    } else if (token === '--limit' && args[i + 1]) {
      const parsed = Number.parseInt(args[i + 1], 10)
      if (!Number.isNaN(parsed) && parsed > 0) {
        limit = parsed
      }
      i += 1
    }
  }

  return { dryRun, batch, count, limit }
}

async function handleOrganize(config, flags, ctx) {
  const summary = await organizeExistingFiles(config, {
    dryRun: flags.dryRun,
    logger: ctx.logger,
    historyStore: ctx.historyStore ?? undefined
  })
  ctx.stdout(
    `Organización ${summary.dryRun ? '(simulación) ' : ''}completada | lote=${summary.batchId}\n` +
    `  escaneados=${summary.scanned} movidos=${summary.moved} duplicados=${summary.duplicates} ` +
    `cuarentena=${summary.quarantined} omitidos=${summary.skipped} errores=${summary.errors}\n`
  )
  return summary.errors > 0 ? 1 : 0
}

async function handleUndo(flags, ctx) {
  if (!ctx.historyStore) {
    ctx.stderr('El historial está desactivado en rules.json.\n')
    return 1
  }
  const undoResult = await ctx.historyStore.undoLast({
    count: flags.count,
    batch: flags.batch
  })
  ctx.stdout(`Movimientos revertidos: ${undoResult.undoneCount}\n`)
  for (const item of undoResult.results) {
    ctx.stdout(`  <- ${item.restoredPath}\n`)
  }
  for (const err of undoResult.errors) {
    ctx.stderr(`  [ERROR] ${err.destinationPath}: ${err.message}\n`)
  }
  return undoResult.errors.length > 0 ? 1 : 0
}

async function handleHistory(flags, ctx) {
  if (!ctx.historyStore) {
    ctx.stderr('El historial está desactivado en rules.json.\n')
    return 1
  }
  const recent = await ctx.historyStore.getRecent(flags.limit)
  if (recent.length === 0) {
    ctx.stdout('No hay movimientos registrados.\n')
    return 0
  }
  for (const entry of recent) {
    const status = entry.undone ? '[REVERTIDO]' : entry.quarantined ? '[CUARENTENA]' : '[OK]'
    ctx.stdout(`${entry.timestamp} ${status} ${entry.ruleName}: ${path.basename(entry.sourcePath)} -> ${entry.destinationPath}\n`)
  }
  return 0
}

async function handleCleanTtl(config, flags, ctx) {
  const ttlResult = await runTtlSweep(config, {
    force: true,
    dryRun: flags.dryRun,
    logger: ctx.logger
  })
  ctx.stdout(
    `Limpieza TTL ${flags.dryRun ? '(simulación) ' : ''}completada: ` +
    `escaneados=${ttlResult.scanned} limpiados=${ttlResult.cleaned} errores=${ttlResult.errors}\n`
  )
  return ttlResult.errors > 0 ? 1 : 0
}

/**
 * Executes a CLI command (`organize`, `undo`, `history`, `clean-ttl`).
 *
 * @param {ReadonlyArray<string>} argv
 * @param {{
 *   projectRoot?: string,
 *   stdout?: (text: string) => void,
 *   stderr?: (text: string) => void
 * }} [deps]
 * @returns {Promise<number>}
 */
export async function runCli(argv, deps = {}) {
  const [command = 'help', ...rest] = argv
  const flags = parseCliFlags(rest)
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text))
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text))

  if (command === 'help' || command === '--help' || command === '-h') {
    stdout(HELP_TEXT)
    return 0
  }

  const projectRoot = deps.projectRoot ?? getProjectRoot(import.meta.url)
  await loadDotEnv(projectRoot)
  const config = await loadConfig(path.join(projectRoot, 'rules.json'))
  const logger = createLogger({
    logFilePath: path.resolve(projectRoot, config.settings.logFile),
    maxSizeBytes: config.settings.maxLogSizeBytes,
    maxFiles: config.settings.maxLogFiles
  })
  const historyStore = config.settings.history.enabled
    ? createHistoryStore({
        historyFilePath: path.resolve(projectRoot, config.settings.history.file),
        maxEntries: config.settings.history.maxEntries
      })
    : null

  const ctx = { logger, historyStore, stdout, stderr }

  try {
    if (command === 'organize') return await handleOrganize(config, flags, ctx)
    if (command === 'undo') return await handleUndo(flags, ctx)
    if (command === 'history') return await handleHistory(flags, ctx)
    if (command === 'clean-ttl') return await handleCleanTtl(config, flags, ctx)

    stderr(`Comando desconocido: ${command}\n`)
    return 1
  } finally {
    await historyStore?.flush()
    await logger.flush()
  }
}

const isDirectExecution = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectExecution) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      const info = extractErrorInfo(error)
      process.stderr.write(`[ERROR] ${info.code}: ${info.message}\n`)
      process.exitCode = 1
    })
}
