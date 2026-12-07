// Tiny DOM builder. Strings and numbers become text nodes; never uses innerHTML.
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') {
      el.className = value;
    } else if (key === 'style') {
      el.setAttribute('style', value);
    } else if (key.startsWith('on')) {
      if (typeof value !== 'function') throw new TypeError('h(): ' + key + ' must be a function');
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else {
      el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  appendChildren(el, children);
  return el;
}

function appendChildren(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) appendChildren(el, child);
    else if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
}

// Makes `nodes` the children of `parent`, in order, removing any others. Nodes already in the right place are
// not moved: re-inserting a node restarts its CSS animation and drops keyboard focus.
export function placeChildren(parent, nodes) {
  const keep = new Set(nodes);
  for (const child of [...parent.childNodes]) {
    if (!keep.has(child)) child.remove();
  }
  let ref = parent.firstChild;
  for (const node of nodes) {
    if (node === ref) ref = ref.nextSibling;
    else parent.insertBefore(node, ref);
  }
}

// ------------------------------------------------------------ unsaved work (Task 15)
// A form (or field) holding text the user has not saved carries data-unsaved="true", so a forced update never
// reloads over it (core/boot.js asks hasUnsavedWork before reloading).
const TEXT_TYPES = new Set(['', 'text', 'url', 'email', 'search', 'tel', 'number', 'date']);

const isTextField = (el) => el.tagName === 'TEXTAREA'
  || (el.tagName === 'INPUT' && TEXT_TYPES.has((el.getAttribute('type') || '').toLowerCase()));

/** True when a text-like input or textarea inside `root` (or `root` itself) holds non-blank text. */
export function hasTypedText(root) {
  const fields = [...(isTextField(root) ? [root] : []), ...root.querySelectorAll('input, textarea')];
  return fields.some((el) => isTextField(el) && String(el.value).trim() !== '');
}

/** Sets or removes data-unsaved="true" on `el`. */
export function setUnsaved(el, on) {
  if (on) el.setAttribute('data-unsaved', 'true');
  else el.removeAttribute('data-unsaved');
}

/**
 * Keeps data-unsaved on `el` in step with isDirty() (default: hasTypedText) on every input and change inside it.
 * Returns sync(), to call after a programmatic change (a save that clears the form, a removed list row).
 */
export function trackUnsaved(el, isDirty = () => hasTypedText(el)) {
  const sync = () => setUnsaved(el, !!isDirty());
  el.addEventListener('input', sync);
  el.addEventListener('change', sync);
  return sync;
}

/** True while anything in the document is marked as unsaved work. */
export function hasUnsavedWork(doc = globalThis.document) {
  return !!(doc && doc.querySelector('[data-unsaved="true"]'));
}
