import { cartTotalCents, formatPrice, type CartItem } from "../cart";

interface Props {
  cart: CartItem[];
  onQuantity: (productId: number, quantity: number) => void;
  go: (to: string) => void;
}

export function CartPage({ cart, onQuantity, go }: Props) {
  if (cart.length === 0) return <p>Your cart is empty.</p>;
  return (
    <>
      <h1>Cart</h1>
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th>Price</th>
            <th>Quantity</th>
            <th>Subtotal</th>
          </tr>
        </thead>
        <tbody>
          {cart.map((item) => (
            <tr key={item.productId}>
              <td>{item.name}</td>
              <td>{formatPrice(item.priceCents)}</td>
              <td>
                <input
                  type="number"
                  aria-label={`Quantity of ${item.name}`}
                  value={item.quantity}
                  onChange={(e) => onQuantity(item.productId, Math.trunc(Number(e.target.value)))}
                />
              </td>
              <td>{formatPrice(item.priceCents * item.quantity)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="total">Total: {formatPrice(cartTotalCents(cart))}</p>
      <button onClick={() => go("/checkout")}>Checkout</button>
    </>
  );
}
