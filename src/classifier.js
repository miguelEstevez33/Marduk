import path from 'node:path'
import { classifyWithAi } from './aiClassifier.js'
import { extractErrorInfo } from './errors.js'
import { extractTemplateMetadata, extractTextContent } from './metadataExtractor.js'
import { assertNonEmptySafeString, resolveSafePath } from './pathUtils.js'
import {
  getTemplatePlaceholders,
  hasTemplatePlaceholders,
  renderDestinationTemplate
} from './templateResolver.js'

/**
 * Normalizes text for keyword and regex matching (strips accents and lowercases when case-insensitive).
 *
 * @param {string} value
 * @param {boolean} [caseSensitive=false]
 * @returns {string}
 */
export function normalizeText(value, caseSensitive = false) {
  if (caseSensitive) {
    return value
  }
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

/**
 * Determines whether a file should be ignored based on temporary extensions or exact file names.
 *
 * @param {string} filePath
 * @param {ReadonlyArray<string>} ignoredExtensions
 * @param {ReadonlyArray<string>} ignoredFiles
 * @returns {boolean}
 */
export function isIgnoredFile(filePath, ignoredExtensions = [], ignoredFiles = []) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return true
  }

  const baseName = path.basename(filePath).toLowerCase()
  if (ignoredFiles.includes(baseName)) {
    return true
  }

  const extension = path.extname(baseName).toLowerCase()
  return extension.length > 0 && ignoredExtensions.includes(extension)
}

/**
 * Compiles a validated rule regex string without stateful flags.
 *
 * @param {string} pattern
 * @param {boolean} caseSensitive
 * @returns {RegExp}
 */
function compileRuleRegex(pattern, caseSensitive) {
  return new RegExp(pattern, caseSensitive ? 'u' : 'iu')
}

/**
 * Checks whether any keyword from list appears in normalizedTarget.
 *
 * @param {string} normalizedTarget
 * @param {ReadonlyArray<string>} keywords
 * @param {boolean} caseSensitive
 * @returns {boolean}
 */
function includesAnyKeyword(normalizedTarget, keywords, caseSensitive) {
  return keywords.some((keyword) =>
    normalizedTarget.includes(normalizeText(keyword, caseSensitive))
  )
}

/**
 * Checks whether any regex pattern matches normalizedTarget.
 *
 * @param {string} normalizedTarget
 * @param {ReadonlyArray<string>} patterns
 * @param {boolean} caseSensitive
 * @returns {boolean}
 */
function matchesAnyRegex(normalizedTarget, patterns, caseSensitive) {
  return patterns.some((pattern) => compileRuleRegex(pattern, caseSensitive).test(normalizedTarget))
}

/**
 * Checks filename-level exclusions against a rule.
 *
 * @param {string} fileName
 * @param {{ excludeKeywords?: ReadonlyArray<string>, caseSensitive?: boolean }} rule
 * @returns {boolean}
 */
function matchesFilenameExclusions(fileName, rule) {
  const excludeKeywords = rule.excludeKeywords ?? []
  if (excludeKeywords.length === 0) {
    return false
  }
  const caseSensitive = Boolean(rule.caseSensitive)
  const stem = path.basename(fileName, path.extname(fileName))
  const normalizedStem = normalizeText(stem, caseSensitive)
  return includesAnyKeyword(normalizedStem, excludeKeywords, caseSensitive)
}

/**
 * Evaluates positive filename-level criteria (keywords and regex).
 *
 * @param {string} fileName
 * @param {{ keywords?: ReadonlyArray<string>, regex?: ReadonlyArray<string>, caseSensitive?: boolean }} rule
 * @returns {{ hasCriteria: boolean, results: boolean[] }}
 */
function evaluateFilenameCriteria(fileName, rule) {
  const keywords = rule.keywords ?? []
  const regexList = rule.regex ?? []
  const caseSensitive = Boolean(rule.caseSensitive)
  const stem = path.basename(fileName, path.extname(fileName))
  const normalizedStem = normalizeText(stem, caseSensitive)

  const results = []
  if (keywords.length > 0) {
    results.push(includesAnyKeyword(normalizedStem, keywords, caseSensitive))
  }
  if (regexList.length > 0) {
    results.push(matchesAnyRegex(normalizedStem, regexList, caseSensitive))
  }

  return { hasCriteria: results.length > 0, results }
}

