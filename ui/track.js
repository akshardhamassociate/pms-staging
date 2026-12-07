// Project journey track: one bead per item on the five client stages, the progress percentage,
// and stage names that list their items. Presentational only: plain data in, callbacks out.
import { h } from './dom.js';
import { prefersReducedMotion } from './motion.js';
import { CLIENT_STAGES, progressPercent } from '../domain/stages.js';

const LINE_DELAY_MS = 60;
const BEAD_DELAY_MS = 350;
const BEAD_STAGGER_MS = 80;
const BEAD_FADE_MS = 400;
const COUNT_MS = 800;
const SPREAD_PX = 18;
// `left` is the bead's centre (CSS pulls it back by half its width), so 0px puts the left edge at -7px: the
// demo's load-sequence start, centred on the start of the line.
const START_LEFT = '0px';

const STAGE_INDEX = new Map(CLIENT_STAGES.map((s, i) => [s.key, i]));
// Under 720 px the stage names are shortened (mobile demo); the full name stays in the button's aria-label.
const SHORT_LABEL = { discussion: 'Discuss', solution_review: 'Review', building: 'Build', testing: 'Test', live: 'Live' };

let uid = 0;


function beadLeft(stageIndex, k, count) {
  const offset = (k - (count - 1) / 2) * SPREAD_PX;
  return `calc(${stageIndex * 20 + 10}% + ${offset}px)`;
}

