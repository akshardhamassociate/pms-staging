#!/usr/bin/env node
// Seeds Firestore for the PMS. Node 18+ only, no extra packages: it writes through the Firestore REST API.
//
//   node scripts/seed.js --local --demo                           emulator (project demo-pms): test users + demo data
//   node scripts/seed.js --project akd-pms-staging --demo         staging demo data, only before real users exist (refused on akd-pms-live)
//   node scripts/seed.js --project <id> --users users.json        real users: [{ "email", "name", "role", "team" }]
//   node scripts/seed.js --project <id> --meta 1.1.0 [--min]      meta/app versions
//
// --local talks to the emulator (FIRESTORE_EMULATOR_HOST, default 127.0.0.1:8080) as the owner (rules bypassed).
// --project talks to the real project with the access token of the gcloud account (Cloud Shell is already signed
// in; with no token the script prints the fix, see NO_TOKEN_MESSAGE below). The token is never printed.
// Every run is one atomic commit: either everything is written or nothing is. Nothing is ever deleted.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PROJECTS = { local: 'demo-pms', staging: 'akd-pms-staging', live: 'akd-pms-live' };
const REAL_PROJECTS = [PROJECTS.staging, PROJECTS.live];
const ROLES = ['admin', 'internal', 'approver', 'bridge', 'coordinator'];
const INTERNAL_ROLES = ['admin', 'internal'];
const USER_KEYS = ['email', 'name', 'role', 'team', 'initials'];
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SEED_BY = 'seed-script';

// ------------------------------------------------------------------ arguments

/** Parses the command line. Throws an Error with a plain message for anything it refuses. */
export function parseArgs(argv) {
  const out = { local: false, projectId: null, demo: false, usersFile: null, meta: null, min: false };
  let project = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--local') out.local = true;
    else if (a === '--demo') out.demo = true;
    else if (a === '--min') out.min = true;
    else if (a === '--project') {
      project = argv[i + 1] || '';
      i += 1;
    } else if (a === '--users') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('--users needs a file: --users users.json');
      out.usersFile = argv[i + 1];
      i += 1;
    } else if (a === '--meta') {
      out.meta = argv[i + 1] || '';
      i += 1;
    } else throw new Error(`Unknown option ${a}`);
  }
  if (out.local === (project !== null)) throw new Error('Choose exactly one target: --local or --project <id>');
  if (project !== null && !REAL_PROJECTS.includes(project)) {
    throw new Error(`Unknown project ${project}. Use ${REAL_PROJECTS.join(' or ')} (or --local for the emulator).`);
  }
  out.projectId = out.local ? PROJECTS.local : project;
  if (!out.demo && !out.usersFile && out.meta === null) throw new Error('Nothing to do: add --demo, --users or --meta');
  if (out.meta !== null && !VERSION_RE.test(out.meta)) throw new Error('--meta needs a version like 1.1.0 (MAJOR.MINOR.PATCH)');
  if (out.min && out.meta === null) throw new Error('Use --min only with --meta');
  if (out.demo && out.projectId === PROJECTS.live) {
    throw new Error(`Refusing to write demo data to ${PROJECTS.live}. Demo data is for the emulator and staging only.`);
  }
  return out;
}

// ------------------------------------------------------------------ users.json

function initialsOf(name) {
  const words = name.split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : name.slice(0, 2);
  return letters.toUpperCase();
}

/**
 * Checks every row of a users file. -> { users, errors }. users is empty when any row is bad, so a bad file writes
 * nothing. Emails (the document ids) are lower-cased (D16); team is derived from the role when missing.
 */
export function validateUsers(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { users: [], errors: ['The users file must be a JSON list of users'] };
  const errors = [];
  const users = [];
  const seen = new Set();
  rows.forEach((row, i) => {
    const at = `Row ${i + 1}`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      errors.push(`${at}: must be an object with email, name and role`);
      return;
    }
    const unknown = Object.keys(row).find((k) => !USER_KEYS.includes(k));
    if (unknown) { errors.push(`${at}: unknown field ${unknown}`); return; }
    const email = typeof row.email === 'string' ? row.email.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email) || email.includes('/')) { errors.push(`${at}: email must be a valid email address`); return; }
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    if (!name || name.length > 80) { errors.push(`${at}: name is required (up to 80 characters)`); return; }
    if (!ROLES.includes(row.role)) { errors.push(`${at}: role must be one of ${ROLES.join(', ')}`); return; }
    const expectedTeam = INTERNAL_ROLES.includes(row.role) ? 'akshardham' : 'client';
    if (row.team !== undefined && !['akshardham', 'client'].includes(row.team)) {
      errors.push(`${at}: team must be akshardham or client`);
      return;
    }
    if (row.team !== undefined && row.team !== expectedTeam) {
      errors.push(`${at}: team must be ${expectedTeam} for role ${row.role}`);
      return;
    }
    let initials = initialsOf(name);
    if (row.initials !== undefined) {
      if (typeof row.initials !== 'string' || !row.initials.trim() || row.initials.trim().length > 3) {
        errors.push(`${at}: initials must be 1 to 3 characters`);
        return;
      }
      initials = row.initials.trim();
    }
    if (seen.has(email)) { errors.push(`${at}: ${email} appears more than once`); return; }
    seen.add(email);
    users.push({ email, name, role: row.role, team: expectedTeam, initials });
  });
  return errors.length ? { users: [], errors } : { users, errors };
}

