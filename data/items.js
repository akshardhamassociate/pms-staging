// Item reads and workflow transactions.
//
// Every workflow action is ONE Firestore transaction that writes, together:
//   - items/{id} (with lastActivityId = the new activity id and fresh stamps),
//   - itemsInternal/{id} (only when the internal stage changes),
//   - activity/{new id} (actor name and team copied from the signed-in user's profile),
//   - one notifications doc per recipientsFor(...) email, with the activity's text.
// The shapes match firestore.rules exactly (see tests/rules/workflowKit.js). Client roles (approver, bridge) never
// read itemsInternal: approve, request changes and undo only update its internalStage without reading it.
// Every write promise goes through trackWrite() so the connection indicator shows "Syncing" until it settles.
import {
  collection, doc, onSnapshot, orderBy, query, serverTimestamp, updateDoc, where,
} from 'firebase/firestore';
import { canManualMove, clientStageOf, reviewStateAfterManualMove } from '../domain/stages.js';
import {
  normalizeDriveUrl, validateInternalFields, validateItem, validateNote, validateVersion,
} from '../domain/validate.js';
import { activityText } from '../domain/format.js';
import { recipientsFor } from '../domain/notify.js';
import { AppError, reportError, toAppError } from '../core/errors.js';
import { trackWrite } from '../core/connection.js';
import {
  activityData, badIdListener, clean, createStamps, ensureOnline, fail as failAs, invalid, isId, lower, me,
  runWorkflowTx, stamps, writeNotifications,
} from './workflow.js';

const UNDO_WINDOW_MS = 2 * 60 * 1000;
const MAX_TEXT = 2500;
const ITEM_EDIT_KEYS = ['title', 'type', 'dueDate', 'ownerName', 'archived'];
const INTERNAL_EDIT_KEYS = ['difficulty', 'researchNotes', 'feasibilityNotes', 'assigneeEmail'];
const AWAITING = ['awaiting_verification', 'awaiting_approval'];
const UNDOABLE = { approved: 'approved', requested_changes: 'changes_requested' };

// ---------------------------------------------------------------- helpers

const trimAll = (list) => (Array.isArray(list) ? list.map((s) => String(s).trim()) : []);

/** Maps a failure to an AppError; unexpected ones (code 'unknown') are reported. */
const fail = (err, action) => failAs(err, `items: ${action}`);

function ownerNameError(name) {
  if (name == null) return null;
  if (typeof name !== 'string' || name.trim().length > 80) return 'Keep the owner name under 80 characters';
  return null;
}

// D12: the activity text needs these fields; anything missing means we write nothing.
function contextComplete(verb, c) {
  if (typeof c.itemTitle !== 'string' || c.itemTitle.trim() === '') return false;
  if ((verb === 'sent_for_review' || verb === 'approved') && !(Number.isInteger(c.version) && c.version >= 1)) return false;
  if (verb === 'requested_changes' && (typeof c.note !== 'string' || c.note.trim() === '')) return false;
  if (verb === 'undone' && !Object.hasOwn(UNDOABLE, c.undoneVerb)) return false;
  if (verb === 'moved_stage' && !c.toStageKey && !c.toInternalStage) return false;
  return true;
}

/**
 * Builds the activity record and its notifications for `verb`. Throws AppError('invalid') before anything is
 * written when the text context is incomplete. Returns { data, text, recipients }.
 */
function buildActivity(ctx, { verb, itemId, textCtx, clientVisible = true, extra = {}, notifyOpts = {} }) {
  if (!contextComplete(verb, textCtx)) throw invalid();
  const text = activityText(verb, textCtx);
  if (text.length > MAX_TEXT) throw invalid();
  const email = me(ctx);
  const data = activityData(ctx, { verb, target: { itemId }, text, clientVisible, extra });
  const recipients = verb === 'item_created'
    ? []
    : recipientsFor(verb, { actorEmail: email, users: ctx.users || [], ...notifyOpts });
  return { data, text, recipients };
}

