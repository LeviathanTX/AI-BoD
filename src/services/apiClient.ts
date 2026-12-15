/** Helpers for calling AI-BoD's own server API with the signed-in user's token. */
import { getIdToken } from './firebase';

/** Headers for an authenticated JSON request. Empty Authorization when nobody is signed in. */
export async function authHeaders(): Promise<Record<string, string>> {
  const token = await getIdToken().catch(() => null);
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** POST JSON to our API and return the parsed JSON body; throws with the server's message on failure. */
export async function apiPost<T = any>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, { method: 'POST', headers: await authHeaders(), body: JSON.stringify(body) });
  const text = await r.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!r.ok) {
    const err: any = new Error(data?.error || data?.message || `Request failed (${r.status})`);
    err.status = r.status;
    err.details = data;
    throw err;
  }
  return data as T;
}
