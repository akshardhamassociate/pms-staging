# Deploy 1.0.0 to staging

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
curl -s https://akshardhamassociate.github.io/pms-staging/sw.js | grep "APP_VERSION = '1.0.0'"
```

Then:

```
node scripts/seed.js --project akd-pms-staging --meta 1.0.0
```

Between a deploy and Refresh, the new index.html runs with the old cached modules. Never change the import map or the
stylesheet links without a forced update: add `--min` to the `--meta` line.
