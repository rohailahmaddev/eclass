// backend/src/middleware/notFound.ts
import type { Request, Response, NextFunction } from 'express';
import { NotFoundError } from '../error/appError.js';


export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(new NotFoundError(`Route ${req.method} ${req.path} not found`));
}
