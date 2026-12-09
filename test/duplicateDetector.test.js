import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { computeFileSha256, isIdenticalFile } from '../src/duplicateDetector.js'

describe('duplicateDetector', () => {
  let tempDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-dup-test-'))
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('computes consistent SHA-256 hex digests and detects identical files', async () => {
    // Arrange
    const fileA = path.join(tempDir, 'a.bin')
    const fileB = path.join(tempDir, 'b.bin')
    await fs.writeFile(fileA, 'contenido identico 123', 'utf8')
    await fs.writeFile(fileB, 'contenido identico 123', 'utf8')

    // Act
    const hashA = await computeFileSha256(fileA)
    const comparison = await isIdenticalFile(fileA, fileB)

    // Assert
    assert.equal(hashA.length, 64)
    assert.equal(comparison.identical, true)
    assert.equal(comparison.sha256, hashA)
  })

  it('returns identical false quickly when file sizes differ or existing file is missing', async () => {
    // Arrange
    const fileA = path.join(tempDir, 'a.txt')
    const fileB = path.join(tempDir, 'b.txt')
    await fs.writeFile(fileA, 'corto', 'utf8')
    await fs.writeFile(fileB, 'contenido mucho mas largo', 'utf8')

    // Act
    const diffSize = await isIdenticalFile(fileA, fileB)
    const missing = await isIdenticalFile(fileA, path.join(tempDir, 'nope.txt'))

    // Assert
    assert.equal(diffSize.identical, false)
    assert.equal(diffSize.sha256, null)
    assert.equal(missing.identical, false)
  })

  it('detects same-size different-content files and respects maxHashFileSizeBytes', async () => {
    // Arrange
    const fileA = path.join(tempDir, 'a.txt')
    const fileB = path.join(tempDir, 'b.txt')
    await fs.writeFile(fileA, 'AAAA', 'utf8')
    await fs.writeFile(fileB, 'AAAB', 'utf8')

    // Act
    const sameSizeDiffContent = await isIdenticalFile(fileA, fileB)
    const overLimit = await isIdenticalFile(fileA, fileA, { maxHashFileSizeBytes: 2 })

    // Assert
    assert.equal(sameSizeDiffContent.identical, false)
    assert.equal(typeof sameSizeDiffContent.sha256, 'string')
    assert.equal(overLimit.identical, false)
    assert.equal(overLimit.sha256, null)
  })
})
