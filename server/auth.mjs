// Firebase sign-in for the API: verifies the ID token the browser sends as
// "Authorization: Bearer <token>". Same project and user pool as Rosie.
import { createRemoteJWKSet, jwtVerify } from 'jose';

const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

export function firebaseProjectId() {
  return process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '';
}

let jwks;
function keySet() {
  if (!jwks) jwks = createRemoteJWKSet(new URL(JWKS_URL));
  return jwks;
}

// Exposed for tests.
export const _verifyOptions = () => {
  const projectId = firebaseProjectId();
  return { issuer: `https://securetoken.google.com/${projectId}`, audience: projectId };
};

export async function verifyIdToken(token, { keys } = {}) {
  const projectId = firebaseProjectId();
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID is not set');
  const { payload } = await jwtVerify(token, keys || keySet(), {
    ..._verifyOptions(),
    algorithms: ['RS256'],
  });
  if (!payload.sub || typeof payload.sub !== 'string') throw new Error('Token has no subject');
  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : '',
    name: typeof payload.name === 'string' ? payload.name : '',
    emailVerified: payload.email_verified === true,
  };
}

// Express middleware: 401 unless a valid Firebase ID token is present.
export function requireAuth(verify = verifyIdToken) {
  return async (req, res, next) => {
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return res.status(401).json({ error: 'Sign in required' });
    try {
      req.user = await verify(match[1].trim());
      next();
    } catch (err) {
      res.status(401).json({ error: 'Sign in expired, please sign in again' });
    }
  };
}

// The browser needs the public Firebase web config (apiKey, authDomain, ...).
// It is not a secret; it identifies the Firebase project to the client SDK.
export function webConfig() {
  const raw = process.env.FIREBASE_WEB_CONFIG || '';
  if (!raw) return null;
  try {
    const cfg = JSON.parse(raw);
    const keep = ['apiKey', 'authDomain', 'projectId', 'appId', 'messagingSenderId', 'storageBucket'];
    return Object.fromEntries(keep.filter(k => cfg[k]).map(k => [k, cfg[k]]));
  } catch {
    return null;
  }
}
