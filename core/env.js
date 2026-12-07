// Picks the environment from the page location. Match order: local, /pms-staging, /pms.
// staging and live configs come from the Firebase console (docs/SETUP.md step 4, done 5 Dec 2026). Not secrets.
const HOST = 'akshardhamassociate.github.io';

const LOCAL = {
  name: 'local',
  basePath: '/',
  firebaseConfig: { apiKey: 'demo-key', authDomain: 'demo-pms.firebaseapp.com', projectId: 'demo-pms', appId: 'demo-app' },
};

const STAGING = {
  name: 'staging',
  basePath: '/pms-staging/',
  firebaseConfig: {
    apiKey: 'AIzaSyBcd61NN9m3jYb1UNy6rGT6133zeyGjvRQ',
    authDomain: 'akd-pms-staging.firebaseapp.com',
    projectId: 'akd-pms-staging',
    messagingSenderId: '84276333337',
    appId: '1:84276333337:web:833d4674791c4343281388',
  },
};

const LIVE = {
  name: 'live',
  basePath: '/pms/',
  firebaseConfig: {
    apiKey: 'AIzaSyDHBsjvvZpdtDeXewrwOXvQ1mmrDJK6IXM',
    authDomain: 'akd-pms-live.firebaseapp.com',
    projectId: 'akd-pms-live',
    messagingSenderId: '264387339766',
    appId: '1:264387339766:web:ac2722f4a7351b6a1253d7',
  },
};

const underPath = (pathname, base) => pathname === base.slice(0, -1) || pathname.startsWith(base);

export function getEnv({ hostname, pathname }) {
  if (hostname === 'localhost' || hostname === '127.0.0.1') return LOCAL;
  if (hostname === HOST) {
    if (underPath(pathname, STAGING.basePath)) return STAGING;
    if (underPath(pathname, LIVE.basePath)) return LIVE;
  }
  throw new Error('Unknown environment');
}

const PLACEHOLDER = 'REPLACE_FROM_SETUP';

/** True when a firebaseConfig is missing or still has the setup placeholder in any value. */
export function isPlaceholderConfig(config) {
  if (!config || typeof config !== 'object') return true;
  return Object.values(config).some((v) => v === PLACEHOLDER);
}
