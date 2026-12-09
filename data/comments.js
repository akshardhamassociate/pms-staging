// Comments on an item (items/{id}/comments): readable and writable by every active user, for questions.
//
// A comment is a plain write, not a transaction, so it works offline (Firestore queues it and syncs later). Comments
// are never edited or deleted. Every write goes through trackWrite() so the connection indicator shows "Syncing".
import { collection, doc, onSnapshot, orderBy, query, setDoc } from 'firebase/firestore';
import { validateComment } from '../domain/validate.js';
import { trackWrite } from '../core/connection.js';
import { badIdListener, createStamps, fail, invalid, isId, listenerError, me } from './workflow.js';

/** Live list of an item's comments, oldest first. cb(list) with { id, ...data }. Returns unsubscribe. */
export function watchComments(db, itemId, cb, onError) {
  if (!isId(itemId)) return badIdListener(onError);
  return onSnapshot(
    query(collection(db, 'items', itemId, 'comments'), orderBy('createdAt', 'asc')),
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))),
    listenerError(onError, 'comments: watch'),
  );
}

/**
 * Adds a comment as the signed-in user (text trimmed, 1-2,000 characters; author name from the profile). Validates
 * first (throws invalid with err.fields.text, nothing written). The new id is known at once, but the returned promise
 * resolves with { commentId } only when the server acknowledges the write, so it stays pending offline: the UI must
 * clear its field and show the comment without blocking on it.
 */
export async function addComment(ctx, itemId, text) {
  if (!isId(itemId)) throw invalid();
  const err = validateComment(text);
  if (err) throw invalid({ text: err });
  const email = me(ctx);
  const ref = doc(collection(ctx.db, 'items', itemId, 'comments'));
  try {
    await trackWrite(setDoc(ref, {
      text: text.trim(),
      authorEmail: email,
      authorName: ctx.user.name,
      ...createStamps(email),
    }));
  } catch (e) {
    throw fail(e, 'comments: add');
  }
  return { commentId: ref.id };
}
