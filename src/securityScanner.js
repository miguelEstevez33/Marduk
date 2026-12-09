import fs from 'node:fs/promises'
import path from 'node:path'
import { computeFileSha256 } from './duplicateDetector.js'
import { SecurityScanError, extractErrorInfo } from './errors.js'
import { resolveSafePath } from './pathUtils.js'

export const DOCUMENT_BAIT_EXTENSIONS = Object.freeze([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.txt',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.mp4',
  '.mkv',
  '.avi',
  '.mov',
  '.mp3',
  '.zip',
  '.rar',
  '.7z'
])

export const DISGUISE_EXEC_EXTENSIONS = Object.freeze([
  '.exe',
  '.msi',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.js',
  '.scr',
  '.com',
  '.hta',
  '.pif'
])

const BAIT_EXT_SET = new Set(DOCUMENT_BAIT_EXTENSIONS)
const EXEC_EXT_SET = new Set(DISGUISE_EXEC_EXTENSIONS)
const VIRUSTOTAL_API_BASE = 'https://www.virustotal.com/api/v3/files'

/**
 * Detects disguised double extensions such as "factura.pdf.exe".
 *
 * @param {string} fileName
 * @returns {Readonly<{ detected: boolean, baitExtension?: string, finalExtension?: string }>}
 */
export function detectDoubleExtension(fileName) {
  if (typeof fileName !== 'string' || fileName.trim().length === 0) {
    return Object.freeze({ detected: false })
  }

  const baseName = path.basename(fileName)
  const parts = baseName.split('.')
  if (parts.length < 3 || parts[0].length === 0) {
    return Object.freeze({ detected: false })
  }

  const finalExt = `.${parts[parts.length - 1].toLowerCase()}`
  const baitExt = `.${parts[parts.length - 2].toLowerCase()}`

  if (BAIT_EXT_SET.has(baitExt) && EXEC_EXT_SET.has(finalExt)) {
    return Object.freeze({
      detected: true,
      baitExtension: baitExt,
      finalExtension: finalExt
    })
  }

  return Object.freeze({ detected: false })
}

/**
 * Reads the NTFS Zone.Identifier Alternate Data Stream if available on Windows.
 *
 * @param {string} filePath
 * @returns {Promise<Readonly<{ zoneId: number | null, fromInternet: boolean }>>}
 */
export async function readZoneIdentifier(filePath) {
  try {
    const content = await fs.readFile(`${filePath}:Zone.Identifier`, 'utf8')
    const match = content.match(/ZoneId\s*=\s*(\d+)/i)
    if (!match) {
      return Object.freeze({ zoneId: null, fromInternet: false })
    }
    const zoneId = Number.parseInt(match[1], 10)
    return Object.freeze({
      zoneId: Number.isNaN(zoneId) ? null : zoneId,
      fromInternet: !Number.isNaN(zoneId) && zoneId >= 3
    })
  } catch {
    return Object.freeze({ zoneId: null, fromInternet: false })
  }
}

/**
 * Queries VirusTotal v3 by SHA-256 hash without uploading the file.
 *
 * @param {string} sha256
 * @param {{ apiKeyEnvVar: string, timeoutMs: number, maliciousThreshold: number }} vtConfig
 * @param {{ fetchFn?: typeof globalThis.fetch, env?: Record<string, string | undefined> }} [deps]
 * @returns {Promise<Readonly<{ found: boolean, malicious: number, suspicious: number, flagged: boolean }>>}
 */
export async function lookupVirusTotalHash(sha256, vtConfig, deps = {}) {
  const env = deps.env ?? process.env
  const apiKey = env?.[vtConfig.apiKeyEnvVar]
  if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
    throw new SecurityScanError(
      `Missing VirusTotal API key in environment variable "${vtConfig.apiKeyEnvVar}"`,
      { envVar: vtConfig.apiKeyEnvVar }
    )
  }

  const fetchFn = deps.fetchFn ?? globalThis.fetch
  const url = `${VIRUSTOTAL_API_BASE}/${encodeURIComponent(sha256)}`

  let response
  try {
    response = await fetchFn(url, {
      method: 'GET',
      headers: {
        'x-apikey': apiKey.trim()
      },
      signal: AbortSignal.timeout(vtConfig.timeoutMs)
    })
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new SecurityScanError(`VirusTotal request failed: ${info.message}`, {
      code: info.code
    })
  }

  if (response.status === 404) {
    return Object.freeze({ found: false, malicious: 0, suspicious: 0, flagged: false })
  }

  if (!response.ok) {
    throw new SecurityScanError(`VirusTotal returned HTTP ${response.status}`, {
      status: response.status
    })
  }

  const payload = await response.json()
  const stats = payload?.data?.attributes?.last_analysis_stats ?? {}
  const malicious = Number(stats.malicious ?? 0)
  const suspicious = Number(stats.suspicious ?? 0)
  const threshold = vtConfig.maliciousThreshold ?? 1

  return Object.freeze({
    found: true,
    malicious,
    suspicious,
    flagged: malicious >= threshold
  })
}

