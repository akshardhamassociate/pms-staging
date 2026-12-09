// Upload document button for a Drive link field (1.1) and the live preview under that field.
import { h } from './dom.js';
import { createDocPreview } from './docPreview.js';
import { normalizeDriveUrl } from '../domain/validate.js';
import { OFFLINE_ACTION } from '../core/errors.js';

const LABEL = 'Upload document';
const BUSY = 'Opening Google Drive…';
const CANCELLED = 'Upload cancelled.';
let seq = 0;
const PREVIEW_DEBOUNCE_MS = 300;
const FAILED = "Couldn't open Google Drive. Paste a link instead.";

/**
 * The Upload document button, its caption and a status line, for an existing link input. Returns null when there is
 * no usable drive. The element carries setOnline(bool) and destroy().
 */
export function createDriveUpload({ drive, email, input, online = () => true, onFilled } = {}) {
  if (!drive || !drive.available || !input) return null;
  let destroyed = false;
  let busy = false;
  let isOnline = !!online();
  let locked = false;
  const n = ++seq;

  const btn = h('button', { type: 'button', class: 'btn bs du-btn' }, LABEL);
  const caption = h('p', { class: 'mu ip-hint du-caption', id: `du-cap-${n}` }, `Uploads go to the project folder. Use the Google account ${email}.`);
  const status = h('p', { class: 'mu du-status', id: `du-st-${n}`, role: 'status' });
  const offNote = h('p', { class: 'ip-offline', role: 'status' }, OFFLINE_ACTION);
  const root = h('div', { class: 'du' }, btn, caption, status);

  // Warm up Google's scripts so the first tap can open the popup at once; a failure here is harmless.
  const warm = () => { if (isOnline && drive.preload) drive.preload(); };
  const refresh = () => {
    btn.disabled = busy || locked || !isOnline;
    btn.textContent = busy ? BUSY : LABEL;
    if (isOnline) offNote.remove();
    else if (!offNote.isConnected) root.append(offNote);
  };

  const onEdit = () => { if (!destroyed) status.textContent = ''; };
  input.addEventListener('input', onEdit);

  btn.addEventListener('click', async () => {
    if (destroyed || busy || locked || !isOnline) return;
    busy = true;
    status.textContent = '';
    refresh();
    let result;
    try {
      result = await drive.pick({ loginHint: email });
    } catch {
      result = null;
    }
    if (destroyed) return;
    busy = false;
    refresh();
    if (result && result.url) {
      input.value = result.url;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      status.textContent = '';
      if (onFilled) onFilled(result.url);
    } else if (result && result.cancelled) {
      status.textContent = CANCELLED;
    } else {
      status.textContent = FAILED;
    }
  });

  root.setOnline = (v) => { if (destroyed) return; isOnline = !!v; refresh(); warm(); };
  root.setLocked = (v) => { if (destroyed) return; locked = !!v; refresh(); };
  root.captionId = caption.id;
  root.statusId = status.id;
  root.destroy = () => {
    destroyed = true;
    input.removeEventListener('input', onEdit);
    if (busy && drive.cancel) drive.cancel();
  };
  refresh();
  warm();
  return root;
}

/**
 * Keeps an expanded document preview in host that follows the link in input. Returns { refresh(), destroy() }:
 * call refresh() after changing input.value from code.
 */
export function attachLivePreview(input, host) {
  let current = null;
  let shown = null;
  let destroyed = false;
  const clear = () => {
    if (current) current.destroy();
    if (current) current.remove();
    current = null;
    shown = null;
  };
  let timer = null;
  const cancel = () => { if (timer) clearTimeout(timer); timer = null; };
  const refresh = () => {
    cancel();
    if (destroyed) return;
    const href = normalizeDriveUrl(input.value);
    if (href === shown) return;
    clear();
    if (!href) return;
    const el = createDocPreview({ url: input.value, expanded: true });
    if (!el) return;
    current = el;
    shown = href;
    host.append(el);
  };
  // Typed text waits for a pause; a paste (and, through refresh(), an upload fill) shows at once.
  const onInput = (e) => {
    if (e && e.inputType === 'insertFromPaste') { refresh(); return; }
    cancel();
    timer = setTimeout(refresh, PREVIEW_DEBOUNCE_MS);
  };
  input.addEventListener('input', onInput);
  return {
    refresh,
    destroy() {
      destroyed = true;
      cancel();
      input.removeEventListener('input', onInput);
      clear();
    },
  };
}
