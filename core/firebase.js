// Firebase init. SDK imports use bare specifiers (browser import map / npm in tests).
import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  connectFirestoreEmulator, initializeFirestore, memoryLocalCache, persistentLocalCache, persistentMultipleTabManager,
} from 'firebase/firestore';
import { connectAuthEmulator, getAuth } from 'firebase/auth';

const instances = new WeakMap();

export function initFirebase(env) {
  const app = getApps().length ? getApp() : initializeApp(env.firebaseConfig);
  if (instances.has(app)) return instances.get(app);

  let db;
  try {
    db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  } catch {
    // No IndexedDB (for example in Node tests): fall back to the in-memory cache.
    db = initializeFirestore(app, { localCache: memoryLocalCache() });
  }
  const auth = getAuth(app);

  if (env.name === 'local') {
    connectFirestoreEmulator(db, 'localhost', 8080);
    connectAuthEmulator(auth, 'http://localhost:9099', { disableWarnings: true });
  }
  const result = { app, db, auth };
  instances.set(app, result);
  return result;
}
