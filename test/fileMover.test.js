import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { moveFile, resolveUniqueDestinationPath } from '../src/fileMover.js'
import { FileMoveError, PathValidationError } from '../src/errors.js'

describe('fileMover', () => {
  let tempDir
  let sourceDir
  let destDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-mover-test-'))
    sourceDir = path.join(tempDir, 'Downloads')
    destDir = path.join(tempDir, 'Documents', 'Facultad')
    await fs.mkdir(sourceDir, { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('moves a file and creates missing destination directory', async () => {
    // Arrange
    const sourcePath = path.join(sourceDir, 'guia_estudios.pdf')
    await fs.writeFile(sourcePath, 'contenido pdf', 'utf8')

    // Act
    const result = await moveFile({
      sourcePath,
      destinationDir: destDir,
      ruleName: 'Estudios'
    })

    // Assert
    assert.equal(result.moved, true)
    assert.equal(result.renamed, false)
    assert.equal(result.destinationPath, path.join(destDir, 'guia_estudios.pdf'))
    const content = await fs.readFile(result.destinationPath, 'utf8')
    assert.equal(content, 'contenido pdf')
    await assert.rejects(() => fs.access(sourcePath))
  })

  it('renames colliding files with date stamp and incrementing counter without overwriting', async () => {
    // Arrange
    await fs.mkdir(destDir, { recursive: true })
    await fs.writeFile(path.join(destDir, 'parcial.pdf'), 'original', 'utf8')
    await fs.writeFile(path.join(destDir, 'parcial_2026-12-03_1.pdf'), 'segunda', 'utf8')

    const incomingPath = path.join(sourceDir, 'parcial.pdf')
    await fs.writeFile(incomingPath, 'tercera', 'utf8')
    const fixedNow = () => new Date(2026, 11, 3, 10, 0, 0)

    // Act
    const result = await moveFile({
      sourcePath: incomingPath,
      destinationDir: destDir,
      ruleName: 'Estudios',
      now: fixedNow
    })

    // Assert
    assert.equal(result.moved, true)
    assert.equal(result.renamed, true)
    assert.equal(result.destinationPath, path.join(destDir, 'parcial_2026-12-03_2.pdf'))
    assert.equal(await fs.readFile(path.join(destDir, 'parcial.pdf'), 'utf8'), 'original')
    assert.equal(await fs.readFile(result.destinationPath, 'utf8'), 'tercera')
  })

  it('skips move when file is already inside destination directory', async () => {
    // Arrange
    await fs.mkdir(destDir, { recursive: true })
    const existing = path.join(destDir, 'ya_esta.pdf')
    await fs.writeFile(existing, 'data', 'utf8')

    // Act
    const result = await moveFile({
      sourcePath: existing,
      destinationDir: destDir,
      ruleName: 'Estudios'
    })

    // Assert
    assert.equal(result.moved, false)
    assert.equal(result.reason, 'ALREADY_IN_DESTINATION')
  })

  it('throws FileMoveError with SOURCE_NOT_FOUND when source file does not exist', async () => {
    // Arrange
    const missing = path.join(sourceDir, 'inexistente.pdf')

    // Act & Assert
    await assert.rejects(
      () =>
        moveFile({
          sourcePath: missing,
          destinationDir: destDir,
          ruleName: 'Test',
          retryAttempts: 2,
          retryBaseDelayMs: 10
        }),
      (err) => err instanceof FileMoveError && err.code === 'SOURCE_NOT_FOUND'
    )
  })

  it('throws PathValidationError for empty or null-byte paths', async () => {
    await assert.rejects(
      () => moveFile({ sourcePath: '', destinationDir: destDir, ruleName: 'Test' }),
      PathValidationError
    )
    await assert.rejects(
      () => moveFile({ sourcePath: path.join(sourceDir, 'a.pdf'), destinationDir: 'bad\0dir', ruleName: 'Test' }),
      PathValidationError
    )
  })

  it('resolves non-colliding path directly when destination does not exist', async () => {
    // Arrange
    await fs.mkdir(destDir, { recursive: true })

    // Act
    const resolved = await resolveUniqueDestinationPath(destDir, 'nuevo.txt')

    // Assert
    assert.equal(resolved.renamed, false)
    assert.equal(resolved.destinationPath, path.join(destDir, 'nuevo.txt'))
  })

  it('moves and renames file when targetFileName is provided and rejects invalid targetFileName', async () => {
    // Arrange
    const sourcePath = path.join(sourceDir, 'documento (1).pdf')
    await fs.writeFile(sourcePath, 'contenido', 'utf8')

    // Act
    const result = await moveFile({
      sourcePath,
      destinationDir: destDir,
      ruleName: 'IA: Facultad',
      targetFileName: 'Apunte_Algoritmos.pdf'
    })

    // Assert
    assert.equal(result.moved, true)
    assert.equal(result.renamed, true)
    assert.equal(result.destinationPath, path.join(destDir, 'Apunte_Algoritmos.pdf'))
    await assert.rejects(
      () =>
        moveFile({
          sourcePath,
          destinationDir: destDir,
          ruleName: 'Test',
          targetFileName: '..\\evil.pdf'
        }),
      PathValidationError
    )
  })

  it('handles SHA-256 deduplication with move, delete, and different-content rename', async () => {
    // Arrange
    await fs.mkdir(destDir, { recursive: true })
    const existing = path.join(destDir, 'apunte.pdf')
    await fs.writeFile(existing, 'contenido identico', 'utf8')

    // Act 1: identical file with action 'move' -> _Duplicados
    const dupMoveSrc = path.join(sourceDir, 'apunte.pdf')
    await fs.writeFile(dupMoveSrc, 'contenido identico', 'utf8')
    const dupMoveRes = await moveFile({
      sourcePath: dupMoveSrc,
      destinationDir: destDir,
      ruleName: 'Docs',
      baseDir: tempDir,
      deduplication: {
        enabled: true,
        action: 'move',
        duplicatesDir: 'Downloads\\_Duplicados'
      }
    })
    assert.equal(dupMoveRes.moved, true)
    assert.equal(dupMoveRes.duplicate, true)
    assert.equal(dupMoveRes.duplicateAction, 'moved_to_duplicates')
    assert.equal(
      dupMoveRes.destinationPath,
      path.join(tempDir, 'Downloads', '_Duplicados', 'apunte.pdf')
    )

    // Act 2: identical file with action 'delete'
    const dupDelSrc = path.join(sourceDir, 'apunte.pdf')
    await fs.writeFile(dupDelSrc, 'contenido identico', 'utf8')
    const dupDelRes = await moveFile({
      sourcePath: dupDelSrc,
      destinationDir: destDir,
      ruleName: 'Docs',
      baseDir: tempDir,
      deduplication: { enabled: true, action: 'delete' }
    })
    assert.equal(dupDelRes.moved, false)
    assert.equal(dupDelRes.duplicate, true)
    assert.equal(dupDelRes.duplicateAction, 'deleted')
    await assert.rejects(() => fs.access(dupDelSrc))

    // Act 3: different content still renames normally
    const diffSrc = path.join(sourceDir, 'apunte.pdf')
    await fs.writeFile(diffSrc, 'contenido distinto', 'utf8')
    const diffRes = await moveFile({
      sourcePath: diffSrc,
      destinationDir: destDir,
      ruleName: 'Docs',
      baseDir: tempDir,
      deduplication: {
        enabled: true,
        action: 'move',
        duplicatesDir: 'Downloads\\_Duplicados'
      },
      now: () => new Date(2026, 11, 4, 10, 0, 0)
    })
    assert.equal(diffRes.moved, true)
    assert.equal(diffRes.duplicate, false)
    assert.equal(diffRes.renamed, true)
    assert.equal(diffRes.destinationPath, path.join(destDir, 'apunte_2026-12-04_1.pdf'))
  })
})
