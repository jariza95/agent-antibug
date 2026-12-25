import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { seedLoad } from "./migrate";
import { createTestShop } from "./testing";

describe("demo-shop startup", () => {
  it("applies the migrations, loads volume data and responds on /health", async () => {
    const shop = await createTestShop();
    await seedLoad(shop.db, 500);
    const server = shop.app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(await res.json()).toEqual({ status: "ok" });
      const items = await shop.db.query<{ n: number }>("SELECT count(*)::int AS n FROM order_items");
      expect(items.rows[0]?.n).toBe(500);
    } finally {
      server.close();
      await shop.close();
    }
  });
});
