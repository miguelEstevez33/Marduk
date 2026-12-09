import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PathValidationError } from './errors.js'

/**
 * Validates that a string value is non-empty and free of null bytes.
 *
 * @param {unknown} value
 * @param {string} [label='path']
 * @returns {string}
 */
export function assertNonEmptySafeString(value, label = 'path') {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new PathValidationError(`${label} is invalid`, { [label]: value })
  }
  return value
}

/**
 * Validates and resolves a relative path strictly within baseDir.
 *
 * @param {string} baseDir
 * @param {string} targetRelativePath
 * @returns {string}
 */
export function resolveSafePath(baseDir, targetRelativePath) {
  assertNonEmptySafeString(baseDir, 'baseDir')
  assertNonEmptySafeString(targetRelativePath, 'targetRelativePath')

  if (path.isAbsolute(targetRelativePath) || path.win32.isAbsolute(targetRelativePath)) {
    throw new PathValidationError('Absolute paths are not permitted for relative destinations', {
      targetRelativePath
    })
  }

  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(resolvedBase, targetRelativePath)
  const relative = path.relative(resolvedBase, resolvedTarget)

  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new PathValidationError('Resolved path escapes base directory', {
      baseDir: resolvedBase,
      targetRelativePath,
      resolvedTarget
    })
  }

  return resolvedTarget
}

/**
 * Returns true if targetPath is strictly inside baseDir (not equal to baseDir and not escaping).
 *
 * @param {string} targetPath
 * @param {string} baseDir
 * @returns {boolean}
 */
export function isPathInsideDir(targetPath, baseDir) {
  assertNonEmptySafeString(targetPath, 'targetPath')
  assertNonEmptySafeString(baseDir, 'baseDir')

  const resolvedTarget = path.resolve(targetPath)
  const resolvedBase = path.resolve(baseDir)
  const relative = path.relative(resolvedBase, resolvedTarget)

  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * Resolves the project root relative to a module's import.meta.url inside src/.
 *
 * @param {string} fromMetaUrl
 * @returns {string}
 */
export function getProjectRoot(fromMetaUrl) {
  const currentFile = fileURLToPath(fromMetaUrl)
  return path.resolve(path.dirname(currentFile), '..')
}
