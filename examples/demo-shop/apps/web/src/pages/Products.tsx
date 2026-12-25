import { useEffect, useState } from "react";
import { api } from "../api";
import { formatPrice, type CartItem } from "../cart";

interface Product {
  id: number;
  name: string;
  description: string;
  priceCents: number;
  stock: number;
}

type Add = (item: Omit<CartItem, "quantity">) => void;

const toItem = (p: Product) => ({ productId: p.id, name: p.name, priceCents: p.priceCents });

export function Products({ onAdd, go }: { onAdd: Add; go: (to: string) => void }) {
  const [query, setQuery] = useState("");
  const [products, setProducts] = useState<Product[]>([]);
  const [status, setStatus] = useState<"loading" | "ready">("loading");
  const [error, setError] = useState<string | null>(null);

  function search(q: string) {
    setStatus("loading");
    setError(null);
    api<{ products: Product[] }>(`/products?q=${encodeURIComponent(q)}`)
      .then((r) => setProducts(r.products))
      .catch((e: Error) => {
        setProducts([]);
        setError(`Could not load products. ${e.message}`);
      })
      .finally(() => setStatus("ready"));
  }
  useEffect(() => search(""), []);

  return (
    <>
      <h1>Products</h1>
      <form
        className="search"
        onSubmit={(e) => {
          e.preventDefault();
          search(query);
        }}
      >
        <input aria-label="Search" placeholder="Search products" value={query} onChange={(e) => setQuery(e.target.value)} />
        <button>Search</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      {status === "loading" && <p className="loading">Searching…</p>}
      {status === "ready" && !error && products.length === 0 && <p>No products found.</p>}
      <ul className="grid">
        {status === "ready" &&
          products.map((p) => (
            <li key={p.id}>
              <button className="link" onClick={() => go(`/product/${p.id}`)}>{p.name}</button>
              <span>{formatPrice(p.priceCents)}</span>
              <button onClick={() => onAdd(toItem(p))}>Add to cart</button>
            </li>
          ))}
      </ul>
    </>
  );
}

export function ProductPage({ id, onAdd }: { id: string; onAdd: Add }) {
  const [product, setProduct] = useState<Product | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
    api<{ product: Product }>(`/products/${encodeURIComponent(id)}`)
      .then((r) => setProduct(r.product))
      .catch((e: Error) => setError(e.message));
  }, [id]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!product) return <p className="loading">Loading…</p>;
  return (
    <>
      <h1>{product.name}</h1>
      <p>{product.description}</p>
      <p>
        {formatPrice(product.priceCents)} · {product.stock} in stock
      </p>
      <button onClick={() => onAdd(toItem(product))}>Add to cart</button>
    </>
  );
}
