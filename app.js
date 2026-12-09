import { boot } from './core/boot.js';
import { getEnv } from './core/env.js';
import { initFirebase } from './core/firebase.js';
import { configureErrorReporting, installGlobalHandlers } from './core/errors.js';
import {
  clearLocalCache, completeEmailLinkSignIn, sendEmailLink, signInWithGoogle, signOutUser, watchSession,
} from './core/auth.js';
import { createDrive } from './core/drive.js';
import { watchConnection } from './core/connection.js';
import { readVersion } from './core/version.js';
import { applyUpdate, forceUpdate, prepareUpdate, registerServiceWorker } from './core/serviceWorker.js';
import {
  addVersion, approve, createItem, markSeen, moveStage, requestChanges, sendForReview, undo, updateInternalFields, updateItemFields, verify,
  watchItemInternal, watchItemVersions, watchItems,
} from './data/items.js';
import { acceptInput, createInput, remindInput, submitInput, updateInputFields, watchInputs } from './data/inputs.js';
import { sendDocument } from './data/send.js';
import { addComment, watchComments } from './data/comments.js';
import { watchActivity, watchMilestones, watchUsers } from './data/feeds.js';

boot({
  root: document.getElementById('app'),
  location,
  getEnv,
  initFirebase,
  configureErrorReporting,
  installGlobalHandlers,
  completeEmailLinkSignIn,
  watchSession,
  watchConnection,
  signInWithGoogle,
  sendEmailLink,
  signOutUser,
  clearLocalCache,
  createDrive,
  window,
  // New-version check and the service worker (Task 15)
  readVersion,
  applyUpdate,
  forceUpdate,
  prepareUpdate,
  registerServiceWorker,
  data: {
    watchItems,
    watchItemVersions,
    watchInputs,
    watchActivity,
    watchMilestones,
    watchUsers,
    approve,
    requestChanges,
    verify,
    undo,
    remindInput,
    submitInput,
    // Internal panel (Task 14)
    watchItemInternal,
    createItem,
    updateItemFields,
    updateInternalFields,
    moveStage,
    sendForReview,
    createInput,
    acceptInput,
    updateInputFields,
    sendDocument,
    // 1.2 Task 3
    addVersion,
    markSeen,
    watchComments,
    addComment,
  },
}).catch((err) => {
  document.getElementById('app').textContent = 'Something went wrong. Please reload the page.';
  console.error(err);
});
