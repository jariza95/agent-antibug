import { useState, type FormEvent } from "react";
import { api } from "../api";

interface Props {
  mode: "login" | "signup";
  onSession: (token: string) => void;
  go: (to: string) => void;
}

export function Account({ mode, onSession, go }: Props) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const title = mode === "login" ? "Log in" : "Sign up";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const res = await api<{ token: string }>(`/${mode}`, { name, email, password });
      onSession(res.token);
      go("/");
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <form onSubmit={submit} className="panel">
      <h1>{title}</h1>
      {mode === "signup" && (
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
      )}
      <label>
        Email
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
      </label>
      <label>
        Password
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <button>{title}</button>
    </form>
  );
}
