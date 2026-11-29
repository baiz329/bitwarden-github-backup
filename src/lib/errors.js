'use strict';

/**
 * Error with a stable machine-readable code, so the UI can translate it and the
 * notification body can stay short while logs keep the full detail.
 */
class AppError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = options.details || null;
    this.retryable = Boolean(options.retryable);
    // HTTP status for web errors (400/404/413/415 …); null = let the caller
    // decide. Keeping the status on the error stops the catch-all from
    // labelling every client mistake E_INTERNAL.
    this.statusCode = options.statusCode || null;
    if (options.cause) this.cause = options.cause;
  }

  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable };
  }
}

function isAppError(err) {
  return err instanceof AppError;
}

module.exports = { AppError, isAppError };
