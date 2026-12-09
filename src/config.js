import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { ConfigValidationError, PathValidationError, extractErrorInfo } from './errors.js'
import { assertNonEmptySafeString, resolveSafePath } from './pathUtils.js'
import { findUnsupportedPlaceholders, hasMalformedPlaceholders } from './templateResolver.js'

export { resolveSafePath } from './pathUtils.js'

const EXTENSION_REGEX = /^\.[a-z0-9]+$/i
const MAX_REGEX_LENGTH = 256
const NESTED_QUANTIFIER_REGEX = /(\+|\*|\{\d+,?\d*\})\s*\)[\+\*\{]/
const ENV_VAR_NAME_REGEX = /^[A-Z_][A-Z0-9_]*$/

const extensionSchema = z
  .string()
  .trim()
  .regex(EXTENSION_REGEX, 'Extension must start with "." followed by alphanumeric characters')
  .transform((value) => value.toLowerCase())

const safeRelativePathSchema = z
  .string()
  .trim()
  .min(1, 'Path cannot be empty')
  .refine((value) => !value.includes('\0'), 'Path cannot contain null bytes')
  .refine((value) => !path.isAbsolute(value) && !path.win32.isAbsolute(value), 'Destination must be relative to base directory')
  .refine(
    (value) => !value.split(/[\\/]+/).includes('..'),
    'Path traversal ("..") is not allowed'
  )

const destinationTemplateSchema = safeRelativePathSchema
  .refine(
    (value) => !hasMalformedPlaceholders(value),
    'Destination template contains malformed placeholders'
  )
  .refine(
    (value) => findUnsupportedPlaceholders(value).length === 0,
    'Destination template contains unsupported placeholders'
  )

const safeRegexSchema = z
  .string()
  .trim()
  .min(1, 'Regex pattern cannot be empty')
  .max(MAX_REGEX_LENGTH, `Regex pattern cannot exceed ${MAX_REGEX_LENGTH} characters`)
  .refine(
    (value) => !NESTED_QUANTIFIER_REGEX.test(value),
    'Regex pattern contains unsafe nested quantifiers'
  )
  .refine((value) => {
    try {
      new RegExp(value, 'u')
      return true
    } catch {
      return false
    }
  }, 'Invalid regular expression pattern')

const httpUrlSchema = z
  .string()
  .trim()
  .url('Endpoint must be a valid URL')
  .refine((value) => {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  }, 'Endpoint must use http or https protocol')

const contentInspectionSchema = z.object({
  enabled: z.boolean().default(true),
  pdfMaxPages: z.number().int().min(1).max(50).default(3),
  maxFileSizeBytes: z.number().int().min(1024).max(104857600).default(15728640),
  maxTextChars: z.number().int().min(100).max(100000).default(8000),
  textExtensions: z.array(extensionSchema).default(['.txt', '.md', '.csv', '.log'])
})

const aiDestinationSchema = z.object({
  name: z.string().trim().min(1, 'AI destination name is required'),
  destination: destinationTemplateSchema,
  description: z.string().trim().min(1).max(300)
})

const aiFallbackSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(['ollama', 'gemini']).default('ollama'),
  model: z.string().trim().min(1).default('llama3.2:3b'),
  endpoint: httpUrlSchema.optional(),
  apiKeyEnvVar: z
    .string()
    .trim()
    .regex(ENV_VAR_NAME_REGEX, 'apiKeyEnvVar must be a valid environment variable name')
    .default('GEMINI_API_KEY'),
  timeoutMs: z.number().int().min(500).max(60000).default(8000),
  allowRename: z.boolean().default(false),
  destinations: z.array(aiDestinationSchema).default([])
})

const deduplicationSchema = z.object({
  enabled: z.boolean().default(false),
  action: z.enum(['move', 'delete', 'rename']).default('move'),
  duplicatesDir: safeRelativePathSchema.default('Downloads\\_Duplicados'),
  maxHashFileSizeBytes: z.number().int().min(1024).max(4294967296).default(268435456)
})

const ttlPolicyEntrySchema = z.object({
  name: z.string().trim().min(1, 'TTL policy name is required'),
  directory: safeRelativePathSchema,
  extensions: z.array(extensionSchema).default([]),
  maxAgeDays: z.number().min(0.001).max(3650),
  action: z.enum(['recycle', 'delete']).default('recycle')
})

const ttlPoliciesSchema = z.object({
  enabled: z.boolean().default(false),
  intervalMinutes: z.number().int().min(1).max(10080).default(60),
  policies: z.array(ttlPolicyEntrySchema).default([])
})

const historySchema = z.object({
  enabled: z.boolean().default(true),
  file: safeRelativePathSchema.default('logs/historial.json'),
  maxEntries: z.number().int().min(10).max(5000).default(200)
})

