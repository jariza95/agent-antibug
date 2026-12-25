export class ApiError extends Error {}

export function getToken(): string | null {
  return localStorage.getItem("token");
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const token = getToken();
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("Cannot reach the server");
  }
  if (res.status === 502 || res.status === 503) throw new ApiError("Cannot reach the server");
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(`Error ${res.status}: ${data.error ?? "Something went wrong"}`);
  return data as T;
}
