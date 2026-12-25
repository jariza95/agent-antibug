import { describe, expect, it } from "vitest";
import { addToCart, cartTotalCents, formatPrice, setQuantity } from "./cart";

const shirt = { productId: 1, name: "Shirt", priceCents: 1999 };
const mug = { productId: 2, name: "Mug", priceCents: 1250 };

describe("cart", () => {
  it("adds, accumulates and removes products", () => {
    const cart = addToCart(addToCart(addToCart([], shirt), shirt), mug);
    expect(cart.map((i) => i.quantity)).toEqual([2, 1]);
    expect(setQuantity(cart, 1, 0)).toHaveLength(1);
  });

  it("adds up the total in cents", () => {
    expect(cartTotalCents(addToCart(addToCart([], mug), mug))).toBe(2500);
    expect(cartTotalCents([])).toBe(0);
  });

  it("formats prices", () => {
    expect(formatPrice(435)).toBe("$4.35");
    expect(formatPrice(-500)).toBe("-$5.00");
  });
});
