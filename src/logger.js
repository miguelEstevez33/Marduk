import fs from 'node:fs/promises'
import path from 'node:path'
import { extractErrorInfo } from './errors.js'
import { assertNonEmptySafeString } from './pathUtils.js'

const DEFAULT_MAX_SIZE_BYTES = 5 * 1024 * 1024
const DEFAULT_MAX_FILES = 5

/**
 * Pads a number to two digits.
 *
 * @param {number} value
 * @returns {string}
 */
function pad2(value) {
  return String(value).padStart(2, '0')
}

/**
 * Formats a Date into local YYYY-MM-DD HH:mm:ss.
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatLogTimestamp(date) {
  const year = date.getFullYear()
  const month = pad2(date.getMonth() + 1)
  const day = pad2(date.getDate())
  const hours = pad2(date.getHours())
  const minutes = pad2(date.getMinutes())
  const seconds = pad2(date.getSeconds())
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`
}

/**
 * Formats structured context entries onto a single sanitized log line suffix.
 *
 * @param {Record<string, unknown>} [context]
 * @returns {string}
 */
function formatContext(context) {
  if (!context || typeof context !== 'object') {
    return ''
  }

  const parts = Object.entries(context)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      const raw = typeof value === 'string' ? value : JSON.stringify(value)
      const sanitized = String(raw).replace(/[\r\n]+/g, ' ').replace(/"/g, '\\"')
      return `${key}="${sanitized}"`
    })

  return parts.length > 0 ? ` | ${parts.join(' ')}` : ''
}

/**
 * Rotates log files when current log exceeds maxSizeBytes.
 *
 * @param {string} logFilePath
 * @param {number} maxSizeBytes
 * @param {number} maxFiles
 * @returns {Promise<void>}
 */
async function rotateIfNeeded(logFilePath, maxSizeBytes, maxFiles) {
  let stats
  try {
    stats = await fs.stat(logFilePath)
  } catch (error) {
    const info = extractErrorInfo(error)
    if (info.code === 'ENOENT') {
      return
    }
    throw error
  }

  if (stats.size < maxSizeBytes) {
    return
  }

  const oldestPath = `${logFilePath}.${maxFiles}`
  await fs.rm(oldestPath, { force: true })

  for (let index = maxFiles - 1; index >= 1; index -= 1) {
    const source = `${logFilePath}.${index}`
    const target = `${logFilePath}.${index + 1}`
    try {
      await fs.rename(source, target)
    } catch (error) {
      const info = extractErrorInfo(error)
      if (info.code !== 'ENOENT') {
        throw error
      }
    }
  }

  await fs.rename(logFilePath, `${logFilePath}.1`)
}

/**
 * Creates a sequential, rotating file logger without console.log usage.
 *
 * @param {{
 *   logFilePath: string,
 *   maxSizeBytes?: number,
 *   maxFiles?: number,
 *   now?: () => Date
 * }} options
 * @returns {Readonly<{
 *   info: (message: string, context?: Record<string, unknown>) => Promise<void>,
 *   warn: (message: string, context?: Record<string, unknown>) => Promise<void>,
 *   error: (message: string, context?: Record<string, unknown>) => Promise<void>,
 *   logMovement: (details: { sourcePath: string, destinationPath: string, ruleName: string, renamed: boolean, matchedBy?: string, convertedFrom?: string }) => Promise<void>,
 *   flush: () => Promise<void>
 * }>}
 */
export function createLogger(options) {
  assertNonEmptySafeString(options?.logFilePath, 'logFilePath')

  const resolvedLogPath = path.resolve(options.logFilePath)
  const maxSizeBytes = options.maxSizeBytes ?? DEFAULT_MAX_SIZE_BYTES
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
  const now = options.now ?? (() => new Date())
  const logDir = path.dirname(resolvedLogPath)

  let writeQueue = Promise.resolve()

  /**
   * @param {'INFO' | 'WARN' | 'ERROR'} level
   * @param {string} message
   * @param {Record<string, unknown>} [context]
   * @returns {Promise<void>}
   */
  function enqueue(level, message, context) {
    const timestamp = formatLogTimestamp(now())
    const cleanMessage = String(message).replace(/[\r\n]+/g, ' ')
    const line = `[${timestamp}] [${level}] ${cleanMessage}${formatContext(context)}\n`

    writeQueue = writeQueue.then(async () => {
      try {
        await fs.mkdir(logDir, { recursive: true })
        await rotateIfNeeded(resolvedLogPath, maxSizeBytes, maxFiles)
        await fs.appendFile(resolvedLogPath, line, 'utf8')
      } catch (error) {
        const info = extractErrorInfo(error)
        process.stderr.write(`[LOGGER_FAILURE] ${info.code}: ${info.message}\n`)
      }
    })

    return writeQueue
  }

  return Object.freeze({
    info: (message, context) => enqueue('INFO', message, context),
    warn: (message, context) => enqueue('WARN', message, context),
    error: (message, context) => enqueue('ERROR', message, context),
    logMovement: ({ sourcePath, destinationPath, ruleName, renamed, matchedBy, convertedFrom }) =>
      enqueue('INFO', 'Archivo organizado', {
        regla: ruleName,
        metodo: matchedBy,
        convertidoDesde: convertedFrom,
        origen: sourcePath,
        destino: destinationPath,
        renombrado: renamed
      }),
    flush: () => writeQueue
  })
}