const notificationsSchema = z.object({
  enabled: z.boolean().default(false),
  onMove: z.boolean().default(true),
  onQuarantine: z.boolean().default(true),
  onError: z.boolean().default(true),
  importantRulesOnly: z.array(z.string().trim().min(1)).default([]),
  cooldownMs: z.number().int().min(0).max(60000).default(3000)
})

const traySchema = z.object({
  enabled: z.boolean().default(false)
})

const virusTotalSchema = z.object({
  enabled: z.boolean().default(false),
  apiKeyEnvVar: z
    .string()
    .trim()
    .regex(ENV_VAR_NAME_REGEX, 'apiKeyEnvVar must be a valid environment variable name')
    .default('VIRUSTOTAL_API_KEY'),
  timeoutMs: z.number().int().min(500).max(60000).default(8000),
  maliciousThreshold: z.number().int().min(1).max(100).default(1),
  scanExtensions: z
    .array(extensionSchema)
    .default(['.exe', '.msi', '.dll', '.bat', '.cmd', '.ps1', '.vbs', '.scr', '.hta', '.jar', '.zip']),
  maxFileSizeBytes: z.number().int().min(1024).max(1073741824).default(268435456)
})

const securitySchema = z.object({
  quarantineEnabled: z.boolean().default(false),
  quarantineDir: safeRelativePathSchema.default('Downloads\\_Cuarentena'),
  riskyExtensions: z
    .array(extensionSchema)
    .default(['.bat', '.cmd', '.ps1', '.vbs', '.scr', '.hta', '.com']),
  doubleExtensionCheck: z.boolean().default(true),
  virusTotal: virusTotalSchema.default({})
})

const imageConversionSchema = z.object({
  enabled: z.boolean().default(false),
  sourceExtensions: z.array(extensionSchema).min(1).default(['.webp']),
  targetFormat: z.enum(['png', 'jpg']).default('png'),
  quality: z.number().int().min(1).max(100).default(92),
  deleteOriginal: z.boolean().default(true),
  maxFileSizeBytes: z.number().int().min(1024).max(104857600).default(52428800)
})

const settingsSchema = z.object({
  watchDir: safeRelativePathSchema.default('Downloads'),
  watchDirs: z.array(safeRelativePathSchema).min(1).optional(),
  ignoreInitial: z.boolean().default(true),
  stabilityThresholdMs: z.number().int().min(100).max(60000).default(2000),
  pollIntervalMs: z.number().int().min(50).max(10000).default(250),
  ignoredExtensions: z.array(extensionSchema).default(['.crdownload', '.part', '.tmp', '.opdownload']),
  ignoredFiles: z
    .array(z.string().trim().min(1))
    .default(['desktop.ini', 'thumbs.db'])
    .transform((items) => items.map((item) => item.toLowerCase())),
  logFile: safeRelativePathSchema.default('logs/movimientos.log'),
  maxLogSizeBytes: z.number().int().min(1024).max(104857600).default(5242880),
  maxLogFiles: z.number().int().min(1).max(50).default(5),
  moveRetryAttempts: z.number().int().min(1).max(20).default(4),
  moveRetryBaseDelayMs: z.number().int().min(50).max(10000).default(500),
  contentInspection: contentInspectionSchema.default({}),
  aiFallback: aiFallbackSchema.default({}),
  deduplication: deduplicationSchema.default({}),
  ttlPolicies: ttlPoliciesSchema.default({}),
  history: historySchema.default({}),
  notifications: notificationsSchema.default({}),
  tray: traySchema.default({}),
  security: securitySchema.default({}),
  imageConversion: imageConversionSchema.default({})
})

const ruleSchema = z.object({
  name: z.string().trim().min(1, 'Rule name is required'),
  destination: destinationTemplateSchema,
  sourceDirs: z.array(safeRelativePathSchema).default([]),
  extensions: z.array(extensionSchema).min(1, 'Each rule requires at least one extension'),
  keywords: z.array(z.string().trim().min(1)).default([]),
  excludeKeywords: z.array(z.string().trim().min(1)).default([]),
  regex: z.array(safeRegexSchema).default([]),
  contentKeywords: z.array(z.string().trim().min(1)).default([]),
  contentRegex: z.array(safeRegexSchema).default([]),
  excludeContentKeywords: z.array(z.string().trim().min(1)).default([]),
  matchMode: z.enum(['any', 'all']).default('any'),
  caseSensitive: z.boolean().default(false)
})

const rulesFileSchema = z.object({
  settings: settingsSchema.default({}),
  rules: z.array(ruleSchema).min(1, 'At least one classification rule is required')
})

/**
 * Recursively freezes an object graph to prevent accidental mutation.
 *
 * @template T
 * @param {T} target
 * @returns {Readonly<T>}
 */
