import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PathValidationError } from '../src/errors.js'
import {
  assertNonEmptySafeString,
  getProjectRoot,
  isPathInsideDir,
  resolveSafePath
} from '../src/pathUtils.js'

describe('pathUtils', () => {
  it('validates non-empty strings without null bytes', () => {
    assert.equal(assertNonEmptySafeString('Downloads', 'watchDir'), 'Downloads')
    assert.throws(() => assertNonEmptySafeString('', 'watchDir'), PathValidationError)
    assert.throws(() => assertNonEmptySafeString('   ', 'watchDir'), PathValidationError)
    assert.throws(() => assertNonEmptySafeString('bad\0path', 'watchDir'), PathValidationError)
    assert.throws(() => assertNonEmptySafeString(null, 'watchDir'), PathValidationError)
  })

  it('resolves safe relative paths inside baseDir and blocks escapes', () => {
    const baseDir = path.resolve('C:\\Users\\TestUser')
    assert.equal(
      resolveSafePath(baseDir, 'Downloads\\Facturas'),
      path.join(baseDir, 'Downloads', 'Facturas')
    )
    assert.throws(() => resolveSafePath(baseDir, '..\\Windows'), PathValidationError)
    assert.throws(() => resolveSafePath(baseDir, 'C:\\Windows'), PathValidationError)
    assert.throws(() => resolveSafePath(baseDir, '.'), PathValidationError)
  })

  it('checks whether targetPath is strictly inside baseDir', () => {
    const baseDir = path.resolve('C:\\Users\\TestUser')
    assert.equal(isPathInsideDir(path.join(baseDir, 'Downloads', 'a.pdf'), baseDir), true)
    assert.equal(isPathInsideDir(baseDir, baseDir), false)
    assert.equal(isPathInsideDir('C:\\Windows\\System32', baseDir), false)
  })

  it('resolves project root from import.meta.url', async () => {
    const root = getProjectRoot(import.meta.url)
    const expectedRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    assert.equal(root, expectedRoot)
    await fs.access(path.join(root, 'package.json'))
  })
})
