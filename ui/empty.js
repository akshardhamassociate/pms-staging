import { h } from './dom.js';

export function emptyState({ title, body, actionLabel, onAction, secondaryLabel, onSecondary }) {
  return h('div', { class: 'empty' },
    h('div', { class: 'disp' }, title),
    body ? h('p', null, body) : null,
    actionLabel
      ? h('button', { class: 'btn bp', type: 'button', onclick: onAction }, actionLabel)
      : null,
    secondaryLabel
      ? h('button', { class: 'btn bs', type: 'button', onclick: onSecondary }, secondaryLabel)
      : null);
}