/**
 * Runs optional VirusTotal hash lookup on a file, absorbing network/config errors cleanly.
 *
 * @param {string} filePath
 * @param {string} ext
 * @param {object} vtConfig
 * @param {object} deps
 * @returns {Promise<{ sha256: string | null, reason: string | null }>}
 */
async function runVirusTotalCheck(filePath, ext, vtConfig, deps) {
  if (!vtConfig?.enabled || !(vtConfig.scanExtensions ?? []).includes(ext)) {
    return { sha256: null, reason: null }
  }

  try {
    const stats = await fs.stat(filePath)
    if (stats.size > vtConfig.maxFileSizeBytes) {
      return { sha256: null, reason: null }
    }

    const hashFn = deps.computeHashFn ?? computeFileSha256
    const sha256 = await hashFn(filePath)
    const vtResult = await lookupVirusTotalHash(sha256, vtConfig, {
      fetchFn: deps.fetchFn,
      env: deps.env
    })

    return {
      sha256,
      reason: vtResult.flagged
        ? `VirusTotal detecto ${vtResult.malicious} motores maliciosos`
        : null
    }
  } catch (error) {
    const info = extractErrorInfo(error)
    await deps.logger?.warn?.('No se pudo completar escaneo VirusTotal; se continua sin bloquear', {
      archivo: filePath,
      codigo: info.code,
      detalle: info.message
    })
    return { sha256: null, reason: null }
  }
}

/**
 * Runs local quarantine heuristics and optional VirusTotal hash lookup on a file.
 *
 * @param {string} filePath
 * @param {{
 *   quarantineEnabled?: boolean,
 *   quarantineDir?: string,
 *   riskyExtensions?: ReadonlyArray<string>,
 *   doubleExtensionCheck?: boolean,
 *   virusTotal?: {
 *     enabled?: boolean,
 *     apiKeyEnvVar: string,
 *     timeoutMs: number,
 *     maliciousThreshold: number,
 *     scanExtensions: ReadonlyArray<string>,
 *     maxFileSizeBytes: number
 *   }
 * }} securityConfig
 * @param {string} baseDir
 * @param {{
 *   logger?: { warn?: (msg: string, ctx?: Record<string, unknown>) => Promise<void> },
 *   fetchFn?: typeof globalThis.fetch,
 *   env?: Record<string, string | undefined>,
 *   computeHashFn?: typeof computeFileSha256,
 *   readZoneFn?: typeof readZoneIdentifier
 * }} [deps]
 * @returns {Promise<Readonly<{
 *   action: 'allow' | 'quarantine',
 *   reasons: ReadonlyArray<string>,
 *   sha256: string | null,
 *   quarantineDir: string | null,
 *   fromInternet: boolean
 * }>>}
 */
export async function inspectFileSecurity(filePath, securityConfig, baseDir, deps = {}) {
  const quarantineEnabled = Boolean(securityConfig?.quarantineEnabled)
  const vtEnabled = Boolean(securityConfig?.virusTotal?.enabled)

  if (!quarantineEnabled && !vtEnabled) {
    return Object.freeze({
      action: 'allow',
      reasons: Object.freeze([]),
      sha256: null,
      quarantineDir: null,
      fromInternet: false
    })
  }

  const quarantineDir = securityConfig.quarantineDir
    ? resolveSafePath(baseDir, securityConfig.quarantineDir)
    : null

  if (quarantineDir && path.dirname(path.resolve(filePath)).toLowerCase() === quarantineDir.toLowerCase()) {
    return Object.freeze({
      action: 'allow',
      reasons: Object.freeze([]),
      sha256: null,
      quarantineDir: null,
      fromInternet: false
    })
  }

  const fileName = path.basename(filePath)
  const ext = path.extname(fileName).toLowerCase()
  const reasons = []
  let sha256 = null

  if (quarantineEnabled && securityConfig.doubleExtensionCheck !== false) {
    const doubleExt = detectDoubleExtension(fileName)
    if (doubleExt.detected) {
      reasons.push(`Doble extension sospechosa (${doubleExt.baitExtension}${doubleExt.finalExtension})`)
    }
  }

  if (quarantineEnabled && (securityConfig.riskyExtensions ?? []).includes(ext)) {
    reasons.push(`Extension riesgosa (${ext})`)
  }

  const vtCheck = await runVirusTotalCheck(filePath, ext, securityConfig.virusTotal, deps)
  sha256 = vtCheck.sha256
  if (vtCheck.reason) {
    reasons.push(vtCheck.reason)
  }

  if (reasons.length > 0 && quarantineDir) {
    const zoneFn = deps.readZoneFn ?? readZoneIdentifier
    const zoneInfo = await zoneFn(filePath)
    return Object.freeze({
      action: 'quarantine',
      reasons: Object.freeze(reasons),
      sha256,
      quarantineDir,
      fromInternet: zoneInfo.fromInternet
    })
  }

  return Object.freeze({
    action: 'allow',
    reasons: Object.freeze([]),
    sha256,
    quarantineDir: null,
    fromInternet: false
  })
}
