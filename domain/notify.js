// Pure notification-recipient rules. No Firebase imports.
// Always excludes the actor and inactive users; output is lower-cased,
// de-duplicated and sorted ascending.

const lc = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');

const BY_ROLE = {
  sent_for_review: (skip) => (skip ? ['approver'] : ['bridge']),
  verified: () => ['approver'],
  approved: () => ['admin', 'internal'],
  requested_changes: () => ['admin', 'internal'],
  undone: () => ['admin', 'internal'],
  input_submitted: () => ['admin', 'internal'],
};
const OWNER_VERBS = ['input_created', 'input_reminded'];
const ASSIGNEE_VERBS = ['version_added'];
const NOBODY = ['moved_stage', 'input_accepted'];

export function recipientsFor(verb, { actorEmail, users = [], input, skipVerification, assigneeEmail } = {}) {
  const actor = lc(actorEmail);
  const active = users.filter((u) => u && u.active && lc(u.email));
  let emails;
  if (Object.hasOwn(BY_ROLE, verb)) {
    const roles = BY_ROLE[verb](Boolean(skipVerification));
    emails = active.filter((u) => roles.includes(u.role)).map((u) => lc(u.email));
  } else if (OWNER_VERBS.includes(verb)) {
    const owner = lc(input && input.ownerEmail);
    emails = active.filter((u) => lc(u.email) === owner).map((u) => owner);
  } else if (ASSIGNEE_VERBS.includes(verb)) {
    const assignee = lc(assigneeEmail);
    emails = active.filter((u) => lc(u.email) === assignee).map(() => assignee);
  } else if (NOBODY.includes(verb)) {
    emails = [];
  } else {
    throw new Error(`Unknown notification verb: ${verb}`);
  }
  return [...new Set(emails)].filter((e) => e !== actor).sort();
}
