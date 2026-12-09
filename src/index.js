import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import chokidar from 'chokidar'
import { organizeExistingFiles } from './batchOrganizer.js'
import { loadConfig } from './config.js'
import { loadDotEnv } from './envLoader.js'
import { extractErrorInfo } from './errors.js'
import { createHistoryStore } from './historyStore.js'
import { createLogger } from './logger.js'
import { createNotifier } from './notifier.js'
import { getProjectRoot, isPathInsideDir } from './pathUtils.js'
import { createTrayManager } from './trayManager.js'
import { createTtlScheduler } from './ttlCleaner.js'
import { createDownloadWatcher } from './watcher.js'

const CONFIG_RELOAD_DEBOUNCE_MS = 400
const PID_FILE_NAME = 'daemon.pid'

async function ensureWatchDirsExist(watchDirs) {
  for (const dirPath of watchDirs) {
    await fs.mkdir(dirPath, { recursive: true })
  }
}

async function writePidFile(pidFilePath) {
  await fs.mkdir(path.dirname(pidFilePath), { recursive: true })
  await fs.writeFile(pidFilePath, `${process.pid}\n`, 'utf8')
}

async function removePidFile(pidFilePath) {
  await fs.rm(pidFilePath, { force: true })
}

/**
 * Opens an approved file or folder in Windows Explorer without shell interpolation.
 *
 * @param {string} targetPath
 * @param {string} baseDir
 * @param {string} logFilePath
 */
function openSafeInExplorer(targetPath, baseDir, logFilePath) {
  const resolvedTarget = path.resolve(targetPath)
  const resolvedBase = path.resolve(baseDir)
  const resolvedLog = path.resolve(logFilePath)
  const isAllowed =
    isPathInsideDir(resolvedTarget, resolvedBase) ||
    resolvedTarget.toLowerCase() === resolvedBase.toLowerCase() ||
    resolvedTarget.toLowerCase() === resolvedLog.toLowerCase()

  if (!isAllowed) {
    return
  }

  execFile('explorer.exe', [resolvedTarget], { windowsHide: false }, () => {})
}

/**
 * Starts hot-reloading watcher on rules.json, keeping previous valid config on parse errors.
 *
 * @param {{
 *   rulesPath: string,
 *   onReload: (newConfig: Awaited<ReturnType<typeof loadConfig>>) => void,
 *   logger: ReturnType<typeof createLogger>
 * }} options
 * @returns {import('chokidar').FSWatcher}
 */
function watchRulesFile({ rulesPath, onReload, logger }) {
  let debounceTimer = null

  const rulesWatcher = chokidar.watch(rulesPath, {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: CONFIG_RELOAD_DEBOUNCE_MS,
      pollInterval: 100
    }
  })

  const scheduleReload = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
    }
    debounceTimer = setTimeout(async () => {
      try {
        const updated = await loadConfig(rulesPath)
        onReload(updated)
        await logger.info('Reglas recargadas desde rules.json', {
          totalReglas: updated.rules.length
        })
      } catch (error) {
        const info = extractErrorInfo(error)
        await logger.error('Error recargando rules.json; se mantienen las reglas previas', {
          codigo: info.code,
          detalle: info.message
        })
      }
    }, CONFIG_RELOAD_DEBOUNCE_MS)
  }

  rulesWatcher.on('change', scheduleReload)
  rulesWatcher.on('error', (error) => {
    const info = extractErrorInfo(error)
    void logger.error('Error vigilando rules.json', {
      codigo: info.code,
      detalle: info.message
    })
  })

  return rulesWatcher
}

/**
 * Builds action handlers for the Windows System Tray menu.
 *
 * @param {object} deps
 * @returns {Record<string, Function>}
 */
function createTrayHandlers(deps) {
  const {
    getConfig,
    setConfig,
    rulesPath,
    logFilePath,
    downloadWatcher,
    historyStore,
    notifier,
    logger,
    refreshTrayState,
    shutdown
  } = deps

  return {
    toggle_pause: async () => {
      if (downloadWatcher.isPaused()) {
        downloadWatcher.resume()
        await logger.info('Vigilancia reanudada desde bandeja')
      } else {
        downloadWatcher.pause()
        await logger.info('Vigilancia pausada desde bandeja')
      }
      await refreshTrayState(downloadWatcher.isPaused())
    },
    organize_now: async () => {
      const summary = await organizeExistingFiles(getConfig(), {
        logger,
        historyStore: historyStore ?? undefined,
        notifier
      })
      await logger.info('Organización manual desde bandeja', {
        movidos: summary.moved,
        duplicados: summary.duplicates,
        cuarentena: summary.quarantined
      })
      await refreshTrayState(downloadWatcher.isPaused())
    },
    undo_last: async () => {
      if (!historyStore) return
      const result = await historyStore.undoLast({ count: 1 })
      if (result.undoneCount > 0) {
        const restored = result.results[0].restoredPath
        await logger.info('Último movimiento revertido desde bandeja', { restaurado: restored })
        await notifier.notifyInfo({
          title: 'Movimiento revertido',
          message: path.basename(restored),
          folderPath: path.dirname(restored)
        })
      }
      await refreshTrayState(downloadWatcher.isPaused())
    },
    reload_rules: async () => {
      const updated = await loadConfig(rulesPath)
      setConfig(updated)
      await logger.info('Reglas recargadas manualmente desde bandeja', {
        totalReglas: updated.rules.length
      })
    },
    open_last_folder: async () => {
      const cfg = getConfig()
      const recent = historyStore ? await historyStore.getRecent(1) : []
      const targetDir = recent[0] ? path.dirname(recent[0].destinationPath) : cfg.watchDir
      openSafeInExplorer(targetDir, cfg.baseDir, logFilePath)
    },
    open_folder: ({ path: targetFolder }) => {
      if (targetFolder) {
        openSafeInExplorer(targetFolder, getConfig().baseDir, logFilePath)
      }
    },
    open_log: () => {
      openSafeInExplorer(logFilePath, getConfig().baseDir, logFilePath)
    },
    exit: () => {
      void shutdown('TRAY_EXIT', 0)
    }
  }
}

