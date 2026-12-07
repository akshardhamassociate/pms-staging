// Input requests: reads, workflow transactions and the internal plain edit.
//
// Every workflow action (create, submit, accept, remind) is ONE Firestore transaction that writes, together:
//   - inputs/{id} (with lastActivityId = the new activity id and fresh stamps),
//   - activity/{new id} (verb input_*, client-visible, actor name and team from the signed-in user's profile),
//   - one notifications doc per recipientsFor(...) email, with the activity's text.
// The shapes match firestore.rules exactly (see tests/rules/workflowKit.js). The state checks run on the
// transaction's fresh read; the rules check them again. Every write goes through trackWrite().
import { collection, doc, getDoc, onSnapshot, orderBy, query, serverTimestamp, updateDoc } from 'firebase/firestore';
import { normalizeDriveUrl, validateInputRequest, validateInputSubmission } from '../domain/validate.js';
import { activityText } from '../domain/format.js';
import { recipientsFor } from '../domain/notify.js';
import { AppError, friendlyMessage, reportError, toAppError } from '../core/errors.js';
import { trackWrite } from '../core/connection.js';
import {
  activityData, createStamps, ensureOnline, fail, invalid, isId, isPermissionDenied, lower, me, runWorkflowTx, stamps,
  writeNotifications,
} from './workflow.js';

const HOUR_MS = 60 * 60 * 1000;
const SKEW_WINDOW_MS = 65 * 60 * 1000; // see remindInput: a denial this close to the hour is the server's clock
const MAX_TEXT = 2500;
const MAX_DESCRIPTION = 2000;
const EDIT_KEYS = ['title', 'description', 'dueDate', 'ownerEmail'];
const OWNER_ROLES = ['approver', 'bridge', 'coordinator'];
const OWNER_MSG = 'Choose who should send this';
const DESCRIPTION_MSG = 'Keep the description under 2,000 characters';

// ---------------------------------------------------------------- helpers

const trimmed = (v) => (typeof v === 'string' ? v.trim() : '');

function descriptionError(description) {
  if (description == null) return null;
  if (typeof description !== 'string' || description.trim().length > MAX_DESCRIPTION) return DESCRIPTION_MSG;
  return null;
}

/** The owner must be an active client user (approver, bridge or coordinator), as the rules require. */
function ownerOk(ctx, ownerEmail) {
  const owner = lower(ownerEmail);
  return owner !== '' && (ctx.users || []).some(
    (u) => u && u.active === true && lower(u.email) === owner && OWNER_ROLES.includes(u.role),
  );
}

async function readInput(tx, db, inputId) {
  const snap = await tx.get(doc(db, 'inputs', inputId));
  if (!snap.exists()) throw new AppError('not_found');
  return snap.data();
}

/**
 * Builds the activity record and its recipients. The activity text needs the input title: without one this throws
 * invalid before anything is buffered. Returns { data, text, recipients }.
 */
function buildActivity(ctx, { verb, inputId, inputTitle, ownerEmail }) {
  if (typeof inputTitle !== 'string' || inputTitle.trim() === '') throw invalid();
  const text = activityText(verb, { inputTitle: inputTitle.trim() });
  if (text.length > MAX_TEXT) throw invalid();
  const recipients = recipientsFor(verb, {
    actorEmail: me(ctx), users: ctx.users || [], input: { ownerEmail: lower(ownerEmail) },
  });
  return { data: activityData(ctx, { verb, target: { inputId }, text }), text, recipients };
}

/**
 * Buffers the input update (workflow fields, the new lastActivityId, fresh stamps), the activity and its
 * notifications. Runs only after every check has passed, so the writes are all-or-nothing with the commit.
 */
function writePlan(tx, ctx, activityRef, inputId, fields, activity) {
  tx.update(doc(ctx.db, 'inputs', inputId), { ...fields, lastActivityId: activityRef.id, ...stamps(me(ctx)) });
  tx.set(activityRef, activity.data);
  writeNotifications(tx, ctx, activityRef, activity.recipients, activity.text);
}

/** After a denied plain edit: true when the input exists and is no longer open. A failed read counts as false. */
async function noLongerOpen(ref) {
  try {
    const snap = await getDoc(ref);
    return snap.exists() && snap.data().status !== 'open';
  } catch {
    return false;
  }
}

const millis = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : null);

