import { useState, type FormEvent } from "react";
import { api } from "../api";
import { cartTotalCents, formatPrice, type CartItem } from "../cart";

interface Props {
  cart: CartItem[];
  onPaid: () => void;
  go: (to: string) => void;
}

export function Checkout({ cart, onPaid, go }: Props) {
  const [email, setEmail] = useState("");
  const [card, setCard] = useState("");
  const [coupon, setCoupon] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function pay(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const order = await api<{ orderId: number }>("/orders", { items: cart });
      await api("/payments", { orderId: order.orderId, cardNumber: card, coupon });
      onPaid();
      go("/orders");
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  if (cart.length === 0) return <p>Your cart is empty.</p>;
  return (
    <form onSubmit={pay} className="panel">
      <h1>Checkout</h1>
      <ul>
        {cart.map((i) => (
          <li key={i.productId}>
            {i.quantity} × {i.name}
          </li>
        ))}
      </ul>
      <p className="total">Total: {formatPrice(cartTotalCents(cart))}</p>
      <label>
        Receipt email
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label>
        Card number
        <input inputMode="numeric" value={card} onChange={(e) => setCard(e.target.value)} required />
      </label>
      <label>
        Coupon
        <input value={coupon ?? ""} onChange={(e) => setCoupon(e.target.value)} />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <button disabled={busy}>{busy ? "Processing…" : "Pay"}</button>
    </form>
  );
}
