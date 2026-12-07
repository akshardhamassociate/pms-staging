// Shared frame for the sign-in, no-access and setup screens: a centred card (max 380 px) on the oat background.
import { h } from '../ui/dom.js';

export function authFrame(...children) {
  return h('main', { class: 'auth-wrap' },
    h('div', { class: 'auth-card' },
      h('div', { class: 'auth-logo', 'aria-hidden': 'true' }, h('i', { class: 'ti ti-building' })),
      children));
}
