import { h } from '../ui/dom.js';
import { friendlyMessage } from '../core/errors.js';
import { authFrame } from './authShell.js';

export function renderNoAccess(root, { onSignOut }) {
  root.replaceChildren(authFrame(
    h('h1', null, 'No access'),
    h('p', { class: 'mu auth-sub', role: 'alert' }, friendlyMessage('no_access')),
    h('button', { type: 'button', class: 'auth-btn auth-btn-line', onClick: () => onSignOut() }, 'Sign in with a different account'),
  ));
}
