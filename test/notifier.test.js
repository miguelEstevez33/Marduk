import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildFolderFileUri, createNotifier } from '../src/notifier.js'

describe('notifier', () => {
  it('builds valid file:/// URI for folder paths', () => {
    // Arrange & Act & Assert
    assert.equal(buildFolderFileUri(''), '')
    assert.match(buildFolderFileUri('C:\\Users\\Test\\Downloads'), /^file:\/\/\/C:\/Users\/Test\/Downloads/i)
  })

  it('dispatches Windows Toast with env vars and respects cooldown and importantRulesOnly', async () => {
    // Arrange
    const calls = []
    let currentTime = 10_000
    const notifier = createNotifier({
      platform: 'win32',
      env: {},
      now: () => currentTime,
      getConfig: () => ({
        settings: {
          notifications: {
            enabled: true,
            onMove: true,
            onQuarantine: true,
            onError: true,
            importantRulesOnly: ['Facturas'],
            cooldownMs: 3000
          }
        }
      }),
      execFileFn: async (_file, _args, opts) => {
        calls.push(opts.env)
      }
    })

    // Act
    const ignoredRule = await notifier.notifyMove({
      fileName: 'foto.jpg',
      ruleName: 'Imágenes',
      destinationDir: 'C:\\Users\\Test\\Imagenes'
    })
    const firstAllowed = await notifier.notifyMove({
      fileName: 'factura.pdf',
      ruleName: 'Facturas',
      destinationDir: 'C:\\Users\\Test\\Facturas'
    })
    currentTime += 1000
    const throttled = await notifier.notifyMove({
      fileName: 'factura2.pdf',
      ruleName: 'Facturas',
      destinationDir: 'C:\\Users\\Test\\Facturas'
    })
    // Quarantine should NEVER be throttled by move cooldown
    const quarantine = await notifier.notifyQuarantine({
      fileName: 'virus.pdf.exe',
      reasons: ['Doble extension sospechosa (.pdf.exe)'],
      quarantineDir: 'C:\\Users\\Test\\Downloads\\_Cuarentena'
    })

    // Assert
    assert.equal(ignoredRule, false)
    assert.equal(firstAllowed, true)
    assert.equal(throttled, false)
    assert.equal(quarantine, true)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].DAEMON_TOAST_TITLE, 'Organizado: Facturas')
    assert.equal(calls[1].DAEMON_TOAST_TITLE, 'Archivo en cuarentena')
  })

  it('skips notifications on non-win32 or when disabled, and absorbs PowerShell errors', async () => {
    // Arrange
    const warnings = []
    const nonWinNotifier = createNotifier({
      platform: 'linux',
      env: {},
      getConfig: () => ({ settings: { notifications: { enabled: true } } }),
      execFileFn: async () => {
        throw new Error('Should not run')
      }
    })

    const failingNotifier = createNotifier({
      platform: 'win32',
      env: {},
      getConfig: () => ({ settings: { notifications: { enabled: true, onError: true } } }),
      logger: {
        warn: async (msg) => warnings.push(msg)
      },
      execFileFn: async () => {
        throw new Error('Toast subsystem unavailable')
      }
    })

    // Act & Assert
    assert.equal(
      await nonWinNotifier.notifyInfo({ title: 'Hi', message: 'Test' }),
      false
    )
    assert.equal(
      await failingNotifier.notifyError({ fileName: 'a.pdf', message: 'EPERM' }),
      false
    )
    assert.equal(warnings.length, 1)
  })
})
