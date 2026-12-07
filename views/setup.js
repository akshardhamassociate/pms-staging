import { h } from '../ui/dom.js';
import { authFrame } from './authShell.js';

export function renderSetupNotFinished(root, envName) {
  root.replaceChildren(authFrame(
    h('h1', null, 'Setup not finished'),
    h('p', { class: 'mu auth-sub' },
      `This app isn't connected to Firebase yet. Add the Firebase settings for ${envName} in core/env.js (see docs/SETUP.md).`),
  ));
}
