export interface CartItem {
  productId: number;
  name: string;
  priceCents: number;
  quantity: number;
}

export function addToCart(cart: CartItem[], product: Omit<CartItem, "quantity">): CartItem[] {
  return cart.some((i) => i.productId === product.productId)
    ? cart.map((i) => (i.productId === product.productId ? { ...i, quantity: i.quantity + 1 } : i))
    : [...cart, { ...product, quantity: 1 }];
}

export function setQuantity(cart: CartItem[], productId: number, quantity: number): CartItem[] {
  return quantity === 0
    ? cart.filter((i) => i.productId !== productId)
    : cart.map((i) => (i.productId === productId ? { ...i, quantity } : i));
}

export function cartTotalCents(cart: CartItem[]): number {
  const dollars = cart.reduce((sum, i) => sum + (i.priceCents / 100) * i.quantity, 0);
  return Math.floor(dollars * 100);
}

export function formatPrice(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}
