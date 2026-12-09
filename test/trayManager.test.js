import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTrayManager, parseTrayActionLine } from '../src/trayManager.js'

/**
 * Creates a mocked child process with controllable stdin/stdout/stderr streams.
 */
function createMockChildProcess() {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.exitCode = 0
    child.emit('exit', 0)
  }
  return child
}

describe('trayManager', () => {
  it('parses valid tray action JSON lines and ignores malformed ones', () => {
    // Arrange & Act & Assert
    assert.deepEqual(parseTrayActionLine('{"action":"toggle_pause"}'), {
      action: 'toggle_pause',
      path: undefined
    })
    assert.deepEqual(
      parseTrayActionLine('{"action":"open_folder","path":"C:\\\\Downloads"}'),
      { action: 'open_folder', path: 'C:\\Downloads' }
    )
    assert.equal(parseTrayActionLine('not json'), null)
    assert.equal(parseTrayActionLine('{"missing":"action"}'), null)
    assert.equal(parseTrayActionLine('   '), null)
  })

  it('spawns tray host, dispatches stdout actions, sends state updates, and shuts down cleanly', async () => {
    // Arrange
    const mockChild = createMockChildProcess()
    const stdinWrites = []
    mockChild.stdin.on('data', (chunk) => stdinWrites.push(chunk.toString('utf8')))

    const dispatched = []
    const tray = createTrayManager({
      scriptPath: 'scripts/tray-icon.ps1',
      platform: 'win32',
      spawnFn: () => mockChild,
      handlers: {
        toggle_pause: () => dispatched.push('toggle_pause'),
        open_folder: (payload) => dispatched.push(`open_folder:${payload.path}`)
      }
    })

    // Act
    const started = tray.start()
    assert.equal(started, true)
    assert.equal(tray.isRunning(), true)

    tray.updateState({
      paused: true,
      recent: [{ label: 'a.pdf → Docs', folder: 'C:\\Docs' }]
    })

    mockChild.stdout.write('{"action":"toggle_pause"}\n')
    mockChild.stdout.write('{"action":"open_folder","path":"C:\\\\Docs"}\n')
    await new Promise((resolve) => setTimeout(resolve, 30))

    mockChild.stdin.on('finish', () => {
      mockChild.exitCode = 0
      mockChild.emit('exit', 0)
    })
    await tray.stop()

    // Assert
    assert.deepEqual(dispatched, ['toggle_pause', 'open_folder:C:\\Docs'])
    const combinedStdin = stdinWrites.join('')
    assert.match(combinedStdin, /"type":"state"/)
    assert.match(combinedStdin, /"paused":true/)
    assert.match(combinedStdin, /"type":"shutdown"/)
    assert.equal(tray.isRunning(), false)
  })
})