// ------------------------------------------------------------------ reads

/** Live list of every input, earliest due date first. cb(inputs) with { id, ...data }. Returns unsubscribe. */
export function watchInputs(db, cb, onError) {
  const q = query(collection(db, 'inputs'), orderBy('dueDate', 'asc'));
  return onSnapshot(
    q,
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))),
    (err) => {
      const appErr = toAppError(err);
      if (appErr.code === 'unknown') reportError(err, { view: 'inputs: watch' });
      if (onError) onError(appErr);
    },
  );
}

// --------------------------------------------------------------- workflow

/**
 * Internal roles ask a client user for an input: inputs/{new id} (open) + input_created activity + a notification
 * to the owner. Validates first (throws invalid with err.fields, nothing written). Returns { inputId, activityId }.
 */
export async function createInput(ctx, { title, description, ownerEmail, dueDate } = {}) {
  ensureOnline();
  const errors = validateInputRequest({ title, ownerEmail, dueDate });
  const descErr = descriptionError(description);
  if (descErr) errors.description = descErr;
  if (!errors.ownerEmail && !ownerOk(ctx, ownerEmail)) errors.ownerEmail = OWNER_MSG;
  if (Object.keys(errors).length) throw invalid(errors);

  const email = me(ctx);
  const inputRef = doc(collection(ctx.db, 'inputs'));
  const inputTitle = title.trim();
  const owner = lower(ownerEmail);
  const { activityId } = await runWorkflowTx(ctx, 'inputs: create', async (tx, activityRef) => {
    const activity = buildActivity(ctx, { verb: 'input_created', inputId: inputRef.id, inputTitle, ownerEmail: owner });
    tx.set(inputRef, {
      title: inputTitle,
      description: trimmed(description),
      ownerEmail: owner,
      dueDate,
      status: 'open',
      driveUrl: '',
      lastActivityId: activityRef.id,
      ...createStamps(email),
    });
    tx.set(activityRef, activity.data);
    writeNotifications(tx, ctx, activityRef, activity.recipients, activity.text);
  });
  return { inputId: inputRef.id, activityId };
}

/**
 * The owner submits a Drive or Docs link (stored in its https form) and an optional note: open -> submitted, the
 * internal team is notified. Someone else than the owner gets invalid; an input no longer open, already_decided.
 */
export async function submitInput(ctx, inputId, { driveUrl, note } = {}) {
  ensureOnline();
  if (!isId(inputId)) throw invalid();
  const errors = validateInputSubmission({ driveUrl, note });
  if (Object.keys(errors).length) throw invalid(errors);
  const url = normalizeDriveUrl(driveUrl);
  const noteText = trimmed(note);
  const email = me(ctx);

  return runWorkflowTx(ctx, 'inputs: submit', async (tx, activityRef) => {
    const input = await readInput(tx, ctx.db, inputId);
    if (lower(input.ownerEmail) !== email) throw invalid();
    if (input.status !== 'open') throw new AppError('already_decided');
    const activity = buildActivity(ctx, {
      verb: 'input_submitted', inputId, inputTitle: input.title, ownerEmail: input.ownerEmail,
    });
    writePlan(tx, ctx, activityRef, inputId, {
      status: 'submitted',
      driveUrl: url,
      ...(noteText ? { note: noteText } : {}),
      submittedAt: serverTimestamp(),
    }, activity);
  });
}

/** Internal roles accept a submitted input: submitted -> accepted. Nobody is notified. */
export async function acceptInput(ctx, inputId) {
  ensureOnline();
  if (!isId(inputId)) throw invalid();
  return runWorkflowTx(ctx, 'inputs: accept', async (tx, activityRef) => {
    const input = await readInput(tx, ctx.db, inputId);
    if (input.status !== 'submitted') throw new AppError('already_decided');
    const activity = buildActivity(ctx, {
      verb: 'input_accepted', inputId, inputTitle: input.title, ownerEmail: input.ownerEmail,
    });
    writePlan(tx, ctx, activityRef, inputId, { status: 'accepted' }, activity);
  });
}

