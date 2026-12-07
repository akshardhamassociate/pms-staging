import { h } from './dom.js';

export function emptyState({ title, body, actionLabel, onAction }) {
  return h('div', { class: 'empty' },
    h('div', { class: 'disp' }, title),
    body ? h('p', null, body) : null,
    actionLabel
      ? h('button', { class: 'btn bp', type: 'button', onclick: onAction }, actionLabel)
      : null);
}
