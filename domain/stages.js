// Pure stage model for the PMS. No Firebase imports: this module is mirrored
// by hand in Firestore security rules, so keep the logic explicit.

export const INTERNAL_STAGES = Object.freeze([
  Object.freeze({ n: 1, key: 'requirement', label: 'Requirement' }),
  Object.freeze({ n: 2, key: 'internal_discussion', label: 'Internal discussion' }),
  Object.freeze({ n: 3, key: 'research', label: 'Research' }),
  Object.freeze({ n: 4, key: 'team_review', label: 'Team review' }),
  Object.freeze({ n: 5, key: 'feasibility', label: 'Feasibility' }),
  Object.freeze({ n: 6, key: 'proposed_work_plan', label: 'Proposed work plan' }),
  Object.freeze({ n: 7, key: 'client_review', label: 'Client review' }),
  Object.freeze({ n: 8, key: 'build', label: 'Build' }),
  Object.freeze({ n: 9, key: 'testing', label: 'Testing' }),
  Object.freeze({ n: 10, key: 'final_corrections', label: 'Final corrections' }),
  Object.freeze({ n: 11, key: 'deployed', label: 'Deployed' }),
  Object.freeze({ n: 12, key: 'live_reporting', label: 'Live reporting' }),
]);

export const CLIENT_STAGES = Object.freeze([
  Object.freeze({ key: 'discussion', label: 'Discussion' }),
  Object.freeze({ key: 'solution_review', label: 'Solution review' }),
  Object.freeze({ key: 'building', label: 'Building' }),
  Object.freeze({ key: 'testing', label: 'Testing' }),
  Object.freeze({ key: 'live', label: 'Live' }),
]);

const CLIENT_KEY_BY_STAGE = Object.freeze([
  null, // index 0 unused; stages are 1-based
  'discussion', 'discussion', 'discussion', 'discussion', 'discussion', 'discussion', // 1-6
  'solution_review', // 7
  'building', // 8
  'testing', 'testing', // 9-10
  'live', 'live', // 11-12
]);

const PROGRESS_WEIGHT = Object.freeze({
  discussion: 0,
  solution_review: 0.15,
  building: 0.4,
  testing: 0.75,
  live: 1,
});

const FIRST_STAGE = 1;
const LAST_STAGE = 12;
const REVIEW_STAGE = 7;
const FIX_LOOP_FIRST = 8;

function inRange(n) {
  return Number.isInteger(n) && n >= FIRST_STAGE && n <= LAST_STAGE;
}

export function clientStageOf(n) {
  if (!inRange(n)) {
    throw new RangeError(`Internal stage out of range: ${n}`);
  }
  return CLIENT_KEY_BY_STAGE[n];
}

// The internal "Move to" rule only. Send for review (6 -> 7) and Arun's
// approval (7 -> 8) are separate workflow actions and are not covered here.
export function canManualMove(from, to) {
  if (!inRange(from) || !inRange(to) || from === to) return false;

  if (from <= 6) {
    if (to < from) return true; // back to any earlier stage
    if (from <= 5 && to === 6) return true; // 1.2: jump straight to 6, so a new document reaches it in one move
    return to === from + 1 && to !== REVIEW_STAGE; // one step forward, never into 7
  }

  if (from === REVIEW_STAGE) {
    return to <= 6; // back to 1-6 only; forward needs approval
  }

  // from 8..12
  if (to === from + 1) return true; // one step forward (12 has none)
  if (to <= 6) return true; // back to 1-6 (resets review)
  // Back into the fix loop: any stage from 8 up to from-1. Allowed from 8-12,
  // so a Deployed (11) or Live reporting (12) item can be fixed without a new
  // approval. Stage 7 is excluded here (to >= 8), so it is never a manual target.
  return to >= FIX_LOOP_FIRST && to < from;
}

// Moving back to stage 7 or earlier from 8 or later withdraws the review.
// Any move that lands on 8 or later (including fix loops from 8-12) keeps the
// current review state.
export function reviewStateAfterManualMove(from, to, currentReviewState) {
  if (to <= REVIEW_STAGE && from >= REVIEW_STAGE) return 'none';
  return currentReviewState;
}

// Average client-stage weight over non-archived items, as a whole percent.
// Unknown clientStage values count as 0. Empty list (or all archived) is 0.
export function progressPercent(items) {
  const active = items.filter(item => !item.archived);
  if (active.length === 0) return 0;
  const sum = active.reduce((acc, item) => {
    const weight = Object.hasOwn(PROGRESS_WEIGHT, item.clientStage)
      ? PROGRESS_WEIGHT[item.clientStage]
      : 0;
    return acc + weight;
  }, 0);
  return Math.round((sum / active.length) * 100);
}
