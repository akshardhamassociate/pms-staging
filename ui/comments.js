// Comments on an item (1.2): the list (oldest first; author first name and IST time), the empty state, and a box to
// add one. Shared by the client item page and the internal editor. Comments are plain writes, so adding one never
// waits for the server and works offline: the field clears at once and Firestore's local snapshot shows the comment.
// If the write is rejected later, the text comes back with a message. Plain data in: watch(cb, onError) -> unsub,
// add(text) -> Promise. createComments(...) returns { el, destroy }.
import { h, placeChildren } from './dom.js';
import { skeleton } from './skeleton.js';
import { showToast } from './toast.js';
import { AppError, friendlyMessage } from '../core/errors.js';
import { asDate, firstName, formatDateTimeIST } from '../domain/format.js';
import { validateComment } from '../domain/validate.js';

const MAX = 2000;
const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
let seq = 0;

export function createComments({ watch, add, now = () => new Date() }) {
  const id = `cm-${++seq}`;
  let destroyed = false;
  let loaded = false;

  const list = h('div', { class: 'cm-list' });
  const empty = h('p', { class: 'mu ov-empty' }, 'No comments yet.');
  const body = h('div', null, skeleton(2));
  const loadErr = h('p', { class: 'ov-err', role: 'alert' });

  const ta = h('textarea', { id: `${id}-t`, name: 'comment', class: 'in-field', rows: '3', 'aria-describedby': `${id}-e ${id}-c` });
  const err = h('p', { class: 'in-ferr', id: `${id}-e` });
  const count = h('p', { class: 'mu cm-count', id: `${id}-c` }, `0 / ${fmt(MAX)}`);
  const sendErr = h('p', { class: 'ov-err in-err', role: 'alert' });
  const send = h('button', { type: 'button', class: 'btn bp' }, 'Comment');
  const form = h('form', { class: 'cm-form', novalidate: true },
    h('label', { class: 'lbl', for: ta.id }, 'Add a comment'), ta, err, count, sendErr, send);

  const el = h('section', { class: 'it-card cm', 'data-section': 'comments' }, h('h2', { class: 'ov-h' }, 'Comments'), body, form);

  function row(c) {
    const at = asDate(c.createdAt, null) || now(); // a pending server timestamp is "now"
    return h('div', { class: 'cm-row' },
      h('p', { class: 'cm-head' }, h('span', { class: 'cm-name' }, firstName(c.authorName, c.authorEmail)), ' ',
        h('span', { class: 'mu cm-time' }, formatDateTimeIST(at))),
      h('p', { class: 'cm-text' }, String(c.text == null ? '' : c.text)));
  }

  function onComments(items) {
    if (destroyed) return;
    loaded = true;
    const rows = (Array.isArray(items) ? items : []).filter(Boolean).map(row);
    list.replaceChildren(...rows);
    loadErr.remove();
    placeChildren(body, [rows.length ? list : empty]);
  }

  function onError(e) {
    if (destroyed) return;
    loadErr.textContent = friendlyMessage(e instanceof AppError ? e.code : 'unknown', 'load the comments');
    if (!loaded) placeChildren(body, [loadErr]);
    else if (!loadErr.isConnected) body.appendChild(loadErr);
  }

  ta.addEventListener('input', () => {
    count.textContent = `${fmt(ta.value.length)} / ${fmt(MAX)}`;
    err.textContent = '';
    ta.removeAttribute('aria-invalid');
    sendErr.textContent = '';
  });

  function submit() {
    if (destroyed) return;
    const text = ta.value;
    const problem = validateComment(text);
    sendErr.textContent = '';
    if (problem) {
      err.textContent = problem;
      ta.setAttribute('aria-invalid', 'true');
      ta.focus();
      return;
    }
    ta.value = '';
    count.textContent = `0 / ${fmt(MAX)}`;
    let p;
    try {
      p = Promise.resolve(add(text));
    } catch (e) {
      p = Promise.reject(e);
    }
    p.catch((e) => {
      if (destroyed) { // the page is gone: the failure is never silent
        showToast(friendlyMessage(e instanceof AppError ? e.code : 'unknown', 'add the comment'));
        return;
      }
      if (ta.value === '') { // never over a newer text
        ta.value = text;
        count.textContent = `${fmt(text.length)} / ${fmt(MAX)}`;
      }
      sendErr.textContent = friendlyMessage(e instanceof AppError ? e.code : 'unknown', 'add the comment');
    });
  }

  send.addEventListener('click', submit);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });

  const unsub = watch(onComments, onError);
  return {
    el,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsub();
      el.remove();
    },
  };
}