// ------------------------------------------------------------------ meta/app

const cmp = (a, b) => {
  const x = VERSION_RE.exec(a).slice(1).map(Number);
  const y = VERSION_RE.exec(b).slice(1).map(Number);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
};

/** The meta/app fields to write. First write: both versions. Later: latestAppVersion only, unless min. */
export function metaFields(existing, version, { min }) {
  const latest = existing && typeof existing.latestAppVersion === 'string' && VERSION_RE.test(existing.latestAppVersion)
    ? existing.latestAppVersion : null;
  if (latest && cmp(version, latest) < 0) {
    throw new Error(`Refusing: ${version} is lower than the current latestAppVersion ${latest}`);
  }
  if (!existing || min) return { latestAppVersion: version, minAppVersion: version };
  return { latestAppVersion: version };
}

// ------------------------------------------------------------------ demo data

// The six test users of the rules tests (Task 5).
const DEMO_USERS = {
  'krishan@ex.com': { name: 'Krishan', role: 'admin', team: 'akshardham', active: true, initials: 'KR' },
  'luv@ex.com': { name: 'Luv', role: 'internal', team: 'akshardham', active: true, initials: 'LV' },
  'arun@ex.com': { name: 'Arun', role: 'approver', team: 'client', active: true, initials: 'AR' },
  'himanshu@ex.com': { name: 'Himanshu', role: 'bridge', team: 'client', active: true, initials: 'HI' },
  'pranjal@ex.com': { name: 'Pranjal', role: 'coordinator', team: 'client', active: true, initials: 'PR' },
  'old@ex.com': { name: 'Old', role: 'internal', team: 'akshardham', active: false, initials: 'OL' },
};

// IST wall-clock time -> Date.
const ist = (ymd, hm = '10:00') => new Date(`${ymd}T${hm}:00+05:30`);
const drive = (slug) => `https://drive.google.com/file/d/${slug}/view`;

// The ten items of docs/design/desktop-dashboard-demo.html: [id, title, type, internal stage, due, owner].
const DEMO_ITEMS = [
  ['social-media-sop', 'Social media SOP', 'sop', 3, '2026-12-20', 'Luv'],
  ['email-campaign-sop', 'Email campaign SOP', 'sop', 2, '2026-12-22', 'Luv'],
  ['event-marketing-sop', 'Event marketing SOP', 'sop', 1, '2026-12-27', 'Bhavesh'],
  ['referral-sop', 'Referral SOP', 'sop', 6, '2026-12-16', 'Luv'],
  ['lead-qualification-sop', 'Lead qualification SOP', 'sop', 7, '2026-12-10', 'Luv'],
  ['sample-output-format', 'Sample output format', 'template', 7, '2026-12-09', 'Krishan'],
  ['content-calendar-sop', 'Content calendar SOP', 'sop', 8, '2026-12-14', 'Luv'],
  ['marketing-executive-contract', 'Marketing executive contract', 'position_contract', 8, '2026-12-15', 'Krishan'],
  ['brain-org-chart', 'Brain: org chart', 'brain', 8, '2026-12-12', 'Luv'],
  ['digital-ads-sop', 'Digital ads SOP', 'sop', 9, '2026-12-11', 'Luv'],
];
const CLIENT_STAGE = (n) => (n <= 6 ? 'discussion' : n === 7 ? 'solution_review' : n === 8 ? 'building' : n <= 10 ? 'testing' : 'live');
const STAGE_LABEL = { building: 'Building', testing: 'Testing' };

