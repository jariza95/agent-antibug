import { useEffect, useState } from "react";
import { api } from "../api";
import { formatPrice } from "../cart";

interface Order {
  id: number;
  totalCents: number;
  status: string;
  createdAt: string;
}

const STATUS_LABELS: Record<string, string> = {
  pending: "awaiting payment",
  paid: "pending confirmation",
  confirmed: "confirmed",
};

export function Orders() {
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ orders: Order[] }>("/orders")
      .then((r) => setOrders(r.orders))
      .catch((e: Error) => setError(e.message));
  }, []);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!orders) return <p className="loading">Loading…</p>;
  return (
    <>
      <h1>My orders</h1>
      {orders.length === 0 && <p>No orders yet.</p>}
      <table>
        <tbody>
          {orders.map((o) => (
            <tr key={o.id}>
              <td>Order #{o.id}</td>
              <td>{new Date(o.createdAt).toLocaleString("en-US")}</td>
              <td>{formatPrice(o.totalCents)}</td>
              <td className={`status ${o.status}`}>{STATUS_LABELS[o.status] ?? o.status}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