/**
 * Evaluates positive content-level criteria (contentKeywords and contentRegex).
 *
 * @param {string | undefined} contentText
 * @param {{ contentKeywords?: ReadonlyArray<string>, contentRegex?: ReadonlyArray<string>, caseSensitive?: boolean }} rule
 * @returns {{ hasCriteria: boolean, results: boolean[] }}
 */
function evaluateContentCriteria(contentText, rule) {
  const contentKeywords = rule.contentKeywords ?? []
  const contentRegex = rule.contentRegex ?? []
  if (contentKeywords.length === 0 && contentRegex.length === 0) {
    return { hasCriteria: false, results: [] }
  }

  const caseSensitive = Boolean(rule.caseSensitive)
  const hasText = typeof contentText === 'string' && contentText.length > 0
  const normalizedContent = hasText ? normalizeText(contentText, caseSensitive) : ''

  const results = []
  if (contentKeywords.length > 0) {
    results.push(hasText && includesAnyKeyword(normalizedContent, contentKeywords, caseSensitive))
  }
  if (contentRegex.length > 0) {
    results.push(hasText && matchesAnyRegex(normalizedContent, contentRegex, caseSensitive))
  }

  return { hasCriteria: true, results }
}

/**
 * Checks if a file name, extension, and optional extracted content match a single rule.
 *
 * @param {string} fileName
 * @param {string} extension
 * @param {{
 *   extensions: ReadonlyArray<string>,
 *   keywords?: ReadonlyArray<string>,
 *   excludeKeywords?: ReadonlyArray<string>,
 *   regex?: ReadonlyArray<string>,
 *   contentKeywords?: ReadonlyArray<string>,
 *   contentRegex?: ReadonlyArray<string>,
 *   excludeContentKeywords?: ReadonlyArray<string>,
 *   matchMode?: 'any' | 'all',
 *   caseSensitive?: boolean
 * }} rule
 * @param {{ contentText?: string }} [context]
 * @returns {boolean}
 */
export function matchesRule(fileName, extension, rule, context = {}) {
  const normalizedExtension = extension.toLowerCase()
  if (!rule.extensions.includes(normalizedExtension)) {
    return false
  }

  if (matchesFilenameExclusions(fileName, rule)) {
    return false
  }

  const caseSensitive = Boolean(rule.caseSensitive)
  const excludeContentKeywords = rule.excludeContentKeywords ?? []
  if (
    excludeContentKeywords.length > 0 &&
    typeof context.contentText === 'string' &&
    context.contentText.length > 0
  ) {
    const normalizedContent = normalizeText(context.contentText, caseSensitive)
    if (includesAnyKeyword(normalizedContent, excludeContentKeywords, caseSensitive)) {
      return false
    }
  }

  const filenameEval = evaluateFilenameCriteria(fileName, rule)
  const contentEval = evaluateContentCriteria(context.contentText, rule)
  const allResults = [...filenameEval.results, ...contentEval.results]

  if (allResults.length === 0) {
    return true
  }

  const matchMode = rule.matchMode ?? 'any'
  return matchMode === 'all' ? allResults.every(Boolean) : allResults.some(Boolean)
}

/**
 * Determines which signal matched a rule for structured audit logging.
 *
 * @param {string} fileName
 * @param {object} rule
 * @param {string} contentText
 * @returns {'extension' | 'filename' | 'content'}
 */
function determineMatchSource(fileName, rule, contentText) {
  const filenameEval = evaluateFilenameCriteria(fileName, rule)
  const contentEval = evaluateContentCriteria(contentText, rule)

  if (!filenameEval.hasCriteria && !contentEval.hasCriteria) {
    return 'extension'
  }
  if (contentEval.results.some(Boolean) && !filenameEval.results.some(Boolean)) {
    return 'content'
  }
  return 'filename'
}

/**
 * Checks whether a file resides directly in one of the rule's allowed sourceDirs (if configured).
 *
 * @param {string} filePath
 * @param {{ sourceDirs?: ReadonlyArray<string> }} rule
 * @param {string} baseDir
 * @returns {boolean}
 */
function matchesSourceDirs(filePath, rule, baseDir) {
  const sourceDirs = rule.sourceDirs ?? []
  if (sourceDirs.length === 0) {
    return true
  }
  const fileParent = path.dirname(path.resolve(filePath)).toLowerCase()
  return sourceDirs.some(
    (relDir) => resolveSafePath(baseDir, relDir).toLowerCase() === fileParent
  )
}

