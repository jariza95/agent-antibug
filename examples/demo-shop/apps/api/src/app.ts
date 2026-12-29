import express, { type ErrorRequestHandler, type Express } from "express";
import { authRoutes } from "./auth/routes";
import { catalogRoutes } from "./catalog/routes";
import { fakeProvider, type PaymentProvider } from "./checkout/provider";
import { checkoutRoutes } from "./checkout/routes";
import type { Db } from "./db";
import { HttpError } from "./http";
import { moduleOf, type Module } from "./modules";
import type { OrderQueue } from "./queue";

export interface AppDeps {
  db: Db;
  queue: OrderQueue;
  provider?: PaymentProvider;
  logError?: (error: unknown, module: Module) => void;
}

export function createApp({ db, queue, provider = fakeProvider, logError = console.error }: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));

  app.get("/health", async (_req, res) => {
    await db.query("SELECT 1");
    res.json({ status: "ok" });
  });
  app.use(authRoutes(db));
  app.use(catalogRoutes(db));
  app.use(checkoutRoutes(db, queue, provider));

  const onError: ErrorRequestHandler = (error, req, res, _next) => {
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    // Body parser errors (invalid JSON, too large) carry their own 4xx status.
    const status = (error as { status?: number }).status;
    if (status && status >= 400 && status < 500) {
      res.status(status).json({ error: "Bad request" });
      return;
    }
    logError(error, moduleOf(req.path));
    res.status(500).json({ error: "Internal server error" });
  };
  app.use(onError);
  return app;
}
