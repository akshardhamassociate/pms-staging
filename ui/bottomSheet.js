import { h } from './dom.js';

const EXIT_MS = 450;
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), '
  + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Open sheets, bottom to top. Escape and the focus trap act on the top-most sheet only.
const stack = [];

function onDocKey(e) {
  // A panel someone removed from the page without close() is dropped, so it cannot swallow Escape.
  while (stack.length && !stack[stack.length - 1].panel.isConnected) stack.pop();
  if (stack.length === 0) {
    document.removeEventListener('keydown', onDocKey);
    return;
  }
  stack[stack.length - 1].onKey(e);
}

export function openBottomSheet(contentEl, { onClose } = {}) {
  const previousFocus = document.activeElement;
  let closed = false;

  const scrim = h('div', { class: 'sheet-scrim', onclick: () => close() });
  const panel = h('div', { class: 'sheet-panel', role: 'dialog', 'aria-modal': 'true', tabindex: '-1' },
    h('div', { class: 'sheet-handle' }),
    contentEl);

  function focusables() {
    return [...panel.querySelectorAll(FOCUSABLE)].filter((el) => !el.closest('[inert]'));
  }

  function trapTab(e) {
    const list = focusables();
    if (list.length === 0) {
      e.preventDefault();
      panel.focus();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (!panel.contains(active)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && (active === first || active === panel)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  const entry = {
    panel,
    onKey(e) {
      if (e.key === 'Escape') close();
      else if (e.key === 'Tab') trapTab(e);
    },
  };

  function close() {
    if (closed) return;
    closed = true;
    const i = stack.indexOf(entry);
    if (i !== -1) stack.splice(i, 1);
    if (stack.length === 0) document.removeEventListener('keydown', onDocKey);
    scrim.classList.remove('open');
    panel.classList.remove('open');
    setTimeout(() => {
      scrim.remove();
      panel.remove();
    }, EXIT_MS);
    if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
    if (onClose) onClose();
  }

  document.body.append(scrim, panel);
  if (stack.length === 0) document.addEventListener('keydown', onDocKey);
  stack.push(entry);
  // Force a reflow so the closed state is painted before the open transition starts.
  void panel.offsetHeight;
  scrim.classList.add('open');
  panel.classList.add('open');
  panel.focus();

  return { close };
}
