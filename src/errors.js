/**
 * Base application error for the downloads organizer daemon.
 */
export class DaemonError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {unknown} [details]
   */
  constructor(message, code, details) {
    super(message)
    this.name = this.constructor.name
    this.code = code
    this.details = details
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

/**
 * Raised when rules.json cannot be read, parsed, or fails schema validation.
 */
export class ConfigValidationError extends DaemonError {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(message, 'CONFIG_VALIDATION_ERROR', details)
  }
}

/**
 * Raised when a configured or runtime filesystem path fails safety checks.
 */
export class PathValidationError extends DaemonError {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(message, 'PATH_VALIDATION_ERROR', details)
  }
}

/**
 * Raised when moving a file fails permanently or exhausts retries.
 */
export class FileMoveError extends DaemonError {
  /**
   * @param {string} message
   * @param {string} code
   * @param {{ sourcePath?: string, destinationPath?: string, fsCode?: string, cause?: unknown }} [details]
   */
  constructor(message, code = 'FILE_MOVE_ERROR', details = {}) {
    super(message, code, details)
    this.fsCode = details.fsCode
    if (details.cause !== undefined) {
      this.cause = details.cause
    }
  }
}

/**
 * Raised when reading content or metadata from a file fails or exceeds configured limits.
 */
export class MetadataExtractionError extends DaemonError {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(message, 'METADATA_EXTRACTION_ERROR', details)
  }
}

/**
 * Raised when optional AI fallback classification fails or is misconfigured.
 */
export class AiClassificationError extends DaemonError {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(message, 'AI_CLASSIFICATION_ERROR', details)
  }
}

/**
 * Raised when security inspection or VirusTotal lookup fails.
 */
export class SecurityScanError extends DaemonError {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(message, 'SECURITY_SCAN_ERROR', details)
  }
}

/**
 * Raised when reading, writing, or undoing movement history fails.
 */
export class HistoryError extends DaemonError {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(message, 'HISTORY_ERROR', details)
  }
}

/**
 * Raised when a TTL cleanup or Recycle Bin operation fails.
 */
export class TtlCleanupError extends DaemonError {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(message, 'TTL_CLEANUP_ERROR', details)
  }
}

/**
 * Raised when image format conversion fails or exceeds configured size limits.
 */
export class ImageConversionError extends DaemonError {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(message, 'IMAGE_CONVERSION_ERROR', details)
  }
}

/**
 * Safely narrows an unknown error value into structured metadata.
 *
 * @param {unknown} error
 * @returns {{ message: string, code: string, name: string }}
 */
export function extractErrorInfo(error) {
  if (error instanceof Error) {
    const record = /** @type {{ code?: unknown }} */ (/** @type {unknown} */ (error))
    const code = typeof record.code === 'string' && record.code.length > 0
      ? record.code
      : 'UNEXPECTED_ERROR'
    return {
      message: error.message,
      code,
      name: error.name
    }
  }

  if (typeof error === 'string' && error.length > 0) {
    return {
      message: error,
      code: 'UNEXPECTED_ERROR',
      name: 'Error'
    }
  }

  return {
    message: 'Unexpected error',
    code: 'UNEXPECTED_ERROR',
    name: 'UnknownError'
  }
}
