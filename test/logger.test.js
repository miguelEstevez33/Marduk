import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { createLogger } from '../src/logger.js'
import { PathValidationError } from '../src/errors.js'

describe('logger', () => {
  let tempDir
  let logPath

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-logger-test-'))
    logPath = path.join(tempDir, 'logs', 'movimientos.log')
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('writes formatted movement and error entries cleanly', async () => {
    // Arrange
    const fixedDate = new Date(2026, 11, 3, 9, 15, 30)
    const logger = createLogger({ logFilePath: logPath, now: () => fixedDate })

    // Act
    await logger.logMovement({
      sourcePath: 'C:\\Downloads\\parcial.pdf',
      destinationPath: 'C:\\Documents\\Facultad\\parcial.pdf',
      ruleName: 'Estudios',
      renamed: false
    })
    await logger.error('Permiso denegado', { codigo: 'EPERM', archivo: 'locked.exe' })
    await logger.flush()

    // Assert
    const content = await fs.readFile(logPath, 'utf8')
    const lines = content.trim().split('\n')
    assert.equal(lines.length, 2)
    assert.match(lines[0], /^\[2026-12-03 09:15:30\] \[INFO\] Archivo organizado \|/)
    assert.match(lines[0], /regla="Estudios"/)
    assert.match(lines[1], /^\[2026-12-03 09:15:30\] \[ERROR\] Permiso denegado \|/)
  })

  it('rotates log files when exceeding maxSizeBytes and respects maxFiles', async () => {
    // Arrange
    const logger = createLogger({
      logFilePath: logPath,
      maxSizeBytes: 90,
      maxFiles: 2
    })
    const longPadding = 'x'.repeat(80)

    // Act
    await logger.info(`Primer evento ${longPadding}`)
    await logger.info(`Segundo evento ${longPadding}`)
    await logger.info(`Tercer evento ${longPadding}`)
    await logger.info(`Cuarto evento ${longPadding}`)
    await logger.flush()

    // Assert
    const entries = await fs.readdir(path.dirname(logPath))
    assert.equal(entries.includes('movimientos.log'), true)
    assert.equal(entries.includes('movimientos.log.1'), true)
    assert.equal(entries.includes('movimientos.log.2'), true)
    assert.equal(entries.includes('movimientos.log.3'), false)
  })

  it('throws PathValidationError when logFilePath is invalid', () => {
    assert.throws(() => createLogger({ logFilePath: '' }), PathValidationError)
    assert.throws(() => createLogger({ logFilePath: 'logs\0bad.log' }), PathValidationError)
  })
})