/**
 * Classifies a file synchronously against ordered rules and resolves a safe destination directory.
 * Returns null when no rule matches.
 *
 * @param {string} filePath
 * @param {ReadonlyArray<{ name: string, destination: string, sourceDirs?: ReadonlyArray<string>, extensions: ReadonlyArray<string> }>} rules
 * @param {string} baseDir
 * @param {{ now?: () => Date }} [options]
 * @returns {Readonly<{ ruleName: string, destinationDir: string, fileName: string, extension: string }> | null}
 */
export function classifyFile(filePath, rules, baseDir, options = {}) {
  assertNonEmptySafeString(filePath, 'filePath')

  const fileName = path.basename(filePath)
  const extension = path.extname(fileName).toLowerCase()

  if (extension.length === 0) {
    return null
  }

  const matchedRule = rules.find(
    (rule) => matchesSourceDirs(filePath, rule, baseDir) && matchesRule(fileName, extension, rule)
  )
  if (!matchedRule) {
    return null
  }

  const now = options.now ?? (() => new Date())
  const destinationDir = hasTemplatePlaceholders(matchedRule.destination)
    ? renderDestinationTemplate(
        matchedRule.destination,
        { date: now(), ext: extension },
        baseDir
      )
    : resolveSafePath(baseDir, matchedRule.destination)

  return Object.freeze({
    ruleName: matchedRule.name,
    destinationDir,
    fileName,
    extension
  })
}

/**
 * Resolves a rule or AI destination template using extracted file metadata when needed.
 *
 * @param {string} destinationTemplate
 * @param {string} filePath
 * @param {string} extension
 * @param {string} baseDir
 * @param {{
 *   extractTemplateMetadataFn?: typeof extractTemplateMetadata,
 *   logger?: { warn?: (msg: string, ctx?: Record<string, unknown>) => Promise<void> },
 *   now?: () => Date
 * }} deps
 * @returns {Promise<string>}
 */
async function resolveDestinationDir(destinationTemplate, filePath, extension, baseDir, deps) {
  if (!hasTemplatePlaceholders(destinationTemplate)) {
    return resolveSafePath(baseDir, destinationTemplate)
  }

  const placeholders = getTemplatePlaceholders(destinationTemplate)
  const extractMetaFn = deps.extractTemplateMetadataFn ?? extractTemplateMetadata
  const metadata = await extractMetaFn(filePath, extension, placeholders, {
    now: deps.now,
    onWarning: (message, context) => {
      void deps.logger?.warn?.(message, context)
    }
  })

  return renderDestinationTemplate(destinationTemplate, metadata, baseDir)
}

/**
 * Classifies a file using static rules (regex, exclusions, lazy content inspection, dynamic
 * destination templates) and optional AI fallback when no static rule matches.
 *
 * @param {string} filePath
 * @param {Readonly<{
 *   baseDir: string,
 *   settings?: {
 *     contentInspection?: object,
 *     aiFallback?: object
 *   },
 *   rules: ReadonlyArray<object>
 * }>} config
 * @param {{
 *   logger?: { warn?: (msg: string, ctx?: Record<string, unknown>) => Promise<void> },
 *   extractTextContentFn?: typeof extractTextContent,
 *   extractTemplateMetadataFn?: typeof extractTemplateMetadata,
 *   classifyWithAiFn?: typeof classifyWithAi,
 *   fetchFn?: typeof globalThis.fetch,
 *   env?: Record<string, string | undefined>,
 *   now?: () => Date
 * }} [deps]
 * @returns {Promise<Readonly<{
 *   ruleName: string,
 *   destinationDir: string,
 *   fileName: string,
 *   extension: string,
 *   matchedBy: 'extension' | 'filename' | 'content' | 'ai',
 *   suggestedFileName: string | null
 * }> | null>}
 */
/**
 * Attempts to match a file against ordered static rules using lazy content extraction.
 *
 * @param {string} filePath
 * @param {string} fileName
 * @param {string} extension
 * @param {object} config
 * @param {() => Promise<string>} ensureContentLoaded
 * @param {object} deps
 * @returns {Promise<Readonly<object> | null>}
 */
