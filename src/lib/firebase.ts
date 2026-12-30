import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from 'firebase/auth';
import defaultFirebaseConfig from '../../firebase-applet-config.json';

const envMeta = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};

const rawApiKey = (envMeta.VITE_FIREBASE_API_KEY ?? '').trim();
const rawAuthDomain = (envMeta.VITE_FIREBASE_AUTH_DOMAIN ?? '').trim();
const rawProjectId = (envMeta.VITE_FIREBASE_PROJECT_ID ?? '').trim();

const firebaseConfig = {
  ...defaultFirebaseConfig,
  ...(rawApiKey.startsWith('AIza') ? { apiKey: rawApiKey } : {}),
  ...(rawAuthDomain.includes('.') ? { authDomain: rawAuthDomain } : {}),
  ...(/^[a-z][a-z0-9-]{4,29}$/i.test(rawProjectId) ? { projectId: rawProjectId } : {}),
};

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();

export const signInWithGoogle = () => signInWithPopup(auth, googleAuthProvider);
export const logOut = () => signOut(auth);

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Authentication required. Run `login` to authenticate with Google.');
  }
  const token = await user.getIdToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(input, { ...init, headers });
}