/**
 * Writes a prepared plan inside the transaction. Every check (state, D12 context) has already passed when this
 * runs, so the writes are all-or-nothing with the commit.
 */
function writePlan(tx, ctx, activityRef, { itemId, item, internalStage, version, activity }) {
  const { db } = ctx;
  const email = me(ctx);
  if (version) tx.set(doc(db, 'items', itemId, 'versions', String(version.number)), version);
  tx.update(doc(db, 'items', itemId), { ...item, lastActivityId: activityRef.id, ...stamps(email) });
  if (internalStage !== undefined) {
    tx.update(doc(db, 'itemsInternal', itemId), { internalStage, ...stamps(email) });
  }
  tx.set(activityRef, activity.data);
  writeNotifications(tx, ctx, activityRef, activity.recipients, activity.text);
}

async function readItem(tx, db, itemId) {
  const snap = await tx.get(doc(db, 'items', itemId));
  if (!snap.exists()) throw new AppError('not_found');
  return snap.data();
}

async function readInternal(tx, db, itemId) {
  const snap = await tx.get(doc(db, 'itemsInternal', itemId));
  if (!snap.exists()) throw new AppError('not_found');
  return snap.data();
}

/**
 * Runs one workflow transaction (see data/workflow.js runWorkflowTx). `plan(tx, activityRef)` reads, checks and
 * returns a plan (or null when it wrote its own docs, as createItem does), or throws to abort with nothing written.
 */
function runWorkflow(ctx, action, plan) {
  return runWorkflowTx(ctx, `items: ${action}`, async (tx, activityRef) => {
    const p = await plan(tx, activityRef);
    if (p) writePlan(tx, ctx, activityRef, p);
  });
}

function listenerError(onError, view) {
  return (err) => {
    reportError(err, { view });
    if (onError) onError(toAppError(err));
  };
}

// ------------------------------------------------------------------ reads

/** Live list of non-archived items, newest update first. cb(items) with { id, ...data }. Returns unsubscribe. */
export function watchItems(db, cb, onError) {
  const q = query(collection(db, 'items'), where('archived', '==', false), orderBy('updatedAt', 'desc'));
  return onSnapshot(
    q,
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))),
    listenerError(onError, 'items: watch'),
  );
}

/** Live list of an item's versions, newest first. Returns unsubscribe. A bad itemId gives onError(invalid). */
export function watchItemVersions(db, itemId, cb, onError) {
  if (!isId(itemId)) return badIdListener(onError);
  const q = query(collection(db, 'items', itemId, 'versions'), orderBy('number', 'desc'));
  return onSnapshot(
    q,
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))),
    listenerError(onError, 'items: versions'),
  );
}

/**
 * Live itemsInternal doc (internal roles only; client roles get onError). cb(null) when missing. A bad itemId gives
 * onError(invalid).
 */
export function watchItemInternal(db, itemId, cb, onError) {
  if (!isId(itemId)) return badIdListener(onError);
  return onSnapshot(
    doc(db, 'itemsInternal', itemId),
    (snap) => cb(snap.exists() ? { id: snap.id, ...snap.data({ serverTimestamps: 'estimate' }) } : null),
    listenerError(onError, 'items: internal'),
  );
}

// ------------------------------------------------------------ create/edit

