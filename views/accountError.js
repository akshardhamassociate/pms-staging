import { h } from '../ui/dom.js';
import { authFrame } from './authShell.js';

export function renderAccountError(root, { onRetry }) {
  root.replaceChildren(authFrame(
    h('h1', null, "Couldn't load your account"),
    h('p', { class: 'mu auth-sub', role: 'alert' }, 'Check your connection and try again.'),
    h('button', { type: 'button', class: 'auth-btn auth-btn-line', onClick: () => onRetry() }, 'Try again'),
  ));
}
