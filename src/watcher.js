import path from 'node:path'
import chokidar from 'chokidar'
import { classifyFileSmart, isIgnoredFile } from './classifier.js'
import { extractErrorInfo } from './errors.js'
import { moveFile } from './fileMover.js'
import { convertAndMoveImage, shouldConvertImage } from './imageConverter.js'
import { inspectFileSecurity } from './securityScanner.js'

/**
 * Builds the chokidar v4 ignored predicate for one or more root watch directories.
 * Never ignores any root watchDir itself; ignores subdirectories, nested paths, and temp files.
 *
 * @param {string | ReadonlyArray<string>} watchDirsInput
 * @param {() => { settings: { ignoredExtensions: ReadonlyArray<string>, ignoredFiles: ReadonlyArray<string> } }} getConfig
 * @returns {(targetPath: string, stats?: import('node:fs').Stats) => boolean}
 */
export function createIgnorePredicate(watchDirsInput, getConfig) {
  const dirList = Array.isArray(watchDirsInput) ? watchDirsInput : [watchDirsInput]
  const normalizedRoots = new Set(dirList.map((dir) => path.resolve(dir).toLowerCase()))

  return (targetPath, stats) => {
    const resolvedTarget = path.resolve(targetPath)
    if (normalizedRoots.has(resolvedTarget.toLowerCase())) {
      return false
    }

    if (stats?.isDirectory()) {
      return true
    }

    if (!normalizedRoots.has(path.dirname(resolvedTarget).toLowerCase())) {
      return true
    }

    const { settings } = getConfig()
    return isIgnoredFile(resolvedTarget, settings.ignoredExtensions, settings.ignoredFiles)
  }
}

/**
 * Handles quarantine isolation when inspectFileSecurity flags a file.
 *
 * @param {string} filePath
 * @param {object} securityResult
 * @param {object} config
 * @param {object} options
 * @param {object} deps
 * @returns {Promise<Readonly<object>>}
 */
async function handleQuarantine(filePath, securityResult, config, options, deps) {
  if (options.dryRun) {
    return Object.freeze({
      status: 'dry_run_quarantine',
      filePath,
      destinationDir: securityResult.quarantineDir,
      reasons: securityResult.reasons
    })
  }

  const moveResult = await deps.moveFn({
    sourcePath: filePath,
    destinationDir: securityResult.quarantineDir,
    ruleName: 'Cuarentena de Seguridad',
    retryAttempts: config.settings.moveRetryAttempts,
    retryBaseDelayMs: config.settings.moveRetryBaseDelayMs
  })

  if (moveResult.moved) {
    await deps.historyStore?.recordMovement({
      sourcePath: moveResult.sourcePath,
      destinationPath: moveResult.destinationPath,
      ruleName: moveResult.ruleName,
      matchedBy: 'security',
      renamed: moveResult.renamed,
      quarantined: true,
      batchId: options.batchId ?? null
    })

    await deps.logger.warn('Archivo aislado en cuarentena', {
      archivo: filePath,
      destino: moveResult.destinationPath,
      motivos: securityResult.reasons.join('; '),
      desdeInternet: securityResult.fromInternet
    })

    await deps.notifier?.notifyQuarantine({
      fileName: path.basename(filePath),
      reasons: securityResult.reasons,
      quarantineDir: securityResult.quarantineDir
    })

    await deps.onFileOrganized?.(moveResult)
  }

  return Object.freeze({
    status: 'quarantined',
    result: moveResult,
    reasons: securityResult.reasons
  })
}

/**
 * Records, logs, and notifies an identical-duplicate deletion outcome.
 *
 * @param {string} filePath
 * @param {object} result
 * @param {object} classification
 * @param {object} deps
 * @returns {Promise<Readonly<object>>}
 */
async function handleDuplicateDeletion(filePath, result, classification, deps) {
  await deps.logger.info('Duplicado idéntico eliminado', {
    origen: result.sourcePath,
    existente: result.matchedExistingPath,
    sha256: result.sha256
  })
  await deps.notifier?.notifyMove({
    fileName: path.basename(filePath),
    ruleName: classification.ruleName,
    destinationDir: path.dirname(result.matchedExistingPath),
    duplicate: true
  })
  return Object.freeze({ status: 'duplicate_deleted', result })
}

/**
 * Records movement history, writes logs, sends notification, and notifies listeners.
 *
 * @param {object} result
 * @param {object} classification
 * @param {object} options
 * @param {object} deps
 * @returns {Promise<Readonly<object>>}
 */
