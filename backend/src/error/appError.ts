export type ErrorCode =
  | 'BAD_REQUEST'
  | 'VALIDATION_ERROR'
  | 'UNAUTHENTICATED'
  | 'INVALID_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_ERROR';

export interface ErrorDetail {
  field?: string;
  message: string;
  code?: string;
}

interface AppErrorOptions {
  statusCode: number;
  code: ErrorCode;
  message: string;
  details?: ErrorDetail[];
  headers?: Record<string, string>;
  isOperational?: boolean; // true = expected failure, safe to show message to client
  cause?: unknown;
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly details?: ErrorDetail[];
  readonly headers?: Record<string, string>;
  readonly isOperational: boolean;

  constructor(opts: AppErrorOptions) {
    super(opts.message, { cause: opts.cause });
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = new.target.name;
    this.statusCode = opts.statusCode;
    this.code = opts.code;
    this.details = opts.details;
    this.headers = opts.headers;
    this.isOperational = opts.isOperational ?? true;
    Error.captureStackTrace?.(this, new.target);
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Bad request', details?: ErrorDetail[]) {
    super({ statusCode: 400, code: 'BAD_REQUEST', message, details });
  }
}
export class ValidationError extends AppError {
  constructor(message = 'Validation failed', details?: ErrorDetail[]) {
    super({ statusCode: 422, code: 'VALIDATION_ERROR', message, details });
  }
}
export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required') {
    super({ statusCode: 401, code: 'UNAUTHENTICATED', message });
  }
}
export class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to perform this action') {
    super({ statusCode: 403, code: 'FORBIDDEN', message });
  }
}
export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super({ statusCode: 404, code: 'NOT_FOUND', message });
  }
}
export class ConflictError extends AppError {
  constructor(message = 'Resource conflict', details?: ErrorDetail[]) {
    super({ statusCode: 409, code: 'CONFLICT', message, details });
  }
}
export class TooManyRequestsError extends AppError {
  constructor(retryAfterSeconds = 60) {
    super({
      statusCode: 429,
      code: 'RATE_LIMITED',
      message: 'Too many requests, please slow down',
      headers: { 'Retry-After': String(retryAfterSeconds) },
    });
  }
}
export class ServiceUnavailableError extends AppError {
  constructor(message = 'Service temporarily unavailable', cause?: unknown) {
    super({
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      message,
      headers: { 'Retry-After': '5' },
      cause,
    });
  }
}
