import type { ErrorRequestHandler } from 'express';
import { normalizeError } from '../error/normalize.js';
import { logger } from '../logger/logger.js';



const isProd = process.env.NODE_ENV === 'production';

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  const appError = normalizeError(err);
  const original = appError.cause ?? err;

  const logContext = {
    requestId: req.id,
    method: req.method,
    path: req.originalUrl.split('?')[0], // never log query strings (may hold tokens)
    userId: (req as any).user?.id,
    statusCode: appError.statusCode,
    code: appError.code,
  };

  if (appError.statusCode >= 500) {
    logger.error({ ...logContext, err: original }, appError.message);
    // Report to Sentry/Datadog/etc. here, e.g. Sentry.captureException(original, { tags: { requestId: req.id } });
  } else {
    logger.warn({ ...logContext, err: { type: appError.name, message: appError.message } }, 'Request failed');
  }

  // Response already started streaming: we can't send JSON, so let Express close the connection
  if (res.headersSent) return next(err);

  if (appError.headers) res.set(appError.headers);
  res.set('Cache-Control', 'no-store');

  res.status(appError.statusCode).json({
    success: false,
    error: {
      code: appError.code,
      message: appError.message, // safe: non-operational errors already carry a generic message
      ...(appError.details?.length ? { details: appError.details } : {}),
      requestId: req.id,
      // ...(!isProd && appError.statusCode >= 500 ? { stack: (original as Error)?.stack } : {}),
    },
  });
};
