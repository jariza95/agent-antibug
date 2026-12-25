import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../../api/src/testing";
import { processOrder } from "./worker";

describe("order worker", () => {
  let test: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    test = await createTestDb();
    await test.db.query("INSERT INTO users (email, name, password_hash) VALUES ('a@example.com', 'A', 'x')");
    await test.db.query("INSERT INTO orders (user_id, total_cents, status) VALUES (1, 3998, 'paid')");
    await test.db.query(
      "INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents) VALUES (1, 1, 2, 1999)",
    );
  });
  afterAll(async () => {
    await test.close();
  });

  it("confirms, reserves stock and sends the email only once", async () => {
    const sent: string[] = [];
    const send = async (to: string) => void sent.push(to);
    expect(await processOrder(test.db, 1, send)).toBe(true);
    expect(await processOrder(test.db, 1, send)).toBe(false);
    expect(sent).toEqual(["a@example.com"]);
    const stock = await test.db.query<{ stock: number }>("SELECT stock FROM products WHERE id = 1");
    expect(stock.rows[0]?.stock).toBe(98);
  });
});