async function handleOrganizedMove(result, classification, options, deps) {
  await deps.historyStore?.recordMovement({
    sourcePath: result.restoreSourcePath ?? result.sourcePath,
    destinationPath: result.destinationPath,
    ruleName: result.ruleName,
    matchedBy: classification.matchedBy,
    renamed: result.renamed,
    duplicate: Boolean(result.duplicate),
    batchId: options.batchId ?? null
  })

  await deps.logger.logMovement({
    ...result,
    matchedBy: classification.matchedBy,
    convertedFrom: result.converted ? path.extname(result.sourcePath).toLowerCase() : undefined
  })

  await deps.notifier?.notifyMove({
    fileName: path.basename(result.destinationPath),
    ruleName: result.ruleName,
    destinationDir: path.dirname(result.destinationPath),
    duplicate: Boolean(result.duplicate)
  })

  await deps.onFileOrganized?.(result)
  return Object.freeze({
    status: result.duplicate ? 'duplicate_moved' : 'moved',
    result
  })
}

/**
 * Logs and notifies file-processing errors without crashing the watcher loop.
 *
 * @param {string} filePath
 * @param {unknown} error
 * @param {object} deps
 * @returns {Promise<Readonly<object>>}
 */
async function handleProcessingError(filePath, error, deps) {
  const info = extractErrorInfo(error)
  if (info.code === 'SOURCE_NOT_FOUND') {
    await deps.logger.warn('Archivo desapareció antes de moverse', {
      archivo: filePath,
      codigo: info.code
    })
    return Object.freeze({ status: 'source_not_found' })
  }

  await deps.logger.error('Error al organizar archivo', {
    archivo: filePath,
    codigo: info.code,
    detalle: info.message
  })
  await deps.notifier?.notifyError({
    fileName: path.basename(filePath),
    message: info.message
  })
  return Object.freeze({ status: 'error', error: info })
}

/**
 * Creates a real-time multi-folder watcher powered by chokidar + awaitWriteFinish.
 *
 * @param {{
 *   getConfig: () => Readonly<{
 *     baseDir: string,
 *     watchDir: string,
 *     watchDirs?: ReadonlyArray<string>,
 *     settings: {
 *       ignoreInitial: boolean,
 *       stabilityThresholdMs: number,
 *       pollIntervalMs: number,
 *       ignoredExtensions: ReadonlyArray<string>,
 *       ignoredFiles: ReadonlyArray<string>,
 *       moveRetryAttempts: number,
 *       moveRetryBaseDelayMs: number,
 *       deduplication?: object,
 *       security?: object
 *     },
 *     rules: ReadonlyArray<object>
 *   }>,
 *   logger: {
 *     info: (msg: string, ctx?: Record<string, unknown>) => Promise<void>,
 *     warn: (msg: string, ctx?: Record<string, unknown>) => Promise<void>,
 *     error: (msg: string, ctx?: Record<string, unknown>) => Promise<void>,
 *     logMovement: (details: { sourcePath: string, destinationPath: string, ruleName: string, renamed: boolean, matchedBy?: string }) => Promise<void>
 *   },
 *   historyStore?: { recordMovement: (details: object) => Promise<unknown> },
 *   notifier?: {
 *     notifyMove: (details: object) => Promise<boolean>,
 *     notifyQuarantine: (details: object) => Promise<boolean>,
 *     notifyError: (details: object) => Promise<boolean>
 *   },
 *   onFileOrganized?: (result: object) => Promise<void> | void,
 *   moveFileFn?: typeof moveFile,
 *   classifyFileFn?: typeof classifyFileSmart,
 *   securityScannerFn?: typeof inspectFileSecurity
 * }} deps
 * @returns {Readonly<{
 *   start: () => Promise<void>,
 *   stop: () => Promise<void>,
 *   pause: () => void,
 *   resume: () => void,
 *   isPaused: () => boolean,
 *   processFile: (filePath: string, options?: { ignorePaused?: boolean, batchId?: string | null, dryRun?: boolean }) => Promise<Readonly<object>>
 * }>}
 */
