import express from "express";
import v1Routes from "./routes/v1/index.js"
import { httpLogger } from "./logger/httpLogger.js";
import helmet from 'helmet';
import cors from 'cors';
import { requestId } from "./middlewares/requestId.middleware.js";
import { notFoundHandler } from "./middlewares/notFound.middleware.js";
import { errorHandler } from "./middlewares/errorHandler.middleware.js";

const app = express();

app.use(requestId);                          // 1st, so every log and error has an id
app.use(helmet());
app.use(cors({
  allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed', 'Retry-After'],
}));

app.use(httpLogger);

app.disable("x-powered-by");

app.use(express.json({ limit: "1mb" }));

app.use("/api/v1", v1Routes)

app.use(notFoundHandler);                    // after all routes
app.use(errorHandler);

export default app;