const LEAD_V1 = {
  purpose: 'Decide quickly whether a new lead is worth a sales call.',
  steps: ['Capture the lead from the website form or a call', 'Check budget, location and timeline against the fit criteria',
    'Score the lead from 1 to 10', 'Send good leads to sales', 'Add the rest to the nurture list'],
  changes: [],
};
const LEAD_V2 = {
  purpose: 'Decide within 10 minutes whether a new lead is worth a sales call.',
  steps: ['Capture the lead from the website form or a call', 'Check budget, location and timeline against the fit criteria',
    'Score the lead from 1 to 10', 'Send leads scoring 7 or more to sales within 10 minutes', 'Add the rest to the nurture list'],
  changes: ['Added a 10-minute response target', 'Removed the duplicate phone number check'],
};
const SAMPLE_V1 = {
  purpose: 'The standard layout every SOP will follow, so each one reads the same way.',
  steps: ['Purpose and owner', 'Inputs needed', 'Step-by-step process', 'Output format', 'Quality check and approval point'],
  changes: [],
};

// Activity sentences, as domain/format.js activityText writes them.
const TEXT = {
  item_created: (c) => `created ${c.title}`,
  moved_stage: (c) => `moved ${c.title} to ${c.stage.toLowerCase()}`,
  sent_for_review: (c) => `sent ${c.title} v${c.version} for review`,
  verified: (c) => `verified ${c.title} and sent it for approval`,
  requested_changes: (c) => `requested changes on ${c.title}: ${c.note}`,
  input_created: (c) => `asked for ${c.title}`,
  input_submitted: (c) => `submitted ${c.title}`,
};

/**
 * The demo data as { 'collection/id[/sub/id]': data }. Timestamps are Dates; every doc has created/updated stamps.
 * Item, input and activity ids are fixed, so a second run overwrites the same docs.
 */
