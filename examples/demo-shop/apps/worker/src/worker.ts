export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export type SendEmail = (to: string, subject: string) => Promise<void>;

/**
 * Confirms a paid order: reserves the stock and sends the email.
 * It is idempotent: an order that is not in `paid` is ignored.
 */
export async function processOrder(db: Db, orderId: number, sendEmail: SendEmail): Promise<boolean> {
  const confirmed = await db.query<{ email: string }>(
    `WITH o AS (
       UPDATE orders SET status = 'confirmed' WHERE id = $1 AND status = 'paid' RETURNING id, user_id
     ), stock AS (
       UPDATE products p SET stock = GREATEST(p.stock - i.quantity, 0)
         FROM order_items i, o WHERE i.order_id = o.id AND p.id = i.product_id
     )
     SELECT u.email FROM o JOIN users u ON u.id = o.user_id`,
    [orderId],
  );
  const email = confirmed.rows[0]?.email;
  if (!email) return false;
  await sendEmail(email, `Order #${orderId} confirmed`);
  return true;
}
