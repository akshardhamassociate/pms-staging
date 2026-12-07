// Stand-in for the views that come in Tasks 13 and 14: only the page heading, so navigation works end to end.
import { h } from '../ui/dom.js';

/** renderPlaceholder(main, { title }) -> cleanup */
export function renderPlaceholder(main, { title }) {
  const page = h('div', { class: 'page' }, h('h1', { class: 'page-title' }, title));
  main.replaceChildren(page);
  return () => page.remove();
}
