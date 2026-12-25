/**
 * Starts demo-shop without Docker: in-memory Postgres (PGlite), in-memory queue and Vite.
 *
 *   pnpm local              # shop at http://localhost:5173
 *   pnpm local --no-worker  # simulates a dead worker: paid orders are not confirmed
 *
 * Bug 4 (the worker crashing when Redis restarts) needs a real Redis: use Docker Compose.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "api";
import { migrate, seedLoad } from "api/migrate";
import { createServer } from "vite";
import { processOrder } from "worker";

export interface LocalShopOptions {
  apiPort?: number;
  webPort?: number;
  worker?: boolean;
  seedRows?: number;
  quiet?: boolean;
}

export async function startLocalShop(options: LocalShopOptions = {}) {
  const pglite = new PGlite();
  const db = pglite as unknown as Parameters<typeof createApp>[0]["db"];
  await migrate(db, (script) => pglite.exec(script));
  await seedLoad(db, options.seedRows ?? 0);

  const app = createApp({
    db,
    queue: {
      async push(orderId) {
        if (options.worker === false) return;
        setTimeout(() => {
          void processOrder(db, orderId, async () => {}).catch(console.error);
        }, 500);
      },
    },
    logError: options.quiet ? () => {} : console.error,
  });
  const api = await new Promise<Server>((resolve) => {
    const server: Server = app.listen(options.apiPort ?? 3000, "127.0.0.1", () => resolve(server));
  });
  const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;

  process.env.API_URL = apiUrl;
  const vite = await createServer({
    root: fileURLToPath(new URL("../apps/web/", import.meta.url)),
    server: { port: options.webPort ?? 5173, host: "127.0.0.1" },
    logLevel: options.quiet ? "error" : "info",
  });
  await vite.listen();
  const webUrl = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`;

  return {
    apiUrl,
    webUrl,
    async close() {
      await vite.close();
      api.close();
      await pglite.close();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const shop = await startLocalShop({
    worker: !process.argv.includes("--no-worker"),
    seedRows: Number(process.env.SEED_ORDER_ITEMS ?? 0),
  });
  console.log(`demo-shop: ${shop.webUrl} (API at ${shop.apiUrl})`);
}
