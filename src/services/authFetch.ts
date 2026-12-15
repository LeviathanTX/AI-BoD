/**
 * Adds the signed-in user's Firebase token to every request to our own /api/,
 * so existing fetch('/api/...') calls need no changes. Requests to other sites
 * are left alone, so the token never leaves this server.
 */
import { getIdToken } from './firebase';

let installed = false;

function isOwnApi(input: RequestInfo | URL): boolean {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, window.location.origin);
    return url.origin === window.location.origin && url.pathname.startsWith('/api/') && url.pathname !== '/api/auth/config';
  } catch {
    return false;
  }
}

export function installAuthFetch(): void {
  if (installed || typeof window === 'undefined' || !window.fetch) return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!isOwnApi(input)) return original(input, init);
    const token = await getIdToken().catch(() => null);
    if (!token) return original(input, init);
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
    return original(input, { ...init, headers });
  };
}
