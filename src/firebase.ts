import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  signOut,
  deleteUser,
  onAuthStateChanged,
  User
} from 'firebase/auth';
import configJson from '../firebase-applet-config.json';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || configJson.apiKey,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || configJson.authDomain,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || configJson.projectId,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || configJson.storageBucket,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || configJson.messagingSenderId,
  appId: import.meta.env.VITE_FIREBASE_APP_ID || configJson.appId,
};

export const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

function isMobileBrowser(): boolean {
  return typeof navigator !== 'undefined'
    && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

export function formatAuthError(errorCode: string): string {
  switch (errorCode) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Invalid email or password. Please verify your credentials.';
    case 'auth/email-already-in-use':
      return 'An account already exists with this email address. Please sign in instead.';
    case 'auth/weak-password':
      return 'Password should be at least 6 characters long.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/requires-recent-login':
      return 'For security reasons, deleting your account requires recent authentication. Please sign out and sign in again before retrying.';
    case 'auth/popup-closed-by-user':
      return 'The Google sign-in window closed before authentication completed. Please try again.';
    case 'auth/popup-blocked':
    case 'auth/cancelled-popup-request':
      return 'Your browser blocked the Google sign-in popup. Please allow redirects and try again.';
    case 'auth/unauthorized-domain':
      return 'This website is not authorized for Firebase sign-in. Add try-agentry.vercel.app in Firebase Console → Authentication → Settings → Authorized domains.';
    case 'auth/operation-not-allowed':
      return 'Google sign-in is not enabled for this Firebase project. Enable the Google provider in Firebase Console → Authentication → Sign-in method.';
    case 'auth/invalid-api-key':
      return 'The Firebase API key is invalid or does not match this project.';
    case 'auth/network-request-failed':
      return 'Network connection failed. Please check your internet connection.';
    case 'auth/web-storage-unsupported':
      return 'This browser does not support the storage required for Google sign-in. Open Agentry in your regular browser.';
    default:
      return errorCode
        ? `Google sign-in failed (${errorCode}). Please try again.`
        : 'Google sign-in failed for an unknown reason. Please try again.';
  }
}

export async function loginWithGoogle(): Promise<User> {
  // Mobile browsers and embedded webviews commonly close or suppress OAuth
  // popups. Use the full-page Firebase redirect flow there instead.
  if (isMobileBrowser()) {
    await signInWithRedirect(auth, googleProvider);
    throw new Error('Redirecting to Google...');
  }

  try {
    const result = await signInWithPopup(auth, googleProvider);
    return result.user;
  } catch (error: any) {
    if (error?.code === 'auth/popup-blocked' || error?.code === 'auth/cancelled-popup-request') {
      await signInWithRedirect(auth, googleProvider);
      throw new Error('Redirecting to Google...');
    }
    throw error;
  }
}

export async function checkRedirectResult() {
  return await getRedirectResult(auth);
}

export async function registerWithEmail(email: string, pass: string, name?: string): Promise<User> {
  const cred = await createUserWithEmailAndPassword(auth, email, pass);
  if (name && cred.user) {
    await updateProfile(cred.user, { displayName: name });
  }
  return cred.user;
}

export async function loginWithEmail(email: string, pass: string): Promise<User> {
  const cred = await signInWithEmailAndPassword(auth, email, pass);
  return cred.user;
}

export async function logoutUser(): Promise<void> {
  const user = auth.currentUser;
  if (user) {
    const idToken = await user.getIdToken();
    let assertionResponse: Response;
    try {
      assertionResponse = await fetch('/api/auth/dsh-assertion', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: idToken }),
      });
    } catch {
      throw new Error('Could not reach Agentry to authorize DSH session revocation. You are still signed in.');
    }
    if (!assertionResponse.ok) {
      throw new Error('Could not authorize DSH session revocation. You are still signed in.');
    }
    const { assertion } = await assertionResponse.json();
    if (typeof assertion !== 'string' || !assertion) {
      throw new Error('Agentry returned an invalid revocation assertion. You are still signed in.');
    }
    let response: Response;
    try {
      response = await fetch('https://saadpie1-qwen-0-8.hf.space/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assertion }),
      });
    } catch {
      throw new Error('Could not reach DSH to revoke your session. You are still signed in.');
    }
    if (!response.ok) {
      let reason = `HTTP ${response.status}`;
      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const payload = await response.json().catch(() => ({}));
        if (typeof payload?.error === 'string') reason = payload.error;
      } else {
        // Do not surface arbitrary HTML or proxy pages to the user.
        reason += contentType ? ` (${contentType.split(';')[0]})` : '';
      }
      throw new Error('Could not safely sign out of DSH: ' + reason + '. You are still signed in.');
    }
  }
  await signOut(auth);
}

export async function deprovisionUser(user: User): Promise<{ ok: boolean; error?: string }> {
  try {
    const idToken = await user.getIdToken();
    const assertionResponse = await fetch('/api/auth/dsh-assertion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id_token: idToken }),
    });
    if (!assertionResponse.ok) {
      return { ok: false, error: 'Could not authorize DSH deprovisioning. Your Firebase account was not deleted.' };
    }
    const { assertion } = await assertionResponse.json();
    if (typeof assertion !== 'string' || !assertion) {
      return { ok: false, error: 'Agentry returned an invalid deprovision assertion. Your Firebase account was not deleted.' };
    }
    const res = await fetch('https://saadpie1-qwen-0-8.hf.space/api/auth/deprovision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assertion }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        error: data?.error || 'DSH user-data deletion is not available. Your Firebase account was not deleted.',
      };
    }
    return { ok: true };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'Network error while contacting the DSH deprovision service.',
    };
  }
}

export async function deleteFirebaseAccount(user: User): Promise<{ ok: boolean; error?: string }> {
  try {
    await deleteUser(user);
    return { ok: true };
  } catch (err: any) {
    const formatted = formatAuthError(err?.code || '');
    return {
      ok: false,
      error: formatted !== 'Google sign-in failed for an unknown reason. Please try again.' ? formatted : (err?.message || 'Failed to delete user account.'),
    };
  }
}
