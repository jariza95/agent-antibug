import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { getToken } from "./api";
import { addToCart, setQuantity, type CartItem } from "./cart";
import { Account } from "./pages/Account";
import { CartPage } from "./pages/CartPage";
import { Checkout } from "./pages/Checkout";
import { Orders } from "./pages/Orders";
import { ProductPage, Products } from "./pages/Products";

function loadCart(): CartItem[] {
  try {
    return JSON.parse(localStorage.getItem("cart") ?? "[]") as CartItem[];
  } catch {
    return [];
  }
}

export function App() {
  const [path, setPath] = useState(location.pathname);
  const [cart, setCart] = useState<CartItem[]>(loadCart);
  const [token, setToken] = useState(getToken);

  useEffect(() => {
    const onPop = () => setPath(location.pathname);
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => localStorage.setItem("cart", JSON.stringify(cart)), [cart]);

  function go(to: string) {
    history.pushState(null, "", to);
    setPath(to);
  }
  function onSession(next: string | null) {
    if (next) localStorage.setItem("token", next);
    else localStorage.removeItem("token");
    setToken(next);
  }

  const link = (to: string, label: ReactNode) => (
    <a
      href={to}
      className={path === to ? "active" : undefined}
      onClick={(e: MouseEvent) => {
        e.preventDefault();
        go(to);
      }}
    >
      {label}
    </a>
  );

  const product = /^\/product\/(\w+)$/.exec(path)?.[1];
  const add = (item: Omit<CartItem, "quantity">) => setCart((c) => addToCart(c, item));

  let page: ReactNode;
  if (product) page = <ProductPage id={product} onAdd={add} />;
  else if (path === "/cart")
    page = <CartPage cart={cart} onQuantity={(id, q) => setCart((c) => setQuantity(c, id, q))} go={go} />;
  else if (path === "/checkout") page = <Checkout cart={cart} onPaid={() => setCart([])} go={go} />;
  else if (path === "/orders") page = <Orders />;
  else if (path === "/login" || path === "/signup")
    page = <Account key={path} mode={path === "/login" ? "login" : "signup"} onSession={onSession} go={go} />;
  else page = <Products onAdd={add} go={go} />;

  return (
    <>
      <header>
        <strong>demo-shop</strong>
        <nav>
          {link("/", "Products")}
          {link("/cart", `Cart (${cart.reduce((n, i) => n + i.quantity, 0)})`)}
          {link("/orders", "My orders")}
          {token ? (
            <button className="link" onClick={() => onSession(null)}>
              Log out
            </button>
          ) : (
            <>
              {link("/login", "Log in")}
              {link("/signup", "Sign up")}
            </>
          )}
        </nav>
      </header>
      <main>{page}</main>
    </>
  );
}
