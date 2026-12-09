import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { HistoryError, PathValidationError } from '../src/errors.js'
import { createHistoryStore } from '../src/historyStore.js'

describe('historyStore', () => {
  let tempDir
  let historyPath
  let downloadsDir
  let docsDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-history-test-'))
    historyPath = path.join(tempDir, 'logs', 'historial.json')
    downloadsDir = path.join(tempDir, 'Downloads')
    docsDir = path.join(tempDir, 'Documents')
    await fs.mkdir(downloadsDir, { recursive: true })
    await fs.mkdir(docsDir, { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('records movements atomically, enforces maxEntries, and returns newest first', async () => {
    // Arrange
    const store = createHistoryStore({ historyFilePath: historyPath, maxEntries: 2 })

    // Act
    await store.recordMovement({
      sourcePath: path.join(downloadsDir, 'uno.pdf'),
      destinationPath: path.join(docsDir, 'uno.pdf'),
      ruleName: 'Docs'
    })
    await store.recordMovement({
      sourcePath: path.join(downloadsDir, 'dos.pdf'),
      destinationPath: path.join(docsDir, 'dos.pdf'),
      ruleName: 'Docs'
    })
    await store.recordMovement({
      sourcePath: path.join(downloadsDir, 'tres.pdf'),
      destinationPath: path.join(docsDir, 'tres.pdf'),
      ruleName: 'Docs'
    })
    const recent = await store.getRecent(10)

    // Assert
    assert.equal(recent.length, 2)
    assert.equal(path.basename(recent[0].destinationPath), 'tres.pdf')
    assert.equal(path.basename(recent[1].destinationPath), 'dos.pdf')
  })

  it('undoes single movement and full batch movements back to original source paths', async () => {
    // Arrange
    const store = createHistoryStore({ historyFilePath: historyPath })
    const destA = path.join(docsDir, 'a.pdf')
    const destB = path.join(docsDir, 'b.pdf')
    const destC = path.join(docsDir, 'c.pdf')
    await fs.writeFile(destA, 'A', 'utf8')
    await fs.writeFile(destB, 'B', 'utf8')
    await fs.writeFile(destC, 'C', 'utf8')

    await store.recordMovement({
      sourcePath: path.join(downloadsDir, 'a.pdf'),
      destinationPath: destA,
      ruleName: 'Docs',
      batchId: 'batch-1'
    })
    await store.recordMovement({
      sourcePath: path.join(downloadsDir, 'b.pdf'),
      destinationPath: destB,
      ruleName: 'Docs',
      batchId: 'batch-2'
    })
    await store.recordMovement({
      sourcePath: path.join(downloadsDir, 'c.pdf'),
      destinationPath: destC,
      ruleName: 'Docs',
      batchId: 'batch-2'
    })

    // Act: undo latest batch (batch-2: b.pdf and c.pdf)
    const batchUndo = await store.undoLast({ batch: true })
    // Act: undo remaining single movement (a.pdf)
    const singleUndo = await store.undoLast({ count: 1 })

    // Assert
    assert.equal(batchUndo.undoneCount, 2)
    assert.equal(singleUndo.undoneCount, 1)
    await fs.access(path.join(downloadsDir, 'a.pdf'))
    await fs.access(path.join(downloadsDir, 'b.pdf'))
    await fs.access(path.join(downloadsDir, 'c.pdf'))
  })

  it('absorbs missing destination files during undo and validates malformed history files', async () => {
    // Arrange
    const store = createHistoryStore({ historyFilePath: historyPath })
    await store.recordMovement({
      sourcePath: path.join(downloadsDir, 'missing.pdf'),
      destinationPath: path.join(docsDir, 'missing.pdf'),
      ruleName: 'Docs'
    })

    // Act
    const undoRes = await store.undoLast({ count: 1 })
    assert.equal(undoRes.undoneCount, 0)
    assert.equal(undoRes.errors.length, 1)

    await fs.writeFile(historyPath, '{bad json', 'utf8')
    await assert.rejects(() => store.getRecent(), HistoryError)
    assert.throws(() => createHistoryStore({ historyFilePath: '' }), PathValidationError)
  })
})
