import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestShop } from "../testing";

describe("catalog", () => {
  let shop: Awaited<ReturnType<typeof createTestShop>>;
  beforeAll(async () => {
    shop = await createTestShop();
  });
  afterAll(async () => {
    await shop.close();
  });

  it("lists and searches products", async () => {
    const all = await request(shop.app).get("/products").expect(200);
    expect(all.body.products).toHaveLength(10);
    const mug = await request(shop.app).get("/products?q=MUG").expect(200);
    expect(mug.body.products.map((p: { name: string }) => p.name)).toEqual(["Debug Mug"]);
  });

  it("treats % as literal text", async () => {
    const res = await request(shop.app).get("/products?q=%25").expect(200);
    expect(res.body.products).toEqual([]);
  });

  it("returns 404 for a missing product or an invalid id", async () => {
    await request(shop.app).get("/products/999").expect(404);
    await request(shop.app).get("/products/abc").expect(404);
    await request(shop.app).get("/products/1").expect(200);
  });
});
