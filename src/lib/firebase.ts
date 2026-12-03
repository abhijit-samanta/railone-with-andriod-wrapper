import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  signInAnonymously,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

export const auth = getAuth(app);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const googleAuthProvider = new GoogleAuthProvider();
googleAuthProvider.setCustomParameters({ prompt: 'select_account' });

export type FirestoreConnectionStatus = 'checking' | 'connected' | 'offline';

let currentStatus: FirestoreConnectionStatus = 'checking';
const statusListeners = new Set<(status: FirestoreConnectionStatus) => void>();

function updateConnectionStatus(next: FirestoreConnectionStatus): void {
  currentStatus = next;
  for (const listener of statusListeners) {
    listener(next);
  }
}

export function getFirestoreConnectionStatus(): FirestoreConnectionStatus {
  return currentStatus;
}

export function subscribeFirestoreStatus(
  listener: (status: FirestoreConnectionStatus) => void
): () => void {
  statusListeners.add(listener);
  listener(currentStatus);
  return () => {
    statusListeners.delete(listener);
  };
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<FirestoreConnectionStatus> {
  updateConnectionStatus('checking');
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    updateConnectionStatus('connected');
    return 'connected';
  } catch (error) {
    const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (msg.includes('the client is offline') || msg.includes('unavailable')) {
      console.error('Please check your Firebase configuration.');
      updateConnectionStatus('offline');
      return 'offline';
    }
    // A permission-denied response from Firestore server still proves live server reachability
    updateConnectionStatus('connected');
    return 'connected';
  }
}

void testConnection();
void getRedirectResult(auth).catch(() => {
  // ignore redirect errors when no redirect flow is active
});

export function formatFirebaseAuthError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string })?.code || '';
  if (code === 'auth/popup-closed-by-user' || raw.includes('popup-closed-by-user')) {
    return 'Google sign-in window was closed before completing.';
  }
  if (code === 'auth/popup-blocked' || raw.includes('popup-blocked')) {
    return 'Popup was blocked by the browser. Please allow popups for this site and click Connect Firebase again.';
  }
  if (code === 'auth/unauthorized-domain' || raw.includes('unauthorized-domain')) {
    return `Domain "${window.location.hostname}" is not authorized in Firebase Auth. Open the authorized preview URL or add it in Firebase Console.`;
  }
  if (
    code === 'auth/operation-not-supported-in-this-environment' ||
    raw.includes('operation-not-supported-in-this-environment')
  ) {
    return 'Google sign-in requires HTTPS context or Firebase Hosting URL.';
  }
  if (code === 'auth/network-request-failed' || raw.includes('network-request-failed')) {
    return 'Network error reaching Firebase Auth. Please check your internet connection.';
  }
  if (
    code === 'auth/operation-not-allowed' ||
    code === 'auth/admin-restricted-operation' ||
    raw.includes('operation-not-allowed') ||
    raw.includes('admin-restricted-operation')
  ) {
    return 'Anonymous sign-in is disabled in Firebase Console. Enable Authentication -> Sign-in method -> Anonymous.';
  }
  return raw || 'Unable to connect Google / Firebase account. Please try again.';
}

let pendingAnonymousSignIn: Promise<User> | null = null;

export async function ensureAnonymousFirebaseUser(): Promise<User> {
  if (auth.currentUser) {
    return auth.currentUser;
  }
  if (!pendingAnonymousSignIn) {
    pendingAnonymousSignIn = signInAnonymously(auth)
      .then((credential) => credential.user)
      .catch((err) => {
        const code = (err as { code?: string })?.code || '';
        if (
          code === 'auth/operation-not-allowed' ||
          code === 'auth/admin-restricted-operation'
        ) {
          throw new Error(
            'Anonymous sign-in is not enabled yet in Firebase Console (Authentication -> Sign-in method -> Anonymous).'
          );
        }
        throw err;
      })
      .finally(() => {
        pendingAnonymousSignIn = null;
      });
  }
  return pendingAnonymousSignIn;
}

export async function signInWithGoogle(): Promise<User> {
  try {
    const credential = await signInWithPopup(auth, googleAuthProvider);
    await testConnection();
    return credential.user;
  } catch (err) {
    const code = (err as { code?: string })?.code || '';
    if (
      code === 'auth/operation-not-supported-in-this-environment' ||
      code === 'auth/popup-blocked'
    ) {
      await signInWithRedirect(auth, googleAuthProvider);
      // Redirect navigates away; return currentUser if immediately available
      if (auth.currentUser) return auth.currentUser;
    }
    throw err;
  }
}

export async function signOutFirebase(): Promise<void> {
  await signOut(auth);
}

export { firebaseConfig };
