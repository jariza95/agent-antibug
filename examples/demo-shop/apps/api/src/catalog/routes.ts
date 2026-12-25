import { Router } from "express";
import type { Db } from "../db";
import { HttpError, positiveInt } from "../http";

const COLUMNS = `p.id, p.name, p.description, p.price_cents AS "priceCents", p.stock`;

export function catalogRoutes(db: Db): Router {
  const router = Router();

  router.get("/products", async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : "";
    // LIKE wildcards are escaped to search for the literal text.
    const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const found = await db.query(
      `SELECT ${COLUMNS},
              (SELECT COALESCE(SUM(oi.quantity), 0)::int
                 FROM order_items oi WHERE oi.product_id = p.id) AS sold
         FROM products p
        WHERE p.name ILIKE $1
        ORDER BY sold DESC, p.id
        LIMIT 60`,
      [pattern],
    );
    res.json({ products: found.rows });
  });

  router.get("/products/:id", async (req, res) => {
    const id = positiveInt(req.params.id);
    const found = id ? await db.query(`SELECT ${COLUMNS} FROM products p WHERE p.id = $1`, [id]) : undefined;
    const product = found?.rows[0];
    if (!product) throw new HttpError(404, "Product not found");
    res.json({ product });
  });

  return router;
}