/** Creates items + itemsInternal (stage 1) + a client-visible item_created activity. Returns { itemId, activityId }. */
export async function createItem(ctx, { title, type, dueDate, ownerName } = {}) {
  ensureOnline();
  const errors = validateItem({ title, type, dueDate });
  const ownerErr = ownerNameError(ownerName);
  if (ownerErr) errors.ownerName = ownerErr;
  if (Object.keys(errors).length) throw invalid(errors);

  const { db } = ctx;
  const email = me(ctx);
  const itemRef = doc(collection(db, 'items'));
  const itemTitle = title.trim();
  const { activityId } = await runWorkflow(ctx, 'create', async (tx, activityRef) => {
    const activity = buildActivity(ctx, { verb: 'item_created', itemId: itemRef.id, textCtx: { itemTitle } });
    tx.set(itemRef, clean({
      title: itemTitle,
      type,
      function: 'marketing',
      clientStage: 'discussion',
      reviewState: 'none',
      currentVersion: 0,
      dueDate: dueDate == null ? undefined : dueDate,
      ownerName: ownerName == null ? undefined : ownerName.trim(),
      archived: false,
      lastActivityId: activityRef.id,
      ...createStamps(email),
    }));
    tx.set(doc(db, 'itemsInternal', itemRef.id), { internalStage: 1, ...createStamps(email) });
    tx.set(activityRef, activity.data);
    return null;
  });
  return { itemId: itemRef.id, activityId };
}

/**
 * Plain edit of client-visible fields (title, type, dueDate, ownerName, archived). Validates first (throws invalid
 * with err.fields, nothing written). The returned promise resolves only when the server acknowledges the write, so it
 * can stay pending while offline (Firestore queues it): the UI must apply the change optimistically and not block on
 * this promise.
 */
export async function updateItemFields(ctx, itemId, patch = {}) {
  if (!isId(itemId)) throw invalid();
  const keys = Object.keys(patch || {});
  const errors = {};
  if (keys.length === 0) throw invalid();
  for (const k of keys) if (!ITEM_EDIT_KEYS.includes(k)) errors[k] = 'This field cannot be edited';
  const v = validateItem({ title: patch.title, type: patch.type, dueDate: patch.dueDate });
  for (const k of ['title', 'type', 'dueDate']) if (k in patch && v[k]) errors[k] = v[k];
  if ('ownerName' in patch && patch.ownerName !== null) {
    const e = typeof patch.ownerName === 'string' ? ownerNameError(patch.ownerName) : 'Keep the owner name under 80 characters';
    if (e) errors.ownerName = e;
  }
  if ('archived' in patch && typeof patch.archived !== 'boolean') errors.archived = 'Choose whether the item is archived';
  if (Object.keys(errors).length) throw invalid(errors);

  const data = {};
  if ('title' in patch) data.title = patch.title.trim();
  if ('type' in patch) data.type = patch.type;
  if ('dueDate' in patch) data.dueDate = patch.dueDate == null ? '' : patch.dueDate;
  if ('ownerName' in patch) data.ownerName = patch.ownerName == null ? '' : patch.ownerName.trim();
  if ('archived' in patch) data.archived = patch.archived;
  try {
    await trackWrite(updateDoc(doc(ctx.db, 'items', itemId), { ...data, ...stamps(me(ctx)) }));
  } catch (err) {
    throw fail(err, 'edit');
  }
}

/**
 * Plain edit of internal fields (difficulty, researchNotes, feasibilityNotes, assigneeEmail). Internal roles only.
 * Validates first (throws invalid with err.fields, nothing written). The returned promise resolves only when the
 * server acknowledges the write, so it can stay pending while offline (Firestore queues it): the UI must apply the
 * change optimistically and not block on this promise.
 */
export async function updateInternalFields(ctx, itemId, patch = {}) {
  if (!isId(itemId)) throw invalid();
  const keys = Object.keys(patch || {});
  if (keys.length === 0) throw invalid();
  const errors = validateInternalFields(patch);
  for (const k of keys) if (!INTERNAL_EDIT_KEYS.includes(k)) errors[k] = 'This field cannot be edited';
  if (Object.keys(errors).length) throw invalid(errors);

  const data = {};
  for (const k of ['difficulty', 'researchNotes', 'feasibilityNotes']) if (k in patch) data[k] = patch[k];
  if ('assigneeEmail' in patch) data.assigneeEmail = lower(patch.assigneeEmail);
  try {
    await trackWrite(updateDoc(doc(ctx.db, 'itemsInternal', itemId), { ...data, ...stamps(me(ctx)) }));
  } catch (err) {
    throw fail(err, 'edit internal');
  }
}

