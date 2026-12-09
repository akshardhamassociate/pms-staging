// Small display labels shared by the pages: item types, due dates, and the input request status line.
import { asDate, formatDue, formatShortDate, formatYmdShort, todayIST } from '../domain/format.js';
import { isValidYmd } from '../domain/validate.js';
import { friendlyMessage } from '../core/errors.js';

const TYPE_LABEL = {
  sop: 'SOP', position_contract: 'Position contract', brain: 'Brain', template: 'Template', other: 'Other',
};

/** The label of an item type; an unknown type is 'Other'. */
export const typeLabel = (type) => (Object.hasOwn(TYPE_LABEL, type) ? TYPE_LABEL[type] : 'Other');

/** 'Due 18 Dec', or null for no date or a bad one. */
export function safeDue(ymd) {
  if (!ymd) return null;
  try {
    return formatDue(ymd);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ input requests

const DAY_MS = 24 * 60 * 60 * 1000;
const INPUT_RANK = { open: 0, submitted: 1, accepted: 2 };
const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();

/** D33: an input action's friendly message. item_changed speaks of the request, not of an item. */
export function inputMessage(code, action) {
  return code === 'item_changed' ? 'This request just changed. Refresh to see the latest.' : friendlyMessage(code, action);
}

// Who can own an input request (firestore.rules inputOwnerOk; the internal panel's owner list is the same roles).
export const INPUT_OWNER_ROLES = ['approver', 'bridge', 'coordinator'];

/**
 * True when `profile` may submit `input`: it is open and addressed to them (firestore.rules inputSubmitOk: the owner
 * submits, whatever their client role).
 */
export function canSubmitInput(profile, input) {
  const me = lower(profile && profile.email);
  return !!input && input.status === 'open' && INPUT_OWNER_ROLES.includes(profile && profile.role)
    && me !== '' && lower(input.ownerEmail) === me;
}

const ROLE_LABEL = { admin: 'Admin', internal: 'Internal', approver: 'Approver', bridge: 'Bridge', coordinator: 'Coordinator' };

/** The human label of a user role; an unknown role is shown as given. */
export const roleLabel = (role) => (Object.hasOwn(ROLE_LABEL, role) ? ROLE_LABEL[role] : String(role || ''));

/** The first name of the user with `email` in `users`, or the email itself when unknown. */
export function firstNameOf(users, email) {
  const e = lower(email);
  const u = (users || []).find((x) => x && lower(x.email) === e);
  const first = u && typeof u.name === 'string' ? u.name.trim().split(/\s+/)[0] : '';
  return first || String(email || '');
}

// 'today', 'yesterday' or '3 Dec', by the IST calendar.
function dayWord(value, nowDate) {
  const d = asDate(value, null);
  if (!d) return 'today'; // a pending server timestamp: it is happening now
  const today = todayIST(nowDate);
  const day = todayIST(d);
  if (day >= today) return 'today';
  if (day === todayIST(new Date(nowDate.getTime() - DAY_MS))) return 'yesterday';
  return formatShortDate(d);
}

/** The status line of an input request: { text, overdue }. ownerName(email) gives the name to show. */
export function inputStatus(input, { now, ownerName }) {
  if (input.status === 'open') {
    const owner = ownerName(input.ownerEmail);
    if (!isValidYmd(input.dueDate)) return { text: `With ${owner}`, overdue: false };
    const due = formatYmdShort(input.dueDate);
    const overdue = todayIST(now) > input.dueDate;
    return { text: overdue ? `Overdue since ${due}, with ${owner}` : `Due ${due}, with ${owner}`, overdue };
  }
  if (input.status === 'submitted') return { text: `Submitted ${dayWord(input.submittedAt, now)}`, overdue: false };
  if (input.status === 'accepted') return { text: 'Accepted', overdue: false };
  return { text: 'Status unknown', overdue: false };
}

/** Open first by due date (no date last), then submitted, then accepted; otherwise the delivered order. */
export function orderInputs(list) {
  const rank = (x) => (Object.hasOwn(INPUT_RANK, x.status) ? INPUT_RANK[x.status] : 3);
  const dueKey = (x) => (isValidYmd(x.dueDate) ? x.dueDate : '9999-99-99');
  return [...list].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0 || a.status !== 'open') return r;
    return dueKey(a) < dueKey(b) ? -1 : dueKey(a) > dueKey(b) ? 1 : 0;
  });
}