export function demoDocs() {
  const docs = {};
  const stamp = (by, at) => ({ createdAt: at, createdBy: by, updatedAt: at, updatedBy: by });
  const userStamp = stamp('krishan@ex.com', ist('2026-11-24'));
  for (const [email, u] of Object.entries(DEMO_USERS)) docs[`users/${email}`] = { ...u, ...userStamp };

  [['kickoff', 'Kickoff', '2026-12-01', 'done'], ['brain-v0', 'Brain v0', '2026-12-12', 'in_progress'],
    ['pilot-sop', 'Pilot SOP', '2026-12-18', 'upcoming'], ['marketing-live', 'Marketing live', '2027-02-28', 'upcoming'],
  ].forEach(([id, title, dueDate, status], i) => {
    docs[`milestones/${id}`] = { title, dueDate, status, order: i + 1, ...stamp('krishan@ex.com', ist('2026-11-24')) };
  });

  let n = 0;
  const lastFor = {};
  const act = (email, verb, target, ctx, at, extra = {}) => {
    n += 1;
    const id = `demo-act-${String(n).padStart(2, '0')}`;
    const u = DEMO_USERS[email];
    docs[`activity/${id}`] = {
      actorEmail: email, actorName: u.name, team: u.team, verb, ...target, text: TEXT[verb](ctx),
      clientVisible: extra.clientVisible === undefined ? true : extra.clientVisible, ...stamp(email, at),
      ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'clientVisible')),
    };
    lastFor[target.itemId || target.inputId] = { id, at, by: email };
    return id;
  };

  DEMO_ITEMS.forEach(([id, title], i) => {
    act('luv@ex.com', 'item_created', { itemId: id }, { title }, ist('2026-11-25', `1${i}:00`));
  });

  // Lead qualification: v1 sent, verified, changes requested; v2 sent and verified by Himanshu (awaiting Arun).
  const lead = { itemId: 'lead-qualification-sop' };
  const leadTitle = 'Lead qualification SOP';
  act('luv@ex.com', 'sent_for_review', lead, { title: leadTitle, version: 1 }, ist('2026-11-28', '11:00'), { version: 1 });
  act('himanshu@ex.com', 'verified', lead, { title: leadTitle }, ist('2026-11-28', '15:00'), { version: 1 });
  const note = 'Add a response time target and drop the duplicate phone check';
  act('arun@ex.com', 'requested_changes', lead, { title: leadTitle, note }, ist('2026-11-29', '12:00'),
    { note, fromReviewState: 'awaiting_approval', version: 1 });
  act('luv@ex.com', 'sent_for_review', lead, { title: leadTitle, version: 2 }, ist('2026-12-02', '10:00'), { version: 2 });
  act('himanshu@ex.com', 'verified', lead, { title: leadTitle }, ist('2026-12-02', '12:30'), { version: 2 });

  // Sample output format: Krishan sent v1 straight to Arun (verification skipped).
  act('krishan@ex.com', 'sent_for_review', { itemId: 'sample-output-format' }, { title: 'Sample output format', version: 1 },
    ist('2026-12-03', '11:00'), { version: 1, skipVerification: true });

  // Building and testing items: moved there by Luv.
  DEMO_ITEMS.filter(([, , , s]) => s >= 8).forEach(([id, title, , s], i) => {
    const stage = STAGE_LABEL[CLIENT_STAGE(s)];
    act('luv@ex.com', 'moved_stage', { itemId: id }, { title, stage }, ist('2026-12-04', `1${i}:00`), { clientVisible: true });
  });

  const VERSIONS = {
    'lead-qualification-sop': [[1, LEAD_V1, ist('2026-11-28', '11:00'), 'lead-qualification-sop-v1'],
      [2, LEAD_V2, ist('2026-12-02', '10:00'), 'lead-qualification-sop-v2']],
    'sample-output-format': [[1, SAMPLE_V1, ist('2026-12-03', '11:00'), 'sample-output-format-v1']],
  };

  for (const [id, title, type, stage, dueDate, ownerName] of DEMO_ITEMS) {
    const clientStage = CLIENT_STAGE(stage);
    const versions = VERSIONS[id] || [];
    const last = lastFor[id];
    docs[`items/${id}`] = {
      title, type, function: 'marketing', clientStage,
      reviewState: stage === 7 ? 'awaiting_approval' : stage >= 8 ? 'approved' : 'none',
      currentVersion: versions.length, dueDate, ownerName, archived: false, lastActivityId: last.id,
      createdAt: ist('2026-11-25'), createdBy: 'luv@ex.com', updatedAt: last.at, updatedBy: last.by,
    };
    docs[`itemsInternal/${id}`] = {
      internalStage: stage, difficulty: ['easy', 'moderate', 'tough'][stage % 3],
      researchNotes: id === 'lead-qualification-sop' ? 'Bhavesh completed research on lead qualification.' : '',
      feasibilityNotes: '', assigneeEmail: 'luv@ex.com', ...stamp('luv@ex.com', ist('2026-11-25')),
    };
    for (const [number, v, at, slug] of versions) {
      const by = id === 'sample-output-format' ? 'krishan@ex.com' : 'luv@ex.com';
      docs[`items/${id}/versions/${number}`] = { number, ...v, docUrl: drive(slug), sentForReviewAt: at, ...stamp(by, at) };
    }
  }

  // Inputs (demo IN list).
  const INPUTS = [
    ['org-structure', 'Org structure', 'The current org chart with names and reporting lines.', '2026-12-01'],
    ['ai-brain-questionnaire', 'AI brain questionnaire', 'Answers to the questionnaire for the company brain.', '2026-12-07'],
    ['marketing-activity-list', 'Marketing activity list', 'Every marketing activity the team runs today.', '2026-12-09'],
  ];
  INPUTS.forEach(([id, title, description, dueDate], i) => {
    act('luv@ex.com', 'input_created', { inputId: id }, { title }, ist('2026-11-26', `1${i}:00`));
  });
  const submittedAt = ist('2026-12-01', '16:00');
  act('pranjal@ex.com', 'input_submitted', { inputId: 'org-structure' }, { title: 'Org structure' }, submittedAt);
  INPUTS.forEach(([id, title, description, dueDate]) => {
    const last = lastFor[id];
    const done = id === 'org-structure';
    docs[`inputs/${id}`] = {
      title, description, ownerEmail: 'pranjal@ex.com', dueDate, status: done ? 'submitted' : 'open',
      driveUrl: done ? drive('org-structure') : '', ...(done ? { submittedAt } : {}), lastActivityId: last.id,
      createdAt: ist('2026-11-26'), createdBy: 'luv@ex.com', updatedAt: last.at, updatedBy: last.by,
    };
  });
  return docs;
}

// ------------------------------------------------------------------ Firestore REST

/** Plain JS -> Firestore REST `fields`. */
export function encodeFields(obj) {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, encodeValue(v)]));
}

function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: v.length ? { values: v.map(encodeValue) } : {} };
  if (typeof v === 'object') return { mapValue: { fields: encodeFields(v) } };
  throw new Error(`Cannot encode ${typeof v}`);
}

/** Firestore REST `fields` -> plain JS (the types encodeFields writes). */
export function decodeFields(fields) {
  return Object.fromEntries(Object.entries(fields || {}).map(([k, v]) => [k, decodeValue(v)]));
}

function decodeValue(v) {
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('stringValue' in v) return v.stringValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields);
  return undefined;
}

export const NO_TOKEN_MESSAGE = [
  'Could not get a Google access token: Cloud Shell has no active account.',
  'Fix: in Cloud Shell open the three-dot menu > Restart, click Authorize when asked, then run this command again.',
  '(Or run: gcloud auth login --no-launch-browser - copy the whole link, not just the first line.)',
].join('\n');

