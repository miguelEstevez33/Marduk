import fs from 'node:fs/promises'
import path from 'node:path'
import { extractErrorInfo } from './errors.js'

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/
const EXPORT_PREFIX_REGEX = /^export\s+/

/**
 * Unquotes a parsed .env value, handling single-quoted, double-quoted, and unquoted forms.
 *
 * @param {string} rawValue
 * @returns {string}
 */
function parseEnvValue(rawValue) {
  const trimmed = rawValue.trim()
  if (trimmed.length === 0) {
    return ''
  }

  const quote = trimmed[0]
  if ((quote === '"' || quote === "'") && trimmed.length >= 2 && trimmed[trimmed.length - 1] === quote) {
    const inner = trimmed.slice(1, -1)
    if (quote === "'") {
      return inner
    }
    return inner
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }

  const commentIndex = trimmed.indexOf(' #')
  return (commentIndex === -1 ? trimmed : trimmed.slice(0, commentIndex)).trim()
}

/**
 * Parses raw .env file contents into a frozen key-value dictionary.
 *
 * @param {string} rawText
 * @returns {Readonly<Record<string, string>>}
 */
export function parseEnvContent(rawText) {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return Object.freeze({})
  }

  const entries = {}
  const lines = rawText.split(/\r?\n/)

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue
    }

    const lineWithoutExport = trimmed.replace(EXPORT_PREFIX_REGEX, '')
    const eqIndex = lineWithoutExport.indexOf('=')
    if (eqIndex <= 0) {
      continue
    }

    const key = lineWithoutExport.slice(0, eqIndex).trim()
    if (!ENV_KEY_REGEX.test(key)) {
      continue
    }

    const rawValue = lineWithoutExport.slice(eqIndex + 1)
    entries[key] = parseEnvValue(rawValue)
  }

  return Object.freeze(entries)
}

/**
 * Loads variables from a .env file in projectRoot into targetEnv without overwriting
 * variables already defined in the environment.
 *
 * @param {string} projectRoot
 * @param {{ fileName?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<Readonly<{ loaded: boolean, keysLoaded: ReadonlyArray<string> }>>}
 */
export async function loadDotEnv(projectRoot, options = {}) {
  const fileName = options.fileName ?? '.env'
  const envPath = path.join(path.resolve(projectRoot), fileName)
  const targetEnv = options.env ?? process.env

  let rawText
  try {
    rawText = await fs.readFile(envPath, 'utf8')
  } catch (error) {
    const info = extractErrorInfo(error)
    if (info.code === 'ENOENT') {
      return Object.freeze({ loaded: false, keysLoaded: Object.freeze([]) })
    }
    throw error
  }

  const parsed = parseEnvContent(rawText)
  const keysLoaded = []

  for (const [key, value] of Object.entries(parsed)) {
    if (targetEnv[key] !== undefined || value.length === 0) {
      continue
    }
    targetEnv[key] = value
    keysLoaded.push(key)
  }

  return Object.freeze({
    loaded: true,
    keysLoaded: Object.freeze(keysLoaded)
  })
}
