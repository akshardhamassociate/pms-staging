import { h } from './dom.js';
import { normalizeDriveUrl } from '../domain/validate.js';
import { previewUrlFor } from '../domain/docPreview.js';

let seq = 0;

function driveLink(href) {
  return h('a', { class: 'ov-link dp-open', href, target: '_blank', rel: 'noopener' }, 'Open in Drive');
}

// A document link with an optional in-app preview. Returns null for anything that is not a Drive link.
export function createDocPreview({ url, expanded = false } = {}) {
  const href = normalizeDriveUrl(url);
  if (!href) return null;
  const root = h('div', { class: 'dp' });
  const src = previewUrlFor(href);
  let destroyed = false;
  let toggle = null;
  let box = null;
  let caption = null;

  if (src) {
    const boxId = `dp-frame-${++seq}`;
    box = h('div', { class: 'dp-frame', id: boxId });
    toggle = h('button', { class: 'btn bg dp-toggle', type: 'button', 'aria-expanded': 'false', 'aria-controls': boxId }, 'Preview');
    const set = (open) => {
      if (destroyed) return;
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.textContent = open ? 'Hide preview' : 'Preview';
      if (open) {
        const frame = h('iframe', { title: 'Document preview', loading: 'lazy', referrerpolicy: 'no-referrer', src });
        box.replaceChildren(frame);
        caption = h('p', { class: 'dp-caption' }, "Can't see it? ", driveLink(href));
        root.insertBefore(caption, root.lastChild);
      } else {
        box.replaceChildren();
        if (caption) caption.remove();
        caption = null;
      }
    };
    toggle.addEventListener('click', () => set(toggle.getAttribute('aria-expanded') !== 'true'));
    root.append(toggle, box);
    root.append(h('div', { class: 'dp-links' }, driveLink(href)));
    if (expanded) set(true);
  } else {
    root.append(h('div', { class: 'dp-links' }, driveLink(href)));
  }

  root.destroy = () => {
    destroyed = true;
    if (box) box.replaceChildren();
    if (caption) caption.remove();
    caption = null;
  };
  return root;
}

// A stable holder for the preview of one row. set(url) keeps the current preview (and its open state) while the link is
// unchanged, and replaces it (destroying the old one) when the link changes. It returns the wrapper element, or null
// when there is nothing safe to show. destroy() removes the frame.
export function createDocSlot({ cls = '', expanded = false } = {}) {
  const el = h('div', { class: cls });
  let key = null;
  let preview = null;
  return {
    el,
    set(url) {
      const href = normalizeDriveUrl(url);
      if (href && href === key && preview) return el;
      if (preview) preview.destroy();
      preview = null;
      key = null;
      el.replaceChildren();
      if (!href) return null;
      preview = createDocPreview({ url: href, expanded });
      if (!preview) return null;
      key = href;
      el.append(preview);
      return el;
    },
    destroy() {
      if (preview) preview.destroy();
      preview = null;
      key = null;
      el.replaceChildren();
    },
  };
}
