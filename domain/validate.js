// Pure validation for the PMS. No Firebase imports. The limits here are
// mirrored by hand in Firestore security rules, so keep them exact.

export const ITEM_TYPES = ['sop', 'position_contract', 'brain', 'template', 'other'];
const DRIVE_HOSTS = ['drive.google.com', 'docs.google.com'];
const DRIVE_MSG = 'Paste a Google Drive or Google Docs link';
const MAX_DRIVE_URL = 2000; // the rules' driveUrlOk caps the stored link at 2,000 characters

const len = (v) => (typeof v === 'string' ? v.trim().length : 0);

export function isValidYmd(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function normalizeDriveUrl(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s || /\s/.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.port) return null;
  if (!DRIVE_HOSTS.includes(u.hostname)) return null;
  const url = `https://${u.hostname}${u.pathname}${u.search}${u.hash}`;
  return url.length > MAX_DRIVE_URL ? null : url;
}

export function validateNote(text) {
  const n = len(text);
  if (n === 0) return 'Add a note so the team knows what to change';
  if (n > 2000) return 'Keep the note under 2,000 characters';
  return null;
}

function titleError(title) {
  const n = len(title);
  if (n < 3) return 'Add a title of at least 3 characters';
  if (n > 120) return 'Keep the title under 120 characters';
  return null;
}

export function validateItem({ title, type, dueDate } = {}) {
  const errors = {};
  const t = titleError(title);
  if (t) errors.title = t;
  if (!ITEM_TYPES.includes(type)) errors.type = 'Choose a type';
  if (dueDate !== undefined && dueDate !== null && dueDate !== '' && !isValidYmd(dueDate)) {
    errors.dueDate = 'Use a valid date';
  }
  return errors;
}

// 1.2: purpose (0-500 characters) and steps (0-30) are optional; only the Drive or Docs link is required. The rules'
// versionCreateOk enforces the same limits.
export function validateVersion({ purpose, steps, changes, docUrl } = {}) {
  const errors = {};
  if (len(purpose) > 500) errors.purpose = 'Keep the purpose under 500 characters';

  const st = Array.isArray(steps) ? steps : [];
  if (st.length > 30) errors.steps = 'Keep it to 30 steps or fewer';
  else if (st.some((x) => len(x) === 0)) errors.steps = 'Remove empty steps';
  else if (st.some((x) => len(x) > 200)) errors.steps = 'Each step must be 200 characters or fewer';

  const ch = Array.isArray(changes) ? changes : [];
  if (ch.length > 20) errors.changes = 'Keep it to 20 changes or fewer';
  else if (ch.some((x) => len(x) > 200)) errors.changes = 'Each change must be 200 characters or fewer';

  if (!normalizeDriveUrl(docUrl)) errors.docUrl = DRIVE_MSG;
  return errors;
}

/**
 * The note and file of a shared version ("Upload new version", "Send a document"). The note is stored, trimmed, as
 * the version's purpose (0-500 characters); the link is required.
 */
export function validateShare({ note, docUrl } = {}) {
  const errors = {};
  if ((note !== undefined && note !== null && typeof note !== 'string') || len(note) > 500) {
    errors.note = 'Keep the note under 500 characters';
  }
  if (!normalizeDriveUrl(docUrl)) errors.docUrl = DRIVE_MSG;
  return errors;
}

const ASSIGNEE_MSG = 'Choose who to send this to';

/**
 * The client-visible assignee (items.assigneeEmail): an email address of at most 254 characters, no slash. Whether it
 * is an active user is checked against the user list and by the rules. Returns the message or null.
 */
export function validateAssignee(email) {
  const a = typeof email === 'string' ? email.trim() : '';
  if (a === '' || a.length > 254 || !/^[^\s@/]+@[^\s@/]+$/.test(a)) return ASSIGNEE_MSG;
  return null;
}

/** A comment: 1-2,000 characters after trimming (stored trimmed). Returns the message or null. */
export function validateComment(text) {
  const n = len(text);
  if (n === 0) return 'Write a comment first';
  if (n > 2000) return 'Keep the comment under 2,000 characters';
  return null;
}

export function validateInputRequest({ title, ownerEmail, dueDate } = {}) {
  const errors = {};
  const t = titleError(title);
  if (t) errors.title = t;
  if (len(ownerEmail) === 0) errors.ownerEmail = 'Choose who should send this';
  if (dueDate === undefined || dueDate === null || dueDate === '') errors.dueDate = 'Add a due date';
  else if (!isValidYmd(dueDate)) errors.dueDate = 'Use a valid date';
  return errors;
}

export function validateInputSubmission({ driveUrl, note } = {}) {
  const errors = {};
  if (!normalizeDriveUrl(driveUrl)) errors.driveUrl = DRIVE_MSG;
  if (len(note) > 2000) errors.note = 'Keep the note under 2,000 characters';
  return errors;
}

const DIFFICULTIES = ['easy', 'moderate', 'tough'];
const rawLen = (v) => (typeof v === 'string' ? v.length : Infinity);

// Internal-only fields (itemsInternal). Checks only the keys present, so it suits partial edits.
// Note lengths are raw (untrimmed) to match the rules' size() check.
export function validateInternalFields(patch = {}) {
  const errors = {};
  if ('difficulty' in patch && !DIFFICULTIES.includes(patch.difficulty)) errors.difficulty = 'Choose a difficulty';
  if ('researchNotes' in patch && rawLen(patch.researchNotes) > 5000) {
    errors.researchNotes = 'Keep the research notes under 5,000 characters';
  }
  if ('feasibilityNotes' in patch && rawLen(patch.feasibilityNotes) > 5000) {
    errors.feasibilityNotes = 'Keep the feasibility notes under 5,000 characters';
  }
  if ('assigneeEmail' in patch) {
    const a = typeof patch.assigneeEmail === 'string' ? patch.assigneeEmail.trim() : null;
    if (a === null || (a !== '' && (a.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(a)))) {
      errors.assigneeEmail = 'Choose an assignee';
    }
  }
  return errors;
}