export function createDownloadWatcher(deps) {
  const { getConfig, logger } = deps
  const moveFn = deps.moveFileFn ?? moveFile
  const convertImageFn = deps.convertImageFn ?? convertAndMoveImage
  const classifyFn = deps.classifyFileFn ?? classifyFileSmart
  const securityFn = deps.securityScannerFn ?? inspectFileSecurity
  const inFlight = new Set()
  let fsWatcher = null
  let paused = false

  /**
   * Scans, classifies, deduplicates, and moves a single completed file safely.
   *
   * @param {string} filePath
   * @param {{ ignorePaused?: boolean, batchId?: string | null, dryRun?: boolean }} [options]
   * @returns {Promise<Readonly<object>>}
   */
  async function processFile(filePath, options = {}) {
    if (paused && !options.ignorePaused) {
      return Object.freeze({ status: 'paused' })
    }

    const normalizedKey = path.resolve(filePath).toLowerCase()
    if (inFlight.has(normalizedKey)) {
      return Object.freeze({ status: 'in_flight' })
    }

    inFlight.add(normalizedKey)
    try {
      const config = getConfig()
      if (isIgnoredFile(filePath, config.settings.ignoredExtensions, config.settings.ignoredFiles)) {
        return Object.freeze({ status: 'ignored' })
      }

      const securityResult = await securityFn(
        filePath,
        config.settings.security ?? {},
        config.baseDir,
        { logger }
      )
      if (securityResult.action === 'quarantine' && securityResult.quarantineDir) {
        return await handleQuarantine(filePath, securityResult, config, options, {
          moveFn,
          logger,
          historyStore: deps.historyStore,
          notifier: deps.notifier,
          onFileOrganized: deps.onFileOrganized
        })
      }

      const classification = await classifyFn(filePath, config, { logger })
      if (!classification) {
        return Object.freeze({ status: 'skipped' })
      }

      if (options.dryRun) {
        return Object.freeze({ status: 'dry_run', classification })
      }

      const moveParams = {
        sourcePath: filePath,
        destinationDir: classification.destinationDir,
        ruleName: classification.ruleName,
        targetFileName: classification.suggestedFileName ?? undefined,
        deduplication: config.settings.deduplication,
        baseDir: config.baseDir,
        retryAttempts: config.settings.moveRetryAttempts,
        retryBaseDelayMs: config.settings.moveRetryBaseDelayMs
      }

      let result
      if (shouldConvertImage(classification.extension, config.settings.imageConversion)) {
        try {
          result = await convertImageFn({
            ...moveParams,
            conversionConfig: config.settings.imageConversion
          })
        } catch (convError) {
          const info = extractErrorInfo(convError)
          await logger.warn('No se pudo convertir imagen; se mueve archivo original', {
            archivo: filePath,
            codigo: info.code,
            detalle: info.message
          })
          result = await moveFn(moveParams)
        }
      } else {
        result = await moveFn(moveParams)
      }

      if (result.duplicate && result.duplicateAction === 'deleted') {
        return await handleDuplicateDeletion(filePath, result, classification, { logger, notifier: deps.notifier })
      }

      if (result.moved) {
        return await handleOrganizedMove(result, classification, options, {
          logger,
          historyStore: deps.historyStore,
          notifier: deps.notifier,
          onFileOrganized: deps.onFileOrganized
        })
      }

      return Object.freeze({ status: 'unchanged', result })
    } catch (error) {
      return await handleProcessingError(filePath, error, { logger, notifier: deps.notifier })
    } finally {
      inFlight.delete(normalizedKey)
    }
  }

  /**
   * Starts watching the configured directories.
   *
   * @returns {Promise<void>}
   */
  function start() {
    if (fsWatcher) {
      return Promise.resolve()
    }

    const config = getConfig()
    const watchDirs = config.watchDirs && config.watchDirs.length > 0
      ? [...config.watchDirs]
      : [config.watchDir]
    const { settings } = config

    return new Promise((resolve, reject) => {
      const watcher = chokidar.watch(watchDirs, {
        persistent: true,
        ignoreInitial: settings.ignoreInitial,
        depth: 0,
        awaitWriteFinish: {
          stabilityThreshold: settings.stabilityThresholdMs,
          pollInterval: settings.pollIntervalMs
        },
        ignored: createIgnorePredicate(watchDirs, getConfig)
      })

      fsWatcher = watcher
      let settled = false

      const onFileDetected = (detectedPath) => {
        if (paused) {
          return
        }
        void processFile(detectedPath)
      }

      watcher.on('add', onFileDetected)
      watcher.on('ready', () => {
        settled = true
        void logger.info('Vigilancia iniciada', { carpetas: watchDirs }).then(resolve, reject)
      })
      watcher.on('error', (error) => {
        const info = extractErrorInfo(error)
        void logger.error('Error en chokidar watcher', {
          codigo: info.code,
          detalle: info.message
        })
        if (!settled) {
          settled = true
          reject(error)
        }
      })
    })
  }

  /**
   * Stops the active watcher cleanly.
   *
   * @returns {Promise<void>}
   */
  async function stop() {
    if (!fsWatcher) {
      return
    }
    const active = fsWatcher
    fsWatcher = null
    await active.close()
    await logger.info('Vigilancia detenida')
  }

  return Object.freeze({
    start,
    stop,
    pause: () => {
      paused = true
    },
    resume: () => {
      paused = false
    },
    isPaused: () => paused,
    processFile
  })
}