/**
 * Attaches signal and uncaught error handlers for graceful shutdown.
 *
 * @param {{ logger: ReturnType<typeof createLogger>, shutdown: (reason: string, code: number) => Promise<void> }} params
 */
function registerProcessHandlers({ logger, shutdown }) {
  process.on('SIGINT', () => void shutdown('SIGINT', 0))
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0))
  process.on('uncaughtException', (error) => {
    const info = extractErrorInfo(error)
    void logger
      .error('Excepción no capturada en el daemon', { codigo: info.code, detalle: info.message })
      .then(() => shutdown('uncaughtException', 1))
  })
  process.on('unhandledRejection', (reason) => {
    const info = extractErrorInfo(reason)
    void logger.error('Promesa rechazada no manejada', { codigo: info.code, detalle: info.message })
  })
}

/**
 * Daemon entry point.
 */
async function main() {
  const projectRoot = getProjectRoot(import.meta.url)
  await loadDotEnv(projectRoot)
  const rulesPath = path.join(projectRoot, 'rules.json')
  let currentConfig = await loadConfig(rulesPath)

  const logFilePath = path.resolve(projectRoot, currentConfig.settings.logFile)
  const pidFilePath = path.join(path.dirname(logFilePath), PID_FILE_NAME)
  const historyFilePath = path.resolve(projectRoot, currentConfig.settings.history.file)

  const logger = createLogger({
    logFilePath,
    maxSizeBytes: currentConfig.settings.maxLogSizeBytes,
    maxFiles: currentConfig.settings.maxLogFiles
  })

  await ensureWatchDirsExist(currentConfig.watchDirs)
  await writePidFile(pidFilePath)

  const historyStore = currentConfig.settings.history.enabled
    ? createHistoryStore({
        historyFilePath,
        maxEntries: currentConfig.settings.history.maxEntries
      })
    : null

  const notifier = createNotifier({ getConfig: () => currentConfig, logger })
  let trayManager = null

  const refreshTrayState = async (paused) => {
    if (!trayManager?.isRunning()) return
    const recentEntries = historyStore ? await historyStore.getRecent(8) : []
    const recent = recentEntries
      .filter((entry) => !entry.undone)
      .map((entry) => ({
        label: `${path.basename(entry.destinationPath)} → ${entry.ruleName}`,
        folder: path.dirname(entry.destinationPath)
      }))
    trayManager.updateState({ paused, recent })
  }

  const downloadWatcher = createDownloadWatcher({
    getConfig: () => currentConfig,
    logger,
    historyStore: historyStore ?? undefined,
    notifier,
    onFileOrganized: () => void refreshTrayState(downloadWatcher.isPaused())
  })

  const ttlScheduler = createTtlScheduler({ getConfig: () => currentConfig, logger })
  const rulesWatcher = watchRulesFile({
    rulesPath,
    onReload: (nextConfig) => {
      currentConfig = nextConfig
    },
    logger
  })

  let shuttingDown = false
  const shutdown = async (signalOrReason, exitCode = 0) => {
    if (shuttingDown) return
    shuttingDown = true

    try {
      await logger.info('Apagando servicio', { motivo: signalOrReason })
      ttlScheduler.stop()
      await trayManager?.stop()
      await downloadWatcher.stop()
      await rulesWatcher.close()
      await removePidFile(pidFilePath)
    } catch (error) {
      const info = extractErrorInfo(error)
      await logger.error('Error durante apagado controlado', { codigo: info.code, detalle: info.message })
    } finally {
      await historyStore?.flush()
      await logger.flush()
      process.exit(exitCode)
    }
  }

  if (
    process.platform === 'win32' &&
    currentConfig.settings.tray.enabled &&
    process.env.DAEMON_NO_TRAY !== '1'
  ) {
    trayManager = createTrayManager({
      scriptPath: path.join(projectRoot, 'scripts', 'tray-icon.ps1'),
      logger,
      handlers: createTrayHandlers({
        getConfig: () => currentConfig,
        setConfig: (next) => {
          currentConfig = next
        },
        rulesPath,
        logFilePath,
        downloadWatcher,
        historyStore,
        notifier,
        logger,
        refreshTrayState,
        shutdown
      })
    })
  }

  registerProcessHandlers({ logger, shutdown })

  await downloadWatcher.start()
  ttlScheduler.start()
  trayManager?.start()
  await refreshTrayState(downloadWatcher.isPaused())

  await logger.info('Daemon de descargas activo', {
    pid: process.pid,
    reglas: currentConfig.rules.length,
    carpetas: currentConfig.watchDirs.length
  })
}

main().catch((error) => {
  const info = extractErrorInfo(error)
  process.stderr.write(`[FATAL] ${info.code}: ${info.message}\n`)
  process.exit(1)
})
