# Seeded bugs

They are intentional. **Do not fix them in the repository:** Antibug's fix agent uses them as test cases. The tests pass with the bugs present, so a fix should start with a test that reproduces it.

| # | Layer | Service | Symptom |
|---|------|----------|---------|
| 1 | frontend | `storefront-web` | The cart total is one cent short |
| 2 | backend | `checkout-api` | `POST /payments` returns 500 with an empty coupon |
| 3 | database | `orders-db` | Product search takes seconds |
| 4 | infrastructure | `order-worker` | The worker dies if Redis restarts |

## 1. The cart total is rounded incorrectly

- **Reproduce:** add a `Sticker Pack` ($4.35) and open the cart. The total shows **$4.34**. The server charges $4.35.
- **Cause:** `cartTotalCents` in `apps/web/src/cart.ts` adds up dollars in floating point and truncates with `Math.floor` (`4.35 * 100` is `434.99999999999994`).
- **Expected fix:** add up directly in cents (`priceCents * quantity`).

## 2. `POST /payments` fails with an empty coupon

- **Reproduce:** at checkout, type something in `Coupon`, delete it and pay. `Error 500: Internal server error` appears. Through the API: `{"orderId": 1, "cardNumber": "4242424242424242", "coupon": ""}`.
- **Cause:** `apps/api/src/checkout/routes.ts` queries the empty coupon, does not reject it and reads `rows[0]!.percent` from an empty list.
- **Expected fix:** treat an empty coupon as no coupon.

## 3. A missing index makes search slow

- **Reproduce:** with volume data (`SEED_ORDER_ITEMS=1000000`, on by default in Docker Compose), search for `mug`.
- **Cause:** the search counts the units sold of each product and `order_items.product_id` has no index (`db/migrations/001_schema.sql`), so Postgres scans the whole table once per product.
- **Expected fix:** a new migration with `CREATE INDEX ON order_items (product_id)`.

## 4. The worker crashes if Redis restarts

- **Reproduce** (requires Docker Compose):
  ```sh
  docker compose -f deploy/docker-compose.yml up -d --build
  docker compose -f deploy/docker-compose.yml restart redis
  docker compose -f deploy/docker-compose.yml ps -a worker   # Exited
  ```
  Orders paid afterwards stay in `pending confirmation`.
- **Cause:** the client in `apps/worker/src/main.ts` does not listen for node-redis's `error` event, and without a listener the exception terminates the process. Compose does not restart the worker.
- **Expected fix:** register `redis.on("error", …)` and retry `brPop` when it fails.

## Minor behaviors that do not count as seeded bugs

- The cart's quantity field accepts negative numbers and shows a negative total. The server rejects the order with 400.
- The receipt email on the checkout page is not sent to the API.
