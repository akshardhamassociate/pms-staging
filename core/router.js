// Hash router. Routes: #/overview (default for '', '#', '#/' and any unknown hash), #/work, #/item/:id, #/inputs,
// #/activity, #/internal/items, #/internal/items/:id, #/internal/inputs, #/internal/send. A query string after the path (?a=b) is
// parsed into route.query. Internal routes are for the admin and internal roles only: anyone else is sent to
// #/overview with location.replace (no history entry) and the internal route is never rendered.

const INTERNAL_ROLES = ['admin', 'internal'];
const INTERNAL_ROUTES = ['internalItems', 'internalItem', 'internalInputs', 'internalSend'];
const OVERVIEW_HASH = '#/overview';

const STATIC = {
  overview: 'overview',
  work: 'work',
  inputs: 'inputs',
  activity: 'activity',
  'internal/items': 'internalItems',
  'internal/inputs': 'internalInputs',
  'internal/send': 'internalSend',
};

export const isInternalRoute = (name) => INTERNAL_ROUTES.includes(name);
export const canSeeInternal = (role) => INTERNAL_ROLES.includes(role);

function parseQuery(text) {
  const query = {};
  if (!text) return query;
  for (const [k, v] of new URLSearchParams(text)) query[k] = v;
  return query;
}

// A decoded id, or null when it is empty, malformed or contains a slash.
function decodeId(raw) {
  try {
    const id = decodeURIComponent(raw);
    return id && !id.includes('/') ? id : null;
  } catch {
    return null;
  }
}

/** parseRoute('#/item/abc?x=1') -> { name: 'item', params: { id: 'abc' }, query: { x: '1' } } */
export function parseRoute(hash) {
  const text = typeof hash === 'string' ? hash.replace(/^#/, '') : '';
  const q = text.indexOf('?');
  const path = (q === -1 ? text : text.slice(0, q)).replace(/^\//, '');
  const query = parseQuery(q === -1 ? '' : text.slice(q + 1));
  const route = (name, params = {}) => ({ name, params, query });

  if (Object.hasOwn(STATIC, path)) return route(STATIC[path]);
  let m = /^item\/([^/]+)$/.exec(path);
  if (m) {
    const id = decodeId(m[1]);
    if (id) return route('item', { id });
  }
  m = /^internal\/items\/([^/]+)$/.exec(path);
  if (m) {
    const id = decodeId(m[1]);
    if (id) return route('internalItem', { id });
  }
  return route('overview');
}

const routeKey = (r) => JSON.stringify([r.name, r.params, r.query]);

/**
 * createRouter({ window, role, onRoute }) -> { start(), navigate(hash), setRole(role), stop() }.
 * onRoute(route) runs for every route change, never twice in a row for the same route, and never for an internal
 * route the role may not see.
 */
export function createRouter({ window: win, role, onRoute }) {
  let currentRole = role;
  let lastKey = null;
  let started = false;

  function show(route) {
    const key = routeKey(route);
    if (key === lastKey) return;
    lastKey = key;
    onRoute(route);
  }

  function handle() {
    if (!started) return;
    const route = parseRoute(win.location.hash);
    if (isInternalRoute(route.name) && !canSeeInternal(currentRole)) {
      win.location.replace(OVERVIEW_HASH);
      // Browsers fire hashchange for the replace; showing overview here as well keeps this independent of that,
      // and the duplicate is ignored by the route key.
      show(parseRoute(OVERVIEW_HASH));
      return;
    }
    show(route);
  }

  return {
    start() {
      if (started) return;
      started = true;
      win.addEventListener('hashchange', handle);
      handle();
    },
    navigate(hash) {
      if (!started) return;
      if (win.location.hash === hash) handle();
      else win.location.hash = hash; // fires hashchange
    },
    setRole(next) {
      currentRole = next;
      handle();
    },
    stop() {
      if (!started) return;
      started = false;
      win.removeEventListener('hashchange', handle);
    },
  };
}
