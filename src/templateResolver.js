import path from 'node:path'
import { resolveSafePath } from './pathUtils.js'

export const ALLOWED_TEMPLATE_VARS = Object.freeze([
  'YYYY',
  'MM',
  'DD',
  'artist',
  'album',
  'genre',
  'ext'
])

const ALLOWED_VAR_SET = new Set(ALLOWED_TEMPLATE_VARS)
const PLACEHOLDER_REGEX = /\{([^{}]+)\}/g
const WINDOWS_FORBIDDEN_CHARS = /[<>:"/\\|?*]/g
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i
const MAX_SEGMENT_LENGTH = 60
const MAX_FILENAME_STEM_LENGTH = 100

/**
 * Extracts all placeholder names enclosed in `{...}` from a destination template.
 *
 * @param {string} template
 * @returns {string[]}
 */
export function getTemplatePlaceholders(template) {
  if (typeof template !== 'string') {
    return []
  }

  const matches = []
  for (const match of template.matchAll(PLACEHOLDER_REGEX)) {
    matches.push(match[1])
  }
  return matches
}

/**
 * Returns true if the destination template contains at least one placeholder.
 *
 * @param {string} template
 * @returns {boolean}
 */
export function hasTemplatePlaceholders(template) {
  return getTemplatePlaceholders(template).length > 0
}

/**
 * Returns true if the template contains unclosed `{` or stray `}` braces.
 *
 * @param {string} template
 * @returns {boolean}
 */
export function hasMalformedPlaceholders(template) {
  if (typeof template !== 'string') {
    return true
  }
  const stripped = template.replace(PLACEHOLDER_REGEX, '')
  return stripped.includes('{') || stripped.includes('}')
}

/**
 * Returns any placeholder names in the template that are not in ALLOWED_TEMPLATE_VARS.
 *
 * @param {string} template
 * @returns {string[]}
 */
export function findUnsupportedPlaceholders(template) {
  return getTemplatePlaceholders(template).filter((name) => !ALLOWED_VAR_SET.has(name))
}

/**
 * Sanitizes an arbitrary metadata string into a single Windows-safe path segment.
 *
 * @param {unknown} value
 * @param {string} [fallback='Desconocido']
 * @returns {string}
 */
export function sanitizePathSegment(value, fallback = 'Desconocido') {
  if (value === null || value === undefined) {
    return fallback
  }

  let clean = String(value)
    .replace(CONTROL_CHARS, '')
    .replace(WINDOWS_FORBIDDEN_CHARS, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')

  if (clean.length === 0 || clean === '.' || clean === '..') {
    return fallback
  }

  if (WINDOWS_RESERVED_NAME.test(clean)) {
    clean = `_${clean}`
  }

  if (clean.length > MAX_SEGMENT_LENGTH) {
    clean = clean.slice(0, MAX_SEGMENT_LENGTH).replace(/[.\s]+$/g, '')
  }

  if (clean.length === 0 || clean === '.' || clean === '..') {
    return fallback
  }

  return clean
}

/**
 * Sanitizes an AI-suggested stem or filename while strictly preserving the original extension.
 *
 * @param {unknown} suggestedStem
 * @param {string} originalExtension
 * @returns {string | null}
 */
export function sanitizeSuggestedFileName(suggestedStem, originalExtension) {
  if (
    typeof suggestedStem !== 'string' ||
    typeof originalExtension !== 'string' ||
    !originalExtension.startsWith('.')
  ) {
    return null
  }

  const baseOnly = path.win32.basename(suggestedStem.replace(/\//g, '\\')).trim()
  if (baseOnly.length === 0) {
    return null
  }

  const lowerExt = originalExtension.toLowerCase()
  const stem = baseOnly.toLowerCase().endsWith(lowerExt)
    ? baseOnly.slice(0, baseOnly.length - originalExtension.length)
    : baseOnly

  let cleanStem = stem
    .replace(CONTROL_CHARS, '')
    .replace(WINDOWS_FORBIDDEN_CHARS, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')

  if (cleanStem.length === 0 || cleanStem === '.' || cleanStem === '..') {
    return null
  }

  if (WINDOWS_RESERVED_NAME.test(cleanStem)) {
    cleanStem = `_${cleanStem}`
  }

  if (cleanStem.length > MAX_FILENAME_STEM_LENGTH) {
    cleanStem = cleanStem.slice(0, MAX_FILENAME_STEM_LENGTH).replace(/[.\s]+$/g, '')
  }

  if (cleanStem.length === 0 || cleanStem === '.' || cleanStem === '..') {
    return null
  }

  return `${cleanStem}${originalExtension}`
}

/**
 * Builds the safe variable map for template substitution from extracted metadata.
 *
 * @param {{
 *   date?: Date | null,
 *   artist?: string | null,
 *   album?: string | null,
 *   genre?: string | null,
 *   ext?: string | null
 * }} metadata
 * @returns {Record<string, string>}
 */
function buildTemplateValues(metadata = {}) {
  const date = metadata.date instanceof Date && !Number.isNaN(metadata.date.getTime())
    ? metadata.date
    : new Date()

  const year = String(date.getFullYear())
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const rawExt = typeof metadata.ext === 'string' ? metadata.ext.replace(/^\.+/, '') : ''

  return {
    YYYY: year,
    MM: month,
    DD: day,
    artist: sanitizePathSegment(metadata.artist, 'Desconocido'),
    album: sanitizePathSegment(metadata.album, 'Desconocido'),
    genre: sanitizePathSegment(metadata.genre, 'Desconocido'),
    ext: sanitizePathSegment(rawExt, 'sin_ext')
  }
}

/**
 * Renders a destination template with sanitized metadata and validates it within baseDir.
 *
 * @param {string} template
 * @param {{
 *   date?: Date | null,
 *   artist?: string | null,
 *   album?: string | null,
 *   genre?: string | null,
 *   ext?: string | null
 * }} metadata
 * @param {string} baseDir
 * @param {(baseDir: string, targetRelativePath: string) => string} [resolveSafePathFn]
 * @returns {string}
 */
export function renderDestinationTemplate(
  template,
  metadata,
  baseDir,
  resolveSafePathFn = resolveSafePath
) {
  const values = buildTemplateValues(metadata)
  const rendered = template.replace(PLACEHOLDER_REGEX, (fullMatch, key) =>
    Object.hasOwn(values, key) ? values[key] : fullMatch
  )
  return resolveSafePathFn(baseDir, rendered)
}