function deepFreeze(target) {
  if (target === null || typeof target !== 'object') {
    return target
  }

  Object.freeze(target)
  for (const value of Object.values(target)) {
    deepFreeze(value)
  }
  return target
}

/**
 * Resolves and validates an explicit watch directory override if provided.
 *
 * @param {string} baseDir
 * @param {string} defaultWatchRel
 * @param {string | undefined} watchDirOverride
 * @returns {string}
 */
function resolveWatchDir(baseDir, defaultWatchRel, watchDirOverride) {
  if (!watchDirOverride) {
    return resolveSafePath(baseDir, defaultWatchRel)
  }

  if (watchDirOverride.includes('\0')) {
    throw new PathValidationError('WATCH_DIR cannot contain null bytes')
  }

  return path.resolve(watchDirOverride)
}

/**
 * Resolves deduplicated absolute watch directories, honoring WATCH_DIR override when present.
 *
 * @param {string} baseDir
 * @param {{ watchDir: string, watchDirs?: ReadonlyArray<string> }} settings
 * @param {string | undefined} watchDirOverride
 * @returns {string[]}
 */
function resolveWatchDirs(baseDir, settings, watchDirOverride) {
  if (watchDirOverride) {
    return [resolveWatchDir(baseDir, settings.watchDir, watchDirOverride)]
  }

  const rawList = settings.watchDirs && settings.watchDirs.length > 0
    ? settings.watchDirs
    : [settings.watchDir]

  const seen = new Set()
  const resolved = []
  for (const relDir of rawList) {
    const absDir = resolveSafePath(baseDir, relDir)
    const key = absDir.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      resolved.push(absDir)
    }
  }
  return resolved
}

/**
 * Validates raw configuration data against the Zod schema and returns an immutable config.
 *
 * @param {unknown} rawData
 * @param {{ baseDir?: string, watchDirOverride?: string }} [options]
 * @returns {Readonly<{ baseDir: string, watchDir: string, watchDirs: ReadonlyArray<string>, settings: object, rules: ReadonlyArray<object> }>}
 */
export function parseRulesConfig(rawData, options = {}) {
  const result = rulesFileSchema.safeParse(rawData)
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message
    }))
    throw new ConfigValidationError('Invalid rules.json configuration', details)
  }

  const baseDir = path.resolve(
    options.baseDir ?? process.env.DAEMON_BASE_DIR ?? os.homedir()
  )
  const watchOverride = options.watchDirOverride ?? process.env.WATCH_DIR
  const watchDirs = resolveWatchDirs(baseDir, result.data.settings, watchOverride)

  // Validate all rule, AI, security, deduplication, and TTL paths eagerly so bad paths fail fast.
  const validateTemplateDestination = (destination) => {
    const samplePath = destination.replace(/\{[^{}]+\}/g, 'sample')
    resolveSafePath(baseDir, samplePath)
  }

  resolveSafePath(baseDir, result.data.settings.deduplication.duplicatesDir)
  resolveSafePath(baseDir, result.data.settings.security.quarantineDir)

  for (const policy of result.data.settings.ttlPolicies.policies) {
    resolveSafePath(baseDir, policy.directory)
  }

  for (const rule of result.data.rules) {
    validateTemplateDestination(rule.destination)
    for (const srcDir of rule.sourceDirs) {
      resolveSafePath(baseDir, srcDir)
    }
  }
  for (const aiDest of result.data.settings.aiFallback.destinations) {
    validateTemplateDestination(aiDest.destination)
  }

  return deepFreeze({
    baseDir,
    watchDir: watchDirs[0],
    watchDirs,
    settings: result.data.settings,
    rules: result.data.rules
  })
}

/**
 * Reads, parses, and validates rules.json from disk.
 *
 * @param {string} rulesFilePath
 * @param {{ baseDir?: string, watchDirOverride?: string }} [options]
 * @returns {Promise<Readonly<{ baseDir: string, watchDir: string, settings: object, rules: ReadonlyArray<object> }>>}
 */
export async function loadConfig(rulesFilePath, options = {}) {
  if (typeof rulesFilePath !== 'string' || rulesFilePath.trim().length === 0 || rulesFilePath.includes('\0')) {
    throw new PathValidationError('rules.json path is invalid', { rulesFilePath })
  }

  let content
  try {
    content = await fs.readFile(path.resolve(rulesFilePath), 'utf8')
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new ConfigValidationError(`Failed to read rules file: ${info.message}`, {
      rulesFilePath,
      code: info.code
    })
  }

  let parsed
  try {
    parsed = JSON.parse(content)
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new ConfigValidationError(`Invalid JSON in rules file: ${info.message}`, {
      rulesFilePath
    })
  }

  return parseRulesConfig(parsed, options)
}
