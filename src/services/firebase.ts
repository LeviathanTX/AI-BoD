/**
 * Firebase sign-in for AI-BoD. The web settings (API key, project and so on) are public by design and are read
 * from our own server at /api/auth/config, so nothing about sign-in is baked into the build.
 */
import { initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';

let ready: Promise<Auth> | null = null;

async function loadAuth(): Promise<Auth> {
  const r = await fetch('/api/auth/config');
  if (!r.ok) throw new Error('Sign-in is not available right now.');
  const config = await r.json();
  const app: FirebaseApp = initializeApp(config);
  return getAuth(app);
}

/** The Firebase Auth instance, created once on first use. */
export function firebaseAuth(): Promise<Auth> {
  if (!ready) {
    ready = loadAuth().catch(err => {
      ready = null; // let a later call try again
      throw err;
    });
  }
  return ready;
}

/** The signed-in user's ID token, or null when nobody is signed in. */
export async function getIdToken(forceRefresh = false): Promise<string | null> {
  const auth = await firebaseAuth();
  await auth.authStateReady();
  return auth.currentUser ? auth.currentUser.getIdToken(forceRefresh) : null;
}
