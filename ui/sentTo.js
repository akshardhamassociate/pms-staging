// "Sent to {name}" with the assignee's "Mark as seen" (1.2), shared by the client item page and the internal editor.
// Mark as seen is a plain write that works offline: the button is replaced by a quiet "Seen" at once and the
// promise is never awaited. If it is rejected, the button comes back with a toast. update({ item, name, isAssignee })
// applies the latest snapshot; the line is hidden while the item has no assignee.
import { h } from './dom.js';
import { showToast } from './toast.js';
import { AppError, friendlyMessage } from '../core/errors.js';

export function createSentTo({ onMarkSeen }) {
  const text = h('span', { class: 'st-text' });
  const seenEl = h('span', { class: 'mu st-seen' }, 'Seen');
  const markBtn = h('button', { type: 'button', class: 'btn bg st-mark' }, 'Mark as seen');
  const el = h('p', { class: 'st-line', hidden: true }, text);
  let destroyed = false;
  let seenLocal = false; // set at click, so the button goes at once even when the server has not answered
  let key = '';
  let last = { item: null, name: '', isAssignee: false };

  function render() {
    const { item, name, isAssignee } = last;
    const assignee = item && typeof item.assigneeEmail === 'string' ? item.assigneeEmail.trim() : '';
    el.hidden = !assignee;
    if (!assignee) return;
    text.textContent = `Sent to ${name || assignee}`;
    const seen = item.seenAt != null || seenLocal;
    const nodes = [text];
    if (isAssignee) nodes.push(' ', seen ? seenEl : markBtn);
    el.replaceChildren(...nodes);
  }

  markBtn.addEventListener('click', () => {
    if (destroyed || seenLocal) return;
    seenLocal = true;
    render();
    let p;
    try {
      p = Promise.resolve(onMarkSeen());
    } catch (e) {
      p = Promise.reject(e);
    }
    p.catch((e) => {
      seenLocal = false;
      if (destroyed) {
        showToast(friendlyMessage(e instanceof AppError ? e.code : 'unknown', 'mark this as seen'));
        return;
      }
      render();
      showToast(friendlyMessage(e instanceof AppError ? e.code : 'unknown', 'mark this as seen'));
    });
  });

  return {
    el,
    update(next) {
      if (destroyed) return;
      last = next;
      const item = next.item || {};
      // A new version or a new assignee starts "unseen" again (the data layer clears seenAt).
      const k = `${item.assigneeEmail || ''}|${item.currentVersion}`;
      if (k !== key) { key = k; seenLocal = false; }
      render();
    },
    destroy() {
      destroyed = true;
      el.remove();
    },
  };
}
