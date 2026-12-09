// Google Drive file chooser behind one promise-returning function (spec: in-app document upload).
// Loads Google Identity Services (token) and the Picker on first use only. Scope is drive.file and nothing else.
// Every failure is a plain coded Error ('drive_unavailable', 'drive_script_failed', 'drive_token_failed'); raw Google
// errors never leave this module. Config is { apiKey, clientId, appId, folderId }.
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const GSI_SRC = 'https://accounts.google.com/gsi/client';
const API_SRC = 'https://apis.google.com/js/api.js';
const PLACEHOLDER = 'REPLACE_FROM_SETUP';
const TOKEN_MARGIN_S = 60;
const PICKER_LOAD_TIMEOUT_MS = 20000;
const TOKEN_WAIT_MS = 120000; // a token request that never answers must not hang the button

const coded = (code) => new Error(code);

function isUsable(config) {
  if (!config || typeof config !== 'object') return false;
  return !Object.values(config).some((v) => v === PLACEHOLDER);
}

/**
 * @returns {{ available: boolean, pick(opts: { loginHint: string }): Promise<{ url: string } | { cancelled: true }> }}
 */
export function createDrive(config, {
  win = globalThis.window,
  now = Date.now,
  setTimeout: setT = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: clearT = (id) => globalThis.clearTimeout(id),
} = {}) {
  if (!isUsable(config)) {
    return {
      available: false,
      pick: () => Promise.reject(coded('drive_unavailable')),
      preload: () => Promise.resolve(),
      cancel: () => {},
    };
  }

  const scripts = new Map(); // src -> promise, so each script is added once per instance
  let token = null; // { value, validUntil }
  let pending = null;
  let gsiLoaded = false;
  let pickerLoaded = false;
  let showing = null; // { picker, resolve } while the Picker is open

  const loadScript = (src) => {
    if (scripts.has(src)) return scripts.get(src);
    const p = new Promise((resolve, reject) => {
      const doc = win.document;
      const el = doc.createElement('script');
      el.src = src;
      el.async = true;
      el.onload = () => { if (src === GSI_SRC) gsiLoaded = true; resolve(); };
      el.onerror = () => { scripts.delete(src); reject(coded('drive_script_failed')); }; // a later pick may try again
      doc.head.appendChild(el);
    });
    scripts.set(src, p);
    return p;
  };

  let pickerReady = null; // gapi.load('picker') runs once; a failure clears it so a later pick can try again
  const loadPicker = () => {
    if (!pickerReady) {
      pickerReady = loadScript(API_SRC).then(() => new Promise((resolve, reject) => {
        win.gapi.load('picker', {
          callback: () => { pickerLoaded = true; resolve(); },
          onerror: () => reject(coded('drive_script_failed')),
          timeout: PICKER_LOAD_TIMEOUT_MS,
          ontimeout: () => reject(coded('drive_script_failed')),
        });
      })).catch((err) => { pickerReady = null; throw err; });
    }
    return pickerReady;
  };

  // Resolves { token } or { cancelled: true }; rejects drive_token_failed.
  const getToken = (loginHint) => {
    const hint = String(loginHint || '').toLowerCase();
    // The token belongs to the account it was issued for: another login hint asks again.
    if (token && token.hint === hint && now() < token.validUntil) return Promise.resolve({ token: token.value });
    return new Promise((resolve, reject) => {
      let timer = null;
      const settle = (fn, v) => { if (timer !== null) { clearT(timer); timer = null; } fn(v); };
      timer = setT(() => { timer = null; reject(coded('drive_token_failed')); }, TOKEN_WAIT_MS);
      try {
        const client = win.google.accounts.oauth2.initTokenClient({
          client_id: config.clientId,
          scope: SCOPE,
          login_hint: loginHint,
          callback: (resp) => {
            if (!resp || resp.error || !resp.access_token) { settle(reject, coded('drive_token_failed')); return; }
            const seconds = Number(resp.expires_in) || 0;
            token = { value: resp.access_token, hint, validUntil: now() + (seconds - TOKEN_MARGIN_S) * 1000 };
            settle(resolve, { token: resp.access_token });
          },
          error_callback: (err) => {
            if (err && err.type === 'popup_closed') settle(resolve, { cancelled: true });
            else settle(reject, coded('drive_token_failed'));
          },
        });
        client.requestAccessToken({ prompt: '' });
      } catch {
        settle(reject, coded('drive_token_failed')); // a synchronous throw must not leave the timer running
      }
    });
  };

  const showPicker = (accessToken) => new Promise((resolve) => {
    const { picker } = win.google;
    const done = (v) => { showing = null; resolve(v); };
    const builder = new picker.PickerBuilder()
      .setAppId(config.appId)
      .setOAuthToken(accessToken)
      .setDeveloperKey(config.apiKey)
      .addView(new picker.DocsUploadView().setParent(config.folderId))
      .addView(new picker.DocsView().setParent(config.folderId).setIncludeFolders(false))
      .setCallback((data) => {
        if (!data) return;
        if (data.action === picker.Action.PICKED) {
          const id = data.docs && data.docs[0] && data.docs[0].id;
          // A pick without a file id gives nothing to link: treat it as cancelled rather than hang.
          done(id ? { url: `https://drive.google.com/file/d/${id}/view` } : { cancelled: true });
        } else if (data.action === picker.Action.CANCEL) {
          done({ cancelled: true });
        } // other actions (for example 'loaded') are ignored
      });
    const built = builder.build();
    showing = { picker: built, resolve: done };
    built.setVisible(true);
  });

  const afterToken = (got) => (got.cancelled ? got : showPicker(got.token));

  // With both scripts already loaded (see preload) the token request is made synchronously inside the tap, because
  // browsers only allow Google's popup shortly after the tap; no awaited step may come before it.
  function run(loginHint) {
    if (gsiLoaded && pickerLoaded) return getToken(loginHint).then(afterToken);
    return Promise.all([loadScript(GSI_SRC), loadPicker()]).then(() => getToken(loginHint)).then(afterToken);
  }

  return {
    available: true,
    // Start loading Google's scripts early so a later tap needs no network wait. Failures are swallowed: pick retries.
    preload() {
      return Promise.all([loadScript(GSI_SRC), loadPicker()]).then(() => {}, () => {});
    },
    // Close a Picker that is still showing (for example when the view is left) and resolve its pick as cancelled.
    cancel() {
      const s = showing;
      if (!s) return;
      try { s.picker.setVisible(false); } catch { /* already gone */ }
      try { if (typeof s.picker.dispose === 'function') s.picker.dispose(); } catch { /* already gone */ }
      s.resolve({ cancelled: true });
    },
    pick({ loginHint } = {}) {
      if (pending) return pending;
      const p = run(loginHint).catch((err) => {
        // Never surface raw Google errors: a coded error stays as is, anything else is a script failure.
        throw err && /^drive_/.test(err.message) ? err : coded('drive_script_failed');
      });
      pending = p;
      const clear = () => { if (pending === p) pending = null; };
      p.then(clear, clear);
      return p;
    },
  };
}
