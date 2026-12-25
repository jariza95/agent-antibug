import { Router } from "express";
import type { Db } from "../db";
import { HttpError, currentUser, positiveInt, requireUser, text } from "../http";
import type { OrderQueue } from "../queue";
import type { PaymentProvider } from "./provider";

interface Line {
  productId: number;
  quantity: number;
}

function parseLines(body: unknown): Line[] {
  const items = (body as { items?: unknown } | undefined)?.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    throw new HttpError(400, "The cart is empty");
  }
  const byProduct = new Map<number, number>();
  for (const item of items) {
    const productId = positiveInt((item as Line | null)?.productId);
    const quantity = positiveInt((item as Line | null)?.quantity);
    if (!productId || !quantity || quantity > 100) throw new HttpError(400, "Invalid quantity");
    byProduct.set(productId, (byProduct.get(productId) ?? 0) + quantity);
  }
  return [...byProduct].map(([productId, quantity]) => ({ productId, quantity }));
}

export function checkoutRoutes(db: Db, queue: OrderQueue, provider: PaymentProvider): Router {
  const router = Router();
  const auth = requireUser(db);

  router.post("/orders", auth, async (req, res) => {
    const lines = parseLines(req.body);
    const found = await db.query<{ id: number; price_cents: number; stock: number; name: string }>(
      "SELECT id, price_cents, stock, name FROM products WHERE id = ANY($1::int[])",
      [lines.map((l) => l.productId)],
    );
    const products = new Map(found.rows.map((p) => [p.id, p]));
    const priced = lines.map((line) => {
      const product = products.get(line.productId);
      if (!product) throw new HttpError(404, "Product not found");
      if (line.quantity > product.stock) throw new HttpError(409, `Not enough stock of ${product.name}`);
      return { ...line, price: product.price_cents };
    });
    const totalCents = priced.reduce((sum, l) => sum + l.price * l.quantity, 0);

    // A single statement: the order and its lines are saved together or not at all.
    const inserted = await db.query<{ order_id: number }>(
      `WITH o AS (INSERT INTO orders (user_id, total_cents) VALUES ($1, $2) RETURNING id)
       INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents)
       SELECT o.id, x.product_id, x.quantity, x.price
         FROM o, unnest($3::int[], $4::int[], $5::int[]) AS x(product_id, quantity, price)
       RETURNING order_id`,
      [
        currentUser(req).id,
        totalCents,
        priced.map((l) => l.productId),
        priced.map((l) => l.quantity),
        priced.map((l) => l.price),
      ],
    );
    res.status(201).json({ orderId: inserted.rows[0]?.order_id, totalCents });
  });

  router.post("/payments", auth, async (req, res) => {
    const orderId = positiveInt(req.body?.orderId);
    const cardNumber = text(req.body?.cardNumber, 30)?.replace(/[ -]/g, "");
    if (!orderId || !cardNumber || !/^\d{13,19}$/.test(cardNumber)) {
      throw new HttpError(400, "Order and card number are required");
    }
    const found = await db.query<{ total_cents: number; status: string }>(
      "SELECT total_cents, status FROM orders WHERE id = $1 AND user_id = $2",
      [orderId, currentUser(req).id],
    );
    const order = found.rows[0];
    if (!order) throw new HttpError(404, "Order not found");
    if (order.status !== "pending") throw new HttpError(409, "Order already paid");

    const coupon: unknown = req.body?.coupon;
    let percent = 0;
    let code: string | null = null;
    if (typeof coupon === "string") {
      code = coupon.trim().toUpperCase();
      const rows = (await db.query<{ percent: number }>("SELECT percent FROM coupons WHERE code = $1", [code])).rows;
      if (code && rows.length === 0) throw new HttpError(400, "Invalid coupon");
      percent = rows[0]!.percent;
    }
    const amountCents = order.total_cents - Math.round((order.total_cents * percent) / 100);

    const charge = await provider.charge(amountCents, cardNumber);
    if (charge.status === "declined") throw new HttpError(402, "Card declined");
    if (charge.status === "timeout") throw new HttpError(504, "Payment provider did not respond");

    await db.query(
      `WITH p AS (
         INSERT INTO payments (order_id, amount_cents, provider_ref) VALUES ($1, $2, $3) RETURNING order_id
       )
       UPDATE orders SET status = 'paid', coupon_code = $4 WHERE id = (SELECT order_id FROM p)`,
      [orderId, amountCents, charge.ref, code],
    );
    await queue.push(orderId);
    res.status(201).json({ orderId, amountCents });
  });

  router.get("/orders", auth, async (req, res) => {
    const found = await db.query(
      `SELECT id, total_cents AS "totalCents", status, created_at AS "createdAt"
         FROM orders WHERE user_id = $1 ORDER BY id DESC LIMIT 50`,
      [currentUser(req).id],
    );
    res.json({ orders: found.rows });
  });

  return router;
}