// --------------------------------------------------------------- workflow

const isStage = (n) => Number.isInteger(n) && n >= 1 && n <= 12;

/**
 * Manual "Move to" (internal roles). Client stage and review state follow; client-visible only if clientStage
 * changes. `fromStage` (required) is the stage the user saw: if the item has moved since (for example Arun approved
 * it, 7 -> 8, while Luv was moving it back to 6), this throws item_changed instead of re-planning from the new stage
 * and silently undoing the other action.
 */
export async function moveStage(ctx, itemId, toStage, { fromStage } = {}) {
  ensureOnline();
  if (!isId(itemId) || !isStage(toStage) || toStage === 7 || !isStage(fromStage)) throw invalid();
  return runWorkflow(ctx, 'move', async (tx) => {
    const item = await readItem(tx, ctx.db, itemId);
    const internal = await readInternal(tx, ctx.db, itemId);
    const from = internal.internalStage;
    if (from !== fromStage) throw new AppError('item_changed');
    if (!canManualMove(from, toStage)) throw invalid();
    const clientStage = clientStageOf(toStage);
    const reviewState = reviewStateAfterManualMove(from, toStage, item.reviewState);
    const clientVisible = clientStage !== item.clientStage;
    const textCtx = clientVisible
      ? { itemTitle: item.title, toStageKey: clientStage }
      : { itemTitle: item.title, toInternalStage: toStage };
    return {
      itemId,
      item: { clientStage, reviewState },
      internalStage: toStage,
      activity: buildActivity(ctx, { verb: 'moved_stage', itemId, textCtx, clientVisible }),
    };
  });
}

/**
 * Sends a new version for client review (internal roles): 6 -> 7, awaiting_verification (or awaiting_approval when
 * an admin skips verification). Creates items/{id}/versions/{n}.
 */
export async function sendForReview(ctx, itemId, fields = {}, { skipVerification = false } = {}) {
  ensureOnline();
  if (!isId(itemId)) throw invalid();
  const errors = validateVersion(fields);
  if (Object.keys(errors).length) throw invalid(errors);
  const skip = skipVerification === true;
  if (skip && (!ctx.user || ctx.user.role !== 'admin')) throw invalid();
  const email = me(ctx);

  return runWorkflow(ctx, 'send for review', async (tx) => {
    const item = await readItem(tx, ctx.db, itemId);
    const internal = await readInternal(tx, ctx.db, itemId);
    if (!['none', 'changes_requested'].includes(item.reviewState)) throw new AppError('already_decided');
    if (internal.internalStage !== 6) throw new AppError('item_changed');
    const number = (Number.isInteger(item.currentVersion) ? item.currentVersion : NaN) + 1;
    const activity = buildActivity(ctx, {
      verb: 'sent_for_review',
      itemId,
      textCtx: { itemTitle: item.title, version: number },
      extra: { version: number, skipVerification: skip ? true : undefined },
      notifyOpts: { skipVerification: skip },
    });
    return {
      itemId,
      item: {
        clientStage: 'solution_review',
        reviewState: skip ? 'awaiting_approval' : 'awaiting_verification',
        currentVersion: number,
      },
      internalStage: 7,
      version: {
        number,
        purpose: fields.purpose.trim(),
        steps: trimAll(fields.steps),
        changes: trimAll(fields.changes),
        docUrl: normalizeDriveUrl(fields.docUrl),
        sentForReviewAt: serverTimestamp(),
        ...createStamps(email),
      },
      activity,
    };
  });
}

/** Bridge marks the version verified: awaiting_verification -> awaiting_approval. No stage change. */
export async function verify(ctx, itemId) {
  ensureOnline();
  if (!isId(itemId)) throw invalid();
  return runWorkflow(ctx, 'verify', async (tx) => {
    const item = await readItem(tx, ctx.db, itemId);
    if (item.reviewState !== 'awaiting_verification') throw new AppError('already_decided');
    const version = Number.isInteger(item.currentVersion) ? item.currentVersion : undefined;
    return {
      itemId,
      item: { reviewState: 'awaiting_approval' },
      activity: buildActivity(ctx, { verb: 'verified', itemId, textCtx: { itemTitle: item.title }, extra: { version } }),
    };
  });
}

