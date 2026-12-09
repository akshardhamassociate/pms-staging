import { normalizeDriveUrl } from './validate.js';

const ID = '[A-Za-z0-9_-]+';
const FILE_PATH = new RegExp(`^/file/d/(${ID})(?:/|$)`);
const DOC_PATH = new RegExp(`^/(document|spreadsheets|presentation)/d/(${ID})(?:/|$)`);
const ID_ONLY = new RegExp(`^${ID}$`);

// Maps a stored Drive or Docs link to Drive's embeddable /preview URL, or null when there is no preview form.
export function previewUrlFor(url) {
  const normalized = normalizeDriveUrl(url);
  if (!normalized) return null;
  const u = new URL(normalized);
  if (u.hostname === 'drive.google.com') {
    const m = FILE_PATH.exec(u.pathname);
    if (m) return `https://drive.google.com/file/d/${m[1]}/preview`;
    if (u.pathname === '/open') {
      const id = u.searchParams.get('id');
      if (id && ID_ONLY.test(id)) return `https://drive.google.com/file/d/${id}/preview`;
    }
    return null;
  }
  if (u.hostname === 'docs.google.com') {
    const m = DOC_PATH.exec(u.pathname);
    if (m) return `https://docs.google.com/${m[1]}/d/${m[2]}/preview`;
  }
  return null;
}
