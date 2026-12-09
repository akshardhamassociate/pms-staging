// Picks the environment from the page location. Match order: local, /pms-staging, /pms.
// staging and live configs come from the Firebase console (docs/SETUP.md step 4, done 5 Dec 2026). Not secrets.
const HOST = 'akshardhamassociate.github.io';

const LOCAL = {
  name: 'local',
  basePath: '/',
  firebaseConfig: { apiKey: 'demo-key', authDomain: 'demo-pms.firebaseapp.com', projectId: 'demo-pms', appId: 'demo-app' },
  drive: null, // no Google Drive upload locally: the paste field is all there is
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
  // Google Drive upload (public browser config, referrer-restricted; not secrets). appId is the project number.
  drive: {
    apiKey: 'AIzaSyCUi_PWlYKZAhkCTJBfkgwc5uFJSu_i5K4',
    clientId: '84276333337-pfsk1sjpph60mbkj9harev4t4lv1432m.apps.googleusercontent.com',
    appId: '84276333337',
    folderId: '1dbsJaNtruV0awOkSMfRxIii0DlIJvaoW',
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
  drive: {
    apiKey: 'AIzaSyDexjgyA27AGP1rUHD7KxFk71roLIxaI6o',
    clientId: '264387339766-qkfgvsnnlf006uguq75c6uln2cvdop7q.apps.googleusercontent.com',
    appId: '264387339766',
    folderId: '12Er09w41Myd4NbCsuDJ3gG4oe6aZ4GOJ',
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