// Options: onItemClick(item); headPrefix (text before the percentage, e.g. 'Phase 1 is '); headAside (a node shown
// beside the heading, e.g. the next milestone).
export function createTrack(container, { onItemClick, headPrefix = '', headAside = null } = {}) {
  const click = (item) => { if (onItemClick) onItemClick(item); };

  const pctEl = h('span', { class: 'trk-pct' }, '0%');
  const line = h('div', { class: 'trk-line' });
  const lane = h('div', { class: 'trk' },
    line,
    [1, 2, 3, 4].map((n) => h('div', { class: `trk-tick trk-tick-${n}` })));
  const stagesEl = h('div', { class: 'trk-stages' });
  const listId = `trk-list-${++uid}`;
  const listSlot = h('div', { class: 'trk-list-slot', id: listId });
  const rootEl = h('div', { class: 'trk-wrap' },
    h('div', { class: 'trk-top' }, h('p', { class: 'disp trk-head' }, headPrefix || null, pctEl, ' complete'), headAside),
    lane, stagesEl, listSlot);
  container.appendChild(rootEl);

  const beads = new Map(); // id -> { el, item, left, pending }
  const timers = new Set();
  let frame = null;
  let destroyed = false;
  let loaded = false;
  let shownPct = 0;
  let openStage = null; // client stage key
  let byStage = CLIENT_STAGES.map(() => []);
  let askFn = () => false;

  function later(fn, ms) {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!destroyed) fn();
    }, ms);
    timers.add(t);
  }

  function place(rec) {
    rec.pending = false;
    rec.el.style.left = rec.left;
    rec.el.classList.remove('pre');
  }

  function countTo(to) {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (prefersReducedMotion() || to === shownPct) {
      shownPct = to;
      pctEl.textContent = `${to}%`;
      return;
    }
    const from = shownPct;
    const start = Date.now();
    const step = () => {
      frame = null;
      if (destroyed) return;
      const t = Math.min(1, (Date.now() - start) / COUNT_MS);
      shownPct = Math.round(from + (to - from) * (1 - (1 - t) ** 3));
      pctEl.textContent = `${shownPct}%`;
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  }

  // Stage name buttons are built once and updated in place, so keyboard focus stays on them.
  const stageBtns = CLIENT_STAGES.map((s) => {
    const name = h('span', { class: 'trk-sn mu' }, s.label);
    const short = h('span', { class: 'trk-ss mu', 'aria-hidden': 'true' }, SHORT_LABEL[s.key] || s.label);
    const count = h('span', { class: 'trk-sc' });
    const btn = h('button', {
      type: 'button',
      class: 'stb',
      'aria-expanded': 'false',
      'aria-controls': listId,
      onclick: () => {
        openStage = openStage === s.key ? null : s.key;
        renderStages();
        renderList(true);
      },
    }, name, short, count);
    stagesEl.appendChild(btn);
    return { btn, count };
  });

  function renderStages() {
    CLIENT_STAGES.forEach((s, i) => {
      const list = byStage[i];
      const asks = list.filter((x) => askFn(x)).length;
      const open = openStage === s.key;
      const { btn, count } = stageBtns[i];
      btn.className = open ? 'stb sel' : 'stb';
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      count.className = asks ? 'trk-sc need' : 'trk-sc';
      count.textContent = asks ? `${asks} need you` : `${list.length} ${list.length === 1 ? 'item' : 'items'}`;
      btn.setAttribute('aria-label', `${s.label}, ${count.textContent}`);
    });
  }

  function renderList(animate) {
    if (openStage === null) {
      listSlot.replaceChildren();
      return;
    }
    const i = STAGE_INDEX.get(openStage);
    const list = byStage[i];
    // The list is rebuilt; keep keyboard focus on the same item (by id) if it is still listed.
    const active = document.activeElement;
    const focusedId = active && listSlot.contains(active) ? active.getAttribute('data-id') : null;
    const box = h('div', { class: animate ? 'trk-list fi' : 'trk-list' },
      list.length
        ? list.map((x) => h('button', { type: 'button', class: 'btn bs', 'data-id': x.id, onclick: () => click(x) },
          askFn(x) ? `${x.title} (needs you)` : x.title))
        : h('p', { class: 'mu trk-empty' }, `Nothing in ${CLIENT_STAGES[i].label.toLowerCase()} yet.`));
    listSlot.replaceChildren(box);
    if (focusedId !== null) {
      const again = [...box.querySelectorAll('button')].find((b) => b.getAttribute('data-id') === focusedId);
      if (again) again.focus();
    }
  }

  function update(items, { needsYou } = {}) {
    if (destroyed) return;
    askFn = typeof needsYou === 'function' ? needsYou : () => false;
    const reduced = prefersReducedMotion();
    const first = !loaded;
    loaded = true;

    byStage = CLIENT_STAGES.map(() => []);
    for (const item of items || []) {
      if (!item || item.archived) continue;
      const s = STAGE_INDEX.get(item.clientStage);
      if (s === undefined) continue;
      byStage[s].push(item);
    }

    const seen = new Set();
    let index = 0;
    byStage.forEach((list, s) => {
      list.forEach((item, k) => {
        const stage = CLIENT_STAGES[s];
        const left = beadLeft(s, k, list.length);
        let rec = beads.get(item.id);
        const isNew = !rec;
        if (isNew) {
          const el = h('button', { type: 'button', class: 'bead pre', 'data-id': item.id });
          const created = { el, item, left, pending: true, gone: false };
          el.addEventListener('click', () => { if (!created.gone) click(created.item); });
          el.style.left = START_LEFT;
          rec = created;
          beads.set(item.id, rec);
          lane.appendChild(el);
        }
        rec.item = item;
        rec.left = left;
        seen.add(item.id);
        const ask = !!askFn(item);
        rec.el.className = `bead st-${stage.key}${ask ? ' ask' : ''}${rec.pending ? ' pre' : ''}`;
        rec.el.setAttribute('aria-label', `${item.title}, ${stage.label}`);
        rec.el.setAttribute('title', item.title);

        if (reduced) {
          place(rec);
        } else if (first) {
          later(() => { if (beads.get(item.id) === rec && rec.pending) place(rec); }, BEAD_DELAY_MS + index * BEAD_STAGGER_MS);
        } else if (isNew) {
          void rec.el.offsetWidth; // paint the start position so the glide plays
          place(rec);
        } else if (!rec.pending) {
          rec.el.style.left = left;
        }
        // A bead still waiting for its load-sequence slot keeps rec.left and lands there when its timer fires.
        index += 1;
      });
    });

    for (const [id, rec] of beads) {
      if (seen.has(id)) continue;
      beads.delete(id);
      // Out of reach while it fades: not clickable, not in the tab order.
      rec.gone = true;
      rec.el.disabled = true;
      rec.el.setAttribute('tabindex', '-1');
      if (reduced) {
        rec.el.remove();
      } else {
        rec.el.classList.add('pre');
        later(() => rec.el.remove(), BEAD_FADE_MS);
      }
    }

    if (first) {
      if (reduced) line.classList.add('on');
      else later(() => line.classList.add('on'), LINE_DELAY_MS);
    }

    renderStages();
    renderList(false);
    countTo(progressPercent((items || []).filter(Boolean)));
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    beads.clear();
    rootEl.remove();
  }

  return { update, destroy };
}
