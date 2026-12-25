import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestShop } from "../testing";
import { TEST_CARDS } from "./provider";

describe("checkout", () => {
  let shop: Awaited<ReturnType<typeof createTestShop>>;
  let auth: string;
  beforeAll(async () => {
    shop = await createTestShop();
    auth = `Bearer ${await shop.signup()}`;
  });
  afterAll(async () => {
    await shop.close();
  });

  async function order(items = [{ productId: 1, quantity: 2 }]): Promise<number> {
    const res = await request(shop.app).post("/orders").set("Authorization", auth).send({ items }).expect(201);
    return res.body.orderId as number;
  }
  const pay = (body: object) => request(shop.app).post("/payments").set("Authorization", auth).send(body);

  it("charges the total with a coupon, queues the order and does not allow paying it twice", async () => {
    const orderId = await order();
    const res = await pay({ orderId, cardNumber: TEST_CARDS.approved, coupon: "welcome10" }).expect(201);
    expect(res.body.amountCents).toBe(3598);
    expect(shop.queued).toContain(orderId);
    await pay({ orderId, cardNumber: TEST_CARDS.approved }).expect(409);
  });

  it("rejects unknown coupons, declined cards and the provider timeout", async () => {
    const orderId = await order();
    await pay({ orderId, cardNumber: TEST_CARDS.approved, coupon: "NOPE" }).expect(400);
    await pay({ orderId, cardNumber: TEST_CARDS.declined }).expect(402);
    await pay({ orderId, cardNumber: TEST_CARDS.timeout }).expect(504);
    await pay({ orderId, cardNumber: TEST_CARDS.approved }).expect(201);
  });

  it("validates quantities and stock", async () => {
    const send = (items: object[]) => request(shop.app).post("/orders").set("Authorization", auth).send({ items });
    await send([]).expect(400);
    await send([{ productId: 1, quantity: -1 }]).expect(400);
    await send([{ productId: 10, quantity: 2 }]).expect(409);
  });

  it("requires a session", async () => {
    await request(shop.app).post("/orders").send({ items: [] }).expect(401);
  });
});
