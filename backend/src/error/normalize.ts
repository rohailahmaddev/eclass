
import { ZodError } from 'zod';
import jwt from 'jsonwebtoken';
import {
  AppError, BadRequestError, ConflictError, NotFoundError,
  ServiceUnavailableError, ValidationError, type ErrorCode,
} from './appError.js';
import { Prisma } from '../generated/prisma/client.js';

function internal(cause: unknown): AppError {
  return new AppError({
    statusCode: 500,
    code: 'INTERNAL_ERROR',
    message: 'Something went wrong',
    isOperational: false, // programmer/unknown error
    cause,
  });
}

function fromPrismaKnown(e: Prisma.PrismaClientKnownRequestError): AppError | null {
  switch (e.code) {
    case 'P2002': {
      const target = e.meta?.target;
      const fields = Array.isArray(target) ? target.map(String) : target ? [String(target)] : [];
      return new ConflictError(
        fields.length ? `A record with this ${fields.join(', ')} already exists` : 'Resource already exists',
        fields.map((field) => ({ field, message: 'Must be unique', code: 'UNIQUE' })),
      );
    }
    case 'P2025':
      return new NotFoundError('Resource not found');
    case 'P2003':
      return new ConflictError('Operation violates a relation constraint');
    case 'P2000':
      return new BadRequestError('A provided value is too long');
    case 'P2034':
      return new AppError({
        statusCode: 409,
        code: 'CONFLICT',
        message: 'Conflicting concurrent update, please retry',
        headers: { 'Retry-After': '1' },
        cause: e,
      });
    case 'P1001': // can't reach database
    case 'P1002': // database timeout
    case 'P1008': // operation timeout
    case 'P1017': // server closed connection
    case 'P2024': // connection pool timeout
      return new ServiceUnavailableError('Database temporarily unavailable', e);
    default:
      return null;
  }
}

const HTTP_CODE_MAP: Record<number, ErrorCode> = {
  400: 'BAD_REQUEST',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
};

export function normalizeError(err: unknown): AppError {
  if (err instanceof AppError) return err;

  // Zod (input validation)
  if (err instanceof ZodError) {
    return new ValidationError(
      'Request validation failed',
      err.issues.map((i) => ({
        field: i.path.join('.') || undefined,
        message: i.message,
        code: i.code,
      })),
    );
  }

  // Prisma
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return fromPrismaKnown(err) ?? internal(err);
  }
  if (err instanceof Prisma.PrismaClientInitializationError) {
    return new ServiceUnavailableError('Database temporarily unavailable', err);
  }
  // PrismaClientValidationError / RustPanic / Unknown => bugs, treat as 500

  // JWT
  if (err instanceof jwt.TokenExpiredError) {
    return new AppError({ statusCode: 401, code: 'TOKEN_EXPIRED', message: 'Token has expired', cause: err });
  }
  if (err instanceof jwt.JsonWebTokenError || err instanceof jwt.NotBeforeError) {
    return new AppError({ statusCode: 401, code: 'INVALID_TOKEN', message: 'Invalid token', cause: err });
  }

  // body-parser: malformed JSON (older versions)
  if (err instanceof SyntaxError && 'body' in err) {
    return new BadRequestError('Malformed JSON in request body');
  }

  // http-errors style (body-parser too large, unsupported media type, etc.)
  if (typeof err === 'object' && err !== null) {
    const e = err as { status?: unknown; statusCode?: unknown; expose?: unknown; message?: unknown };
    const status = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : undefined;
    if (status && status >= 400 && status < 500) {
      return new AppError({
        statusCode: status,
        code: HTTP_CODE_MAP[status] ?? 'BAD_REQUEST',
        message: e.expose === true && typeof e.message === 'string' ? e.message : 'Bad request',
        cause: err,
      });
    }
  }

  return internal(err);
}
