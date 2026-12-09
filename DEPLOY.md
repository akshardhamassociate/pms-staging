# Deploy 1.2.0 to staging

Run in Google Cloud Shell (signed in as the project owner), one step at a time.

## 1. Get the files and deploy rules and indexes

```
git clone https://github.com/akshardhamassociate/pms-staging.git && cd pms-staging
# second deploy and later: cd pms-staging && git pull
gcloud config set project akd-pms-staging
npm ci
npx firebase-tools deploy --only firestore:rules,firestore:indexes --project akd-pms-staging
```

If `npx firebase-tools deploy` says it failed to authenticate, run `npx firebase-tools login --no-localhost` and retry.

If the seed script later says "Cloud Shell has no active account" (every new Cloud Shell session loses the gcloud login):
open the three-dot menu > Restart, click Authorize when asked, then run the command again.
Or run `gcloud auth login --no-launch-browser` and copy the whole link, not just the first line.

Wait until every index shows Enabled in the Firebase console (Firestore Database > Indexes)
before step 2 and before inviting anyone. New indexes take a few minutes to build; until they are Enabled the app's
lists fail to load ("Couldn't load ..."). From Cloud Shell, this shows each index's state (every row must say READY):

```
gcloud firestore indexes composite list --project akd-pms-staging
```

and this lists the indexes that were deployed (compare with firestore.indexes.json):

```
npx firebase-tools firestore:indexes --project akd-pms-staging
```

## 2. Users

Create users.json in Cloud Shell (never commit it): run `cat > users.json`, paste the list, press Enter, then Ctrl-D
(or use `nano users.json`). Format:
`[{ "email": "name@company.com", "name": "Name", "role": "approver", "team": "client" }]`.
Roles: admin, internal (team akshardham); approver, bridge, coordinator (team client). Ids are lower-cased; any bad row
stops the script before anything is written. Users are never deleted, and `--users` sets every listed user active,
so re-running an old file reactivates people who were turned off since.

```
node scripts/seed.js --project akd-pms-staging --users users.json
```

Do not run --demo on a project that has real users: the demo users (@ex.com, one of them an admin) would be active.
If demo data is ever needed on staging, set `active` to false on every @ex.com user in the console right after.

## 3. Raise the app version, only after GitHub Pages serves the new files

Users are told about a new version from meta/app; raising it before Pages serves the new files would offer an update
that is not there yet. Wait until this prints a line (Pages can take a few minutes):

```
curl -s https://akshardhamassociate.github.io/pms-staging/sw.js | grep "APP_VERSION = '1.2.0'"
```

Then:

```
node scripts/seed.js --project akd-pms-staging --meta 1.2.0
```

Between a deploy and Refresh, the new index.html runs with the old cached modules. Never change the import map or the
stylesheet links without a forced update: add `--min` to the `--meta` line.

## Data entered in the Firebase console

The app reads these documents with exact field names and types. A document that does not match is silently left out
(it is not an error anyone sees), so check them carefully.

Users: never create them by hand. Always use `node scripts/seed.js --project akd-pms-staging --users users.json`
(step 2). It writes the lower-case email as the document id, `active` (boolean true, not the text "true"),
`name`, `team` (akshardham or client) and `role` (admin, internal, approver, bridge or coordinator). A user
with a mixed-case id or a text `active` cannot sign in and is missing from every list.

Milestones (collection `milestones`, one document each, any id) need all four fields:
- `order` (a number, not text: 1, 2, 3 ... in the order they happen; a milestone without a numeric order is listed last)
- `title` (text, for example "Pilot SOP")
- `dueDate` (text, YYYY-MM-DD, for example 2026-12-18)
- `status` (`upcoming`, `in_progress` or `done`): the Overview shows the first one by order that is not done
