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
  sendEmailVerification,
  reload,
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

export const AGENTRY_AUTH_API_BASE_URL = import.meta.env.VITE_AGENTRY_AUTH_API_BASE_URL || 'https://try-agentry.vercel.app';
export function agentryAuthApiUrl(path: string): string {
  return new URL(path, AGENTRY_AUTH_API_BASE_URL).toString();
}
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

function isMobileBrowser(): boolean {
  return typeof navigator !== 'undefined'
    && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

function diagnosticError(prefix: string, response: Response, payload: any, stage: string): Error {
  const code = typeof payload?.error === 'string' ? payload.error : 'RESPONSE_ERROR_CODE_MISSING';
  const requestId = typeof payload?.request_id === 'string' ? payload.request_id : response.headers.get('x-request-id');
  const upstream = Number.isInteger(payload?.upstream_status) ? `, upstream HTTP ${payload.upstream_status}` : '';
  const upstreamCode = typeof payload?.upstream_code === 'string' ? `, upstream code ${payload.upstream_code}` : '';
  const request = requestId ? `, request ${requestId}` : '';
  return new Error(`${prefix} [${stage}] HTTP ${response.status}: ${code}${upstream}${upstreamCode}${request}`);
}

async function responsePayload(response: Response): Promise<any> {
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return { error: 'NON_JSON_RESPONSE', content_type: contentType.split(';')[0] || 'unknown' };
  }
  try { return await response.json(); }
  catch { return { error: 'RESPONSE_JSON_PARSE_FAILED' }; }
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
      return 'This website is not authorized for Firebase sign-in. Add the current website domain in Firebase Console → Authentication → Settings → Authorized domains.';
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

export async function sendVerificationEmail(user: User): Promise<void> {
  await sendEmailVerification(user);
}

export async function refreshEmailVerification(user: User): Promise<boolean> {
  await reload(user);
  await user.getIdToken(true);
  return user.emailVerified;
}

export async function loginWithEmail(email: string, pass: string): Promise<User> {
  const cred = await signInWithEmailAndPassword(auth, email, pass);
  return cred.user;
}

export async function logoutUser(): Promise<void> {
  const user = auth.currentUser;
  if (user) {
    let idToken: string;
    try { idToken = await user.getIdToken(); }
    catch (error: any) {
      throw new Error(`SIGNOUT_ID_TOKEN_FAILED: ${error?.code || error?.name || 'UNKNOWN_ERROR'}`);
    }

    let assertionResponse: Response;
    try {
      assertionResponse = await fetch(agentryAuthApiUrl('/api/auth/dsh-assertion'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: idToken }),
      });
    } catch (error: any) {
      console.error('[signout] assertion request network failure', { code: error?.code, name: error?.name });
      throw new Error(`AGENTRY_ASSERTION_NETWORK_ERROR: ${error?.name || 'NetworkError'}`);
    }
    const assertionPayload = await responsePayload(assertionResponse);
    if (!assertionResponse.ok) {
      console.error('[signout] assertion issuance failed', {
        status: assertionResponse.status, error: assertionPayload?.error,
        stage: assertionPayload?.stage, request_id: assertionPayload?.request_id,
        upstream_status: assertionPayload?.upstream_status, upstream_code: assertionPayload?.upstream_code,
      });
      throw diagnosticError('AGENTRY_ASSERTION_FAILED', assertionResponse, assertionPayload,
        typeof assertionPayload?.stage === 'string' ? assertionPayload.stage : 'assertion_endpoint');
    }
    const assertion = assertionPayload?.assertion;
    if (typeof assertion !== 'string' || !assertion) {
      throw new Error('AGENTRY_ASSERTION_RESPONSE_INVALID: HTTP 200 without a usable assertion');
    }

    let response: Response;
    try {
      response = await fetch('https://saadpie1-qwen-0-8.hf.space/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assertion }),
      });
    } catch (error: any) {
      console.error('[signout] DSH logout network failure', { code: error?.code, name: error?.name });
      throw new Error(`DSH_LOGOUT_NETWORK_ERROR: ${error?.name || 'NetworkError'}`);
    }
    const payload = await responsePayload(response);
    if (!response.ok) {
      console.error('[signout] DSH logout rejected', {
        status: response.status, error: payload?.error,
        stage: payload?.stage, request_id: payload?.request_id,
        upstream_status: payload?.upstream_status, upstream_code: payload?.upstream_code,
      });
      throw diagnosticError('DSH_LOGOUT_FAILED', response, payload,
        typeof payload?.stage === 'string' ? payload.stage : 'dsh_logout');
    }
    if (payload?.ok !== true) {
      throw new Error('DSH_LOGOUT_RESPONSE_INVALID: successful HTTP response did not confirm revocation');
    }
  }
  await signOut(auth);
}

export async function deprovisionUser(user: User): Promise<{ ok: boolean; error?: string }> {
  try {
    const idToken = await user.getIdToken();
    const assertionResponse = await fetch(agentryAuthApiUrl('/api/auth/dsh-assertion'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id_token: idToken }),
    });
    const assertionPayload = await responsePayload(assertionResponse);
    if (!assertionResponse.ok) {
      return { ok: false, error: diagnosticError('AGENTRY_ASSERTION_FAILED', assertionResponse, assertionPayload,
        typeof assertionPayload?.stage === 'string' ? assertionPayload.stage : 'assertion_endpoint').message };
    }
    const assertion = assertionPayload?.assertion;
    if (typeof assertion !== 'string' || !assertion) {
      return { ok: false, error: 'AGENTRY_ASSERTION_RESPONSE_INVALID: no assertion was returned.' };
    }
    const res = await fetch('https://saadpie1-qwen-0-8.hf.space/api/auth/deprovision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assertion }),
    });
    const data = await responsePayload(res);
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        error: diagnosticError('DSH_DEPROVISION_FAILED', res, data, 'dsh_deprovision').message,
      };
    }
    return { ok: true };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || `NETWORK_ERROR: ${err?.name || 'UnknownError'}`,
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
