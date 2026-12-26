import crypto from "node:crypto";
import type { RequestHandler } from "express";
import { logger } from "./logger.js";

export const requestLogger: RequestHandler = (req, res, next) => {
  const requestId = req.header("x-request-id") ?? crypto.randomUUID();
  const start = performance.now();
  // Express temporarily rewrites req.url while mounted routers are running.
  // Capture the original pathname before dispatch, without query parameters.
  const path = req.path.replace(/^\/dashboard\/issued\/[^/]+$/, "/dashboard/issued/:receipt");
  res.setHeader("x-request-id", requestId);

  res.on("finish", () => {
    const authType = req.auth?.extra?.authType;
    const recognizedAuthType = authType === "api_key" || authType === "oauth" || authType === "legacy";
    const errorCategory = res.statusCode >= 500 ? "server_error" :
      res.statusCode >= 400 ? "request_error" : undefined;
    logger.info(
      {
        requestId,
        method: req.method,
        path,
        ...(recognizedAuthType ? { authType } : {}),
        ...(errorCategory ? { errorCategory } : {}),
        statusCode: res.statusCode,
        durationMs: Math.round(performance.now() - start)
      },
      "http request completed"
    );
  });

  next();
};