/** Approver approves: awaiting_approval -> approved, 7 -> 8. Never reads itemsInternal. */
export async function approve(ctx, itemId) {
  ensureOnline();
  if (!isId(itemId)) throw invalid();
  return runWorkflow(ctx, 'approve', async (tx) => {
    const item = await readItem(tx, ctx.db, itemId);
    if (item.reviewState !== 'awaiting_approval') throw new AppError('already_decided');
    const version = item.currentVersion;
    return {
      itemId,
      item: { reviewState: 'approved', clientStage: 'building' },
      internalStage: 8,
      activity: buildActivity(ctx, {
        verb: 'approved',
        itemId,
        textCtx: { itemTitle: item.title, version },
        extra: { version, fromReviewState: 'awaiting_approval' },
      }),
    };
  });
}

/**
 * Request changes with a required note: approver from awaiting_approval; bridge from awaiting_verification or
 * awaiting_approval. 7 -> 6, client sees Discussion. Never reads itemsInternal.
 */
export async function requestChanges(ctx, itemId, note) {
  ensureOnline();
  if (!isId(itemId)) throw invalid();
  const noteErr = validateNote(note);
  if (noteErr) throw invalid({ note: noteErr });
  const text = note.trim();
  const allowed = ctx.user && ctx.user.role === 'approver' ? ['awaiting_approval'] : AWAITING;

  return runWorkflow(ctx, 'request changes', async (tx) => {
    const item = await readItem(tx, ctx.db, itemId);
    if (!allowed.includes(item.reviewState)) throw new AppError('already_decided');
    const version = Number.isInteger(item.currentVersion) ? item.currentVersion : undefined;
    return {
      itemId,
      item: { reviewState: 'changes_requested', clientStage: 'discussion' },
      internalStage: 6,
      activity: buildActivity(ctx, {
        verb: 'requested_changes',
        itemId,
        textCtx: { itemTitle: item.title, note: text },
        extra: { note: text, fromReviewState: item.reviewState, version },
      }),
    };
  });
}

/**
 * Undo the caller's own approval or change request within 2 minutes, if nothing happened since. Restores the review
 * state before it, client review, stage 7, and writes an `undone` activity with undoOf. Never reads itemsInternal.
 */
export async function undo(ctx, activityId) {
  ensureOnline();
  if (!isId(activityId)) throw invalid();
  const email = me(ctx);

  return runWorkflow(ctx, 'undo', async (tx) => {
    const origSnap = await tx.get(doc(ctx.db, 'activity', activityId));
    if (!origSnap.exists()) throw new AppError('not_found');
    const orig = origSnap.data();
    if (lower(orig.actorEmail) !== email || !Object.hasOwn(UNDOABLE, orig.verb) || !isId(orig.itemId)
      || !AWAITING.includes(orig.fromReviewState)) {
      throw invalid();
    }
    const at = orig.createdAt && typeof orig.createdAt.toMillis === 'function' ? orig.createdAt.toMillis() : NaN;
    if (!(Date.now() - at < UNDO_WINDOW_MS)) throw new AppError('undo_expired');

    const itemId = orig.itemId;
    const item = await readItem(tx, ctx.db, itemId);
    if (item.lastActivityId !== activityId || item.reviewState !== UNDOABLE[orig.verb]) {
      throw new AppError('item_changed');
    }
    return {
      itemId,
      item: { reviewState: orig.fromReviewState, clientStage: 'solution_review' },
      internalStage: 7,
      activity: buildActivity(ctx, {
        verb: 'undone',
        itemId,
        textCtx: { itemTitle: item.title, undoneVerb: orig.verb },
        extra: { undoOf: activityId },
      }),
    };
  });
}