const gcloudToken = () => execFileSync('gcloud', ['auth', 'print-access-token'], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: process.platform === 'win32',
});

export function accessToken({ exec = gcloudToken } = {}) {
  try {
    return String(exec()).trim();
  } catch {
    throw new Error(NO_TOKEN_MESSAGE);
  }
}

function restClient({ local, projectId }) {
  const host = local ? `http://${process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080'}` : 'https://firestore.googleapis.com';
  const dbPath = `projects/${projectId}/databases/(default)`;
  const base = `${host}/v1/${dbPath}/documents`;
  const headers = { 'content-type': 'application/json' };
  if (local) headers.authorization = 'Bearer owner'; // the emulator's admin token: security rules are bypassed
  else {
    headers.authorization = `Bearer ${accessToken()}`;
    headers['x-goog-user-project'] = projectId;
  }
  const failed = async (res, what) => {
    let detail = '';
    try { detail = (await res.json()).error.message; } catch { /* no JSON body */ }
    return new Error(`${what} failed (${res.status})${detail ? `: ${detail}` : ''}`);
  };
  return {
    name: (path) => `${dbPath}/documents/${path}`,
    async get(path) {
      const res = await fetch(`${base}/${path}`, { headers });
      if (res.status === 404) return null;
      if (!res.ok) throw await failed(res, `Reading ${path}`);
      return decodeFields((await res.json()).fields);
    },
    async commit(writes) {
      const res = await fetch(`${base}:commit`, { method: 'POST', headers, body: JSON.stringify({ writes }) });
      if (!res.ok) throw await failed(res, 'Writing');
    },
  };
}

// ------------------------------------------------------------------ run

/** Builds the writes for `opts` (from parseArgs) and commits them in one atomic commit. */
export async function runSeed(opts, { log = console.log, client } = {}) {
  const db = client || restClient(opts);
  const writes = [];
  const summary = [];
  const set = (path, data) => writes.push({ update: { name: db.name(path), fields: encodeFields(data) } });
  const merge = (path, data) => writes.push({
    update: { name: db.name(path), fields: encodeFields(data) }, updateMask: { fieldPaths: Object.keys(data) },
  });
  const now = new Date();

  if (opts.usersFile) {
    let rows;
    try {
      rows = JSON.parse(readFileSync(opts.usersFile, 'utf8'));
    } catch (err) {
      throw new Error(`Could not read ${opts.usersFile} as JSON: ${err.message}`);
    }
    const { users, errors } = validateUsers(rows);
    if (errors.length) throw new Error(`Nothing written. Fix ${opts.usersFile}:\n  ${errors.join('\n  ')}`);
    for (const u of users) {
      const existing = await db.get(`users/${u.email}`);
      const fields = { name: u.name, role: u.role, team: u.team, initials: u.initials, active: true, updatedAt: now, updatedBy: SEED_BY };
      if (existing) merge(`users/${u.email}`, fields);
      else set(`users/${u.email}`, { ...fields, createdAt: now, createdBy: SEED_BY });
      summary.push(`users/${u.email} (${u.role}, ${existing ? 'updated' : 'created'})`);
    }
  }

  if (opts.demo) {
    const docs = demoDocs();
    for (const [path, data] of Object.entries(docs)) set(path, data);
    const count = (p) => Object.keys(docs).filter((k) => k.startsWith(p) && k.split('/').length === 2).length;
    summary.push(`demo data: ${count('users/')} users, ${count('milestones/')} milestones, ${count('items/')} items `
      + `(+ itemsInternal and ${Object.keys(docs).filter((k) => k.includes('/versions/')).length} versions), `
      + `${count('inputs/')} inputs, ${count('activity/')} activity records`);
  }

  if (opts.meta) {
    const existing = await db.get('meta/app');
    const fields = metaFields(existing, opts.meta, { min: opts.min });
    const stamped = { ...fields, updatedAt: now, updatedBy: SEED_BY };
    if (existing) merge('meta/app', stamped);
    else set('meta/app', { ...stamped, createdAt: now, createdBy: SEED_BY });
    summary.push(`meta/app ${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }

  if (writes.length > 500) throw new Error(`Too many writes for one commit (${writes.length}); split the users file.`);
  await db.commit(writes);
  log(`Wrote to ${opts.projectId}${opts.local ? ' (emulator)' : ''}:`);
  for (const line of summary) log(`  ${line}`);
  return { writes: writes.length };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    await runSeed(opts);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
