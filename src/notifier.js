import { execFile } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { extractErrorInfo } from './errors.js'

const execFileAsync = promisify(execFile)

const TOAST_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
  '$title = [System.Security.SecurityElement]::Escape($env:DAEMON_TOAST_TITLE)',
  '$body = [System.Security.SecurityElement]::Escape($env:DAEMON_TOAST_BODY)',
  '$uri = [System.Security.SecurityElement]::Escape($env:DAEMON_TOAST_FOLDER_URI)',
  "$actions = if ($uri) { \"<actions><action content='Abrir carpeta' activationType='protocol' arguments='$uri'/></actions>\" } else { '' }",
  "$xml = \"<toast><visual><binding template='ToastGeneric'><text>$title</text><text>$body</text></binding></visual>$actions</toast>\"",
  '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$doc.LoadXml($xml)',
  '$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)',
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)"
].join('; ')

/**
 * Converts a directory path into a file:/// URI for Toast protocol activation.
 *
 * @param {string | undefined | null} dirPath
 * @returns {string}
 */
export function buildFolderFileUri(dirPath) {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    return ''
  }
  return pathToFileURL(path.resolve(dirPath)).href
}

/**
 * Creates a Windows 11 native Toast notifier with cooldown throttling and safe env-var arguments.
 *
 * @param {{
 *   getConfig: () => { settings?: { notifications?: {
 *     enabled?: boolean,
 *     onMove?: boolean,
 *     onQuarantine?: boolean,
 *     onError?: boolean,
 *     importantRulesOnly?: ReadonlyArray<string>,
 *     cooldownMs?: number
 *   } } },
 *   logger?: { warn?: (msg: string, ctx?: Record<string, unknown>) => Promise<void> },
 *   execFileFn?: (file: string, args: string[], opts: object) => Promise<unknown>,
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   now?: () => number
 * }} deps
 * @returns {Readonly<{
 *   notifyMove: (details: { fileName: string, ruleName: string, destinationDir: string, duplicate?: boolean }) => Promise<boolean>,
 *   notifyQuarantine: (details: { fileName: string, reasons: ReadonlyArray<string>, quarantineDir: string }) => Promise<boolean>,
 *   notifyError: (details: { fileName?: string, message: string }) => Promise<boolean>,
 *   notifyInfo: (details: { title: string, message: string, folderPath?: string }) => Promise<boolean>
 * }>}
 */
export function createNotifier(deps) {
  const execFn = deps.execFileFn ?? execFileAsync
  const platform = deps.platform ?? process.platform
  const envSource = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())

  let lastMoveToastAt = -Infinity

  function getNotificationSettings() {
    return deps.getConfig()?.settings?.notifications ?? { enabled: false }
  }

  function isAvailable() {
    const cfg = getNotificationSettings()
    return Boolean(cfg.enabled) && platform === 'win32' && envSource.DAEMON_NO_NOTIFY !== '1'
  }

  async function dispatchToast({ title, body, folderPath }) {
    const folderUri = buildFolderFileUri(folderPath)
    try {
      await execFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', TOAST_PS_SCRIPT],
        {
          env: {
            ...envSource,
            DAEMON_TOAST_TITLE: String(title).slice(0, 140),
            DAEMON_TOAST_BODY: String(body).slice(0, 280),
            DAEMON_TOAST_FOLDER_URI: folderUri
          },
          windowsHide: true,
          timeout: 10000
        }
      )
      return true
    } catch (error) {
      const info = extractErrorInfo(error)
      await deps.logger?.warn?.('No se pudo mostrar notificación Toast en Windows', {
        codigo: info.code,
        detalle: info.message
      })
      return false
    }
  }

  async function notifyMove({ fileName, ruleName, destinationDir, duplicate = false }) {
    if (!isAvailable()) {
      return false
    }

    const cfg = getNotificationSettings()
    if (cfg.onMove === false) {
      return false
    }

    const importantOnly = cfg.importantRulesOnly ?? []
    if (importantOnly.length > 0 && !importantOnly.includes(ruleName)) {
      return false
    }

    const cooldownMs = cfg.cooldownMs ?? 3000
    const currentMs = now()
    if (currentMs - lastMoveToastAt < cooldownMs) {
      return false
    }
    lastMoveToastAt = currentMs

    const title = duplicate ? 'Duplicado detectado' : `Organizado: ${ruleName}`
    const body = duplicate
      ? `${fileName} movido a duplicados`
      : `${fileName} → ${path.basename(destinationDir)}`

    return dispatchToast({ title, body, folderPath: destinationDir })
  }

  async function notifyQuarantine({ fileName, reasons, quarantineDir }) {
    if (!isAvailable()) {
      return false
    }

    const cfg = getNotificationSettings()
    if (cfg.onQuarantine === false) {
      return false
    }

    const detail = reasons.length > 0 ? reasons[0] : 'Archivo sospechoso'
    return dispatchToast({
      title: 'Archivo en cuarentena',
      body: `${fileName}: ${detail}`,
      folderPath: quarantineDir
    })
  }

  async function notifyError({ fileName, message }) {
    if (!isAvailable()) {
      return false
    }

    const cfg = getNotificationSettings()
    if (cfg.onError === false) {
      return false
    }

    const prefix = fileName ? `${fileName}: ` : ''
    return dispatchToast({
      title: 'Error en Organizador de Descargas',
      body: `${prefix}${message}`
    })
  }

  async function notifyInfo({ title, message, folderPath }) {
    if (!isAvailable()) {
      return false
    }
    return dispatchToast({ title, body: message, folderPath })
  }

  return Object.freeze({
    notifyMove,
    notifyQuarantine,
    notifyError,
    notifyInfo
  })
}
