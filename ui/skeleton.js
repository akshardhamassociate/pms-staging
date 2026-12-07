import { h } from './dom.js';

export function skeleton(lines) {
  const el = h('div', { class: 'skeleton', 'aria-hidden': 'true' });
  for (let i = 0; i < lines; i++) el.appendChild(h('div', { class: 'skeleton-line' }));
  return el;
}
