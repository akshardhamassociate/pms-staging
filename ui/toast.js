import { h } from './dom.js';

const PLAIN_MS = 3000;
const ACTION_MS = 5000;

let container = null;
let current = null;
let timer = null;

export function initToasts(el) {
  container = el;
}

function hide() {
  clearTimeout(timer);
  timer = null;
  if (current) current.remove();
  current = null;
}

export function showToast(message, opts = {}) {
  if (!container) throw new Error('showToast called before initToasts(container)');
  hide();
  const { actionLabel, onAction } = opts;
  const toast = h('div', { class: 'toast fi', role: 'status' }, h('span', null, message));
  if (actionLabel) {
    let used = false;
    toast.appendChild(h('button', {
      class: 'btn bg',
      type: 'button',
      onclick: () => {
        if (used) return;
        used = true;
        hide();
        if (onAction) onAction();
      },
    }, actionLabel));
  }
  container.insertBefore(toast, container.firstChild);
  current = toast;
  timer = setTimeout(hide, actionLabel ? ACTION_MS : PLAIN_MS);
}