/**
 * The approver reminds the owner about an open input, at most once an hour per input. Checked on the transaction's
 * fresh read (the rules check it again): not open -> already_decided; reminded within the last hour ->
 * reminder_too_soon ("Reminder already sent in the last hour.").
 *
 * Clock skew: the client compares the server's remindedAt with the device clock. If the device clock runs ahead, the
 * client check can pass while the server (which decides with its own clock) still sees less than an hour and denies
 * the write. So when the final failure is a rules denial, the caller is the approver, and the last fresh read showed
 * the input open with a reminder at most 65 minutes old by the device clock, the outcome is reported to the user as
 * reminder_too_soon (not unknown, and not logged as an error). Skew larger than 5 minutes still ends as unknown.
 */
export async function remindInput(ctx, inputId) {
  ensureOnline();
  if (!isId(inputId)) throw invalid();
  let lastReminderAge = null; // device-clock age of the remindedAt seen by the latest fresh read
  const tooSoon = () => new AppError('reminder_too_soon', friendlyMessage('reminder_too_soon'));
  const recover = (err) => (
    isPermissionDenied(err) && ctx.user && ctx.user.role === 'approver'
      && lastReminderAge !== null && lastReminderAge <= SKEW_WINDOW_MS
      ? tooSoon()
      : null
  );
  return runWorkflowTx(ctx, 'inputs: remind', async (tx, activityRef) => {
    lastReminderAge = null;
    const input = await readInput(tx, ctx.db, inputId);
    if (input.status !== 'open') throw new AppError('already_decided');
    const last = millis(input.remindedAt);
    lastReminderAge = last === null ? null : Date.now() - last;
    // The rules allow a new reminder only when remindedAt < now - 1 hour, so exactly one hour still counts as too soon.
    if (lastReminderAge !== null && lastReminderAge <= HOUR_MS) throw tooSoon();
    const activity = buildActivity(ctx, {
      verb: 'input_reminded', inputId, inputTitle: input.title, ownerEmail: input.ownerEmail,
    });
    writePlan(tx, ctx, activityRef, inputId, { remindedAt: serverTimestamp() }, activity);
  }, recover);
}

// ------------------------------------------------------------- plain edit

/**
 * Plain edit of an open input's request fields (title, description, dueDate, ownerEmail) by internal roles (D24).
 * No activity is written and lastActivityId is unchanged. Validates the fields present first (throws invalid with
 * err.fields, nothing written). The returned promise resolves only when the server acknowledges the write, so it can
 * stay pending while offline (Firestore queues it): the UI must apply the change optimistically and not block on
 * this promise.
 *
 * The rules deny the edit once the input is no longer open (for example the owner submitted while the edit form was
 * open). On a denial this reads the input once: if it is no longer open the promise rejects with already_decided
 * (not reported); otherwise the denial is unexpected (unknown, reported).
 *
 * The rules re-check the owner on every edit, so while the current owner is inactive (or no longer a client user)
 * even a title- or date-only edit is denied: the UI must offer reassigning the owner in that case.
 */
export async function updateInputFields(ctx, inputId, patch = {}) {
  if (!isId(inputId)) throw invalid();
  const keys = Object.keys(patch || {});
  if (keys.length === 0) throw invalid();
  const errors = {};
  for (const k of keys) if (!EDIT_KEYS.includes(k)) errors[k] = 'This field cannot be edited';
  const v = validateInputRequest({ title: patch.title, ownerEmail: patch.ownerEmail, dueDate: patch.dueDate });
  for (const k of ['title', 'ownerEmail', 'dueDate']) if (k in patch && v[k]) errors[k] = v[k];
  if ('ownerEmail' in patch && !errors.ownerEmail && !ownerOk(ctx, patch.ownerEmail)) errors.ownerEmail = OWNER_MSG;
  if ('description' in patch) {
    const e = descriptionError(patch.description);
    if (e) errors.description = e;
  }
  if (Object.keys(errors).length) throw invalid(errors);

  const data = {};
  if ('title' in patch) data.title = patch.title.trim();
  if ('description' in patch) data.description = trimmed(patch.description);
  if ('dueDate' in patch) data.dueDate = patch.dueDate;
  if ('ownerEmail' in patch) data.ownerEmail = lower(patch.ownerEmail);
  const ref = doc(ctx.db, 'inputs', inputId);
  try {
    await trackWrite(updateDoc(ref, { ...data, ...stamps(me(ctx)) }));
  } catch (err) {
    if (isPermissionDenied(err) && await noLongerOpen(ref)) throw new AppError('already_decided');
    throw fail(err, 'inputs: edit');
  }
}
