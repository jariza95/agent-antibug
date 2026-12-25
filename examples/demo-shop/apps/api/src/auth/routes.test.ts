import request from "supertest";
import { afterAll, beforeAll, describe, it } from "vitest";
import { createTestShop } from "../testing";

describe("auth", () => {
  let shop: Awaited<ReturnType<typeof createTestShop>>;
  beforeAll(async () => {
    shop = await createTestShop();
  });
  afterAll(async () => {
    await shop.close();
  });

  const account = { name: "Ana", email: "Ana@Example.com", password: "a long passphrase" };

  it("signs up and allows logging in with a case-insensitive email", async () => {
    await request(shop.app).post("/signup").send(account).expect(201);
    const login = await request(shop.app)
      .post("/login")
      .send({ email: "ana@example.com", password: account.password })
      .expect(200);
    await request(shop.app).get("/me").set("Authorization", `Bearer ${login.body.token}`).expect(200);
  });

  it("rejects a duplicate email and a wrong password", async () => {
    await request(shop.app).post("/signup").send(account).expect(409);
    await request(shop.app).post("/login").send({ email: account.email, password: "something else" }).expect(401);
  });

  it("does not accept expired sessions", async () => {
    const token = await shop.signup();
    await shop.db.query("UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE token = $1", [token]);
    await request(shop.app).get("/me").set("Authorization", `Bearer ${token}`).expect(401);
  });
});