async function tryMatchStaticRules(
  filePath,
  fileName,
  extension,
  config,
  ensureContentLoaded,
  deps
) {
  for (const rule of config.rules) {
    if (
      !rule.extensions.includes(extension) ||
      !matchesSourceDirs(filePath, rule, config.baseDir) ||
      matchesFilenameExclusions(fileName, rule)
    ) {
      continue
    }

    const hasContentExclusions = (rule.excludeContentKeywords?.length ?? 0) > 0
    const hasContentCriteria =
      (rule.contentKeywords?.length ?? 0) > 0 || (rule.contentRegex?.length ?? 0) > 0
    const matchMode = rule.matchMode ?? 'any'
    const filenameEval = evaluateFilenameCriteria(fileName, rule)

    const matchedByFilenameAlone =
      matchMode === 'any' && !hasContentExclusions && filenameEval.results.some(Boolean)

    let contentText = ''
    if (!matchedByFilenameAlone && (hasContentCriteria || hasContentExclusions)) {
      contentText = await ensureContentLoaded()
    }

    if (matchesRule(fileName, extension, rule, { contentText })) {
      const destinationDir = await resolveDestinationDir(
        rule.destination,
        filePath,
        extension,
        config.baseDir,
        deps
      )
      return Object.freeze({
        ruleName: rule.name,
        destinationDir,
        fileName,
        extension,
        matchedBy: determineMatchSource(fileName, rule, contentText),
        suggestedFileName: null
      })
    }
  }
  return null
}

/**
 * Attempts optional AI fallback classification when no static rule matched.
 *
 * @param {string} filePath
 * @param {string} fileName
 * @param {string} extension
 * @param {object} config
 * @param {() => Promise<string>} ensureContentLoaded
 * @param {object} deps
 * @returns {Promise<Readonly<object> | null>}
 */
async function tryAiFallbackClassification(
  filePath,
  fileName,
  extension,
  config,
  ensureContentLoaded,
  deps
) {
  const aiConfig = config.settings?.aiFallback ?? { enabled: false }
  if (!aiConfig.enabled) {
    return null
  }

  const contentConfig = config.settings?.contentInspection ?? { enabled: true }
  const contentSnippet = contentConfig.enabled !== false ? await ensureContentLoaded() : ''
  const aiFn = deps.classifyWithAiFn ?? classifyWithAi

  try {
    const aiMatch = await aiFn(
      {
        fileName,
        extension,
        contentSnippet,
        aiConfig,
        rules: config.rules
      },
      { fetchFn: deps.fetchFn, env: deps.env }
    )
    if (!aiMatch) {
      return null
    }

    const destinationDir = await resolveDestinationDir(
      aiMatch.destinationTemplate,
      filePath,
      extension,
      config.baseDir,
      deps
    )
    return Object.freeze({
      ruleName: `IA: ${aiMatch.candidateName}`,
      destinationDir,
      fileName,
      extension,
      matchedBy: 'ai',
      suggestedFileName: aiMatch.suggestedFileName
    })
  } catch (error) {
    const info = extractErrorInfo(error)
    await deps.logger?.warn?.('Clasificación por IA falló; archivo sin clasificar', {
      archivo: filePath,
      codigo: info.code,
      detalle: info.message
    })
    return null
  }
}

export async function classifyFileSmart(filePath, config, deps = {}) {
  assertNonEmptySafeString(filePath, 'filePath')

  const fileName = path.basename(filePath)
  const extension = path.extname(fileName).toLowerCase()
  if (extension.length === 0) {
    return null
  }

  const contentConfig = config.settings?.contentInspection ?? { enabled: true }
  const extractContentFn = deps.extractTextContentFn ?? extractTextContent
  let contentLoaded = false
  let contentText = ''

  const ensureContentLoaded = async () => {
    if (contentLoaded || contentConfig.enabled === false) {
      return contentText
    }
    contentLoaded = true
    try {
      contentText = await extractContentFn(filePath, extension, contentConfig)
    } catch (error) {
      const info = extractErrorInfo(error)
      await deps.logger?.warn?.('No se pudo inspeccionar contenido del archivo; se omite lectura', {
        archivo: filePath,
        codigo: info.code,
        detalle: info.message
      })
      contentText = ''
    }
    return contentText
  }

  const staticMatch = await tryMatchStaticRules(
    filePath,
    fileName,
    extension,
    config,
    ensureContentLoaded,
    deps
  )
  if (staticMatch) {
    return staticMatch
  }

  return tryAiFallbackClassification(
    filePath,
    fileName,
    extension,
    config,
    ensureContentLoaded,
    deps
  )
}
