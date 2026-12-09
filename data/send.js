// "Send a document" (1.2): one call that creates the item, takes it to stage 6 and attaches the file as version 1,
// either shared at once (version_added) or sent into the existing Himanshu -> Arun review.
//
// It runs the existing transactions in sequence: createItem -> moveStage(1 -> 6) -> addVersion or sendForReview.
// Everything is validated before the item is created. Once the item exists this never throws: a later failure
// resolves { itemId, sent: false, error } so the screen can say "Saved, but not sent yet." and link to the item.
import { validateAssignee, validateItem, validateShare } from '../domain/validate.js';
import { addVersion, createItem, moveStage, sendForReview } from './items.js';
import { AppError } from '../core/errors.js';
import { ensureOnline, fail, invalid } from './workflow.js';

/**
 * sendDocument(ctx, { title, docUrl, note, assigneeEmail, needsApproval }) -> { itemId, sent: true }, or
 * { itemId, sent: false, error } when a step after createItem failed (error is an AppError). Rejects (nothing
 * written) on invalid fields (AppError 'invalid' with err.fields), offline, or when createItem fails.
 */
export async function sendDocument(ctx, { title, docUrl, note, assigneeEmail, needsApproval } = {}) {
  const errors = {};
  const itemErrors = validateItem({ title, type: 'other' });
  if (itemErrors.title) errors.title = itemErrors.title;
  Object.assign(errors, validateShare({ note, docUrl }));
  const assigneeErr = validateAssignee(assigneeEmail);
  if (assigneeErr) errors.assigneeEmail = assigneeErr;
  if (Object.keys(errors).length) throw invalid(errors);
  ensureOnline();

  const text = typeof note === 'string' ? note : '';
  const { itemId } = await createItem(ctx, { title, type: 'other', assigneeEmail });
  try {
    await moveStage(ctx, itemId, 6, { fromStage: 1 });
    if (needsApproval === true) {
      await sendForReview(ctx, itemId, { purpose: text, steps: [], changes: [], docUrl });
    } else {
      await addVersion(ctx, itemId, { note: text, docUrl });
    }
  } catch (err) {
    // The step functions already map (and report) their failures; only a raw error is mapped and reported here.
    return { itemId, sent: false, error: err instanceof AppError ? err : fail(err, 'send: after create') };
  }
  return { itemId, sent: true };
}
