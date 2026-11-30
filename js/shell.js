import {
  $, S, TOOL_KEYS, AI_KEYS, el, plural, esc, reduceMotion, buzz, reveal,
  message, isTyping, allStrokes, recount, busy, newLayer, api,
  setOffline, fn, STORE,
} from './core.js';
import {
  hasInk, canvasIsBlank, rebuildAll, madeBy,
} from './render.js';
import {
  undo, redo, pushUndo, copyLayer, pasteClipboard, duplicateLayer,
  setTool, setWidth, setFocus, setLayersOpen,
  renderStarters, draftStore, DRAFT_KEY, restoreDraft,
} from './canvas.js';
import {
  closeRefinePick, activeSpark, acceptSpark, dismissSpark,
  renderOverlay, renderTray, flashTray,
} from './ai-flows.js';
import {
  loadGallery, openCatalog, openFinder, addStarterPack,
} from './library.js';
import {
  renderTagChips, renderSaveKind, openExport, openAssetPage,
} from './asset.js';

// ---------------------------------------------------------------- View routing, crumbs, steps & new canvas
let stepsKey = '';

export function setView(next) {
  const was = document.body.classList.contains('view-studio') ? 'studio' : 'home';
  document.body.classList.toggle('view-home', next === 'home');
  document.body.classList.toggle('view-studio', next === 'studio');
  window.scrollTo({ top: 0, behavior: 'auto' });
  closeRefinePick();
  stepsKey = '';
  renderSteps();
  if (next === was) return;
  if (next === 'home') {
    setFocus(false);
    if (!S.currentQuery && S.account) loadGallery();
  }
  renderCrumbs();
}
fn.setView = setView;

export function freshCanvas(stack) {
  pushUndo();
  S.layers = stack;
  S.activeId = S.layers[S.layers.length - 1].id;
  S.pendingOrigin = null;
  S.editing = null;
  S.autoMeta = null;
  S.sparks.length = 0;
  S.keptSparks = [];
  $('flow-banner').hidden = true;
  S.journal = [];
  S.handStrokes = 0;
  S.savedHistory = [];
  S.tags = [];
  renderTagChips();
  $('title').value = '';
  $('description').value = '';
  recount();
  rebuildAll();
  renderOverlay();
  renderTray();
}

export function newCanvas(kind) {
  if (S.revision !== S.savedRevision && hasInk() && !confirm('Start something new? This canvas isn\u2019t saved (Undo brings it back).')) return;
  freshCanvas([newLayer(kind === 'backdrop' ? 'Backdrop' : 'Layer 1')]);
  $('asset-type').value = kind === 'backdrop' ? 'environment' : 'prop';
  S.startersDismissed = false;
  S.savedRevision = S.revision;
  setTool('pen');
  setView('studio');
  renderSaveKind();
  renderStarters();
  message('drawing-status', '');
}
fn.newCanvas = newCanvas;

export function renderCrumbs() {
  const backdrop = $('asset-type').value === 'environment';
  document.body.classList.toggle('making-backdrop', backdrop);
  const named = $('title').value.trim();
  const here = S.editing?.kind === 'asset'
    ? `${backdrop ? '\u25a3' : '\u25c6'} ${named || 'Untitled'} \u00b7 v${S.editing.version}`
    : backdrop ? '\u25a3 New backdrop' : '\u25c6 New asset';
  $('crumb-trail').replaceChildren(el('b', 'crumb-here', here));
  renderSteps();
}
fn.renderCrumbs = renderCrumbs;

export function renderSteps() {
  if (!document.body.classList.contains('view-studio')) return;
  const backdrop = $('asset-type').value === 'environment';
  const savedAsset = S.editing?.kind === 'asset' && S.revision === S.savedRevision;
  const name = $('title').value.trim() || (backdrop ? 'your backdrop' : 'your asset');
  const blank = canvasIsBlank();
  const hint = blank
    ? `Draw ${backdrop ? 'a place' : 'a character or prop'}, rough is fine. Stuck? <b>Spark</b> an idea or pin a side-by-side <b>Reference</b>. Painted elsewhere? <b>Bring in</b> a PSD.`
    : savedAsset
      ? `<b>${esc(name)}</b> is saved and searchable four ways. <b>Export</b> it to your animation software, or <b>Find similar</b>.`
      : `Need a pose or detail to look at? Side-by-side <b>Reference</b>. Rough lines? <b>Refine</b>. Happy? <b>Save</b> so Voyage embeds it four ways.`;
  const steps = [
    { label: 'Draw', state: savedAsset ? 'done' : 'now' },
    {
      label: 'Save', state: savedAsset ? 'done' : blank ? '' : 'next-up',
      run: !savedAsset && !blank ? () => $('save-form').requestSubmit() : null,
      tip: 'Save|AI names, describes, and tags it; Voyage embeds its picture and its words; MongoDB Atlas keeps every version.',
    },
    {
      label: 'Export', state: savedAsset ? 'next-up' : '',
      run: blank ? null : () => openExport(),
      tip: 'Export|SVG, PSD, OpenRaster, PNG, or a ZIP of all of them: named layers for Animate, Harmony, OpenToonz, Krita, Photoshop.',
    },
  ];
  const key = JSON.stringify([hint, steps.map(step => [step.label, step.state, !!step.run])]);
  if (key === stepsKey) return;
  stepsKey = key;
  $('step-hint').innerHTML = hint;
  $('steps').replaceChildren(...steps.map(step => {
    const li = document.createElement('li');
    const part = document.createElement(step.run ? 'button' : 'span');
    part.className = step.state;
    part.textContent = step.label;
    if (step.run) { part.type = 'button'; part.addEventListener('click', step.run); }
    if (step.tip) part.dataset.tip = step.tip;
    if (step.state === 'now') part.setAttribute('aria-current', 'step');
    li.append(part);
    return li;
  }));
}

// ---------------------------------------------------------------- Under the hood & Menu drawer
export function openHood() {
  const strokes = allStrokes().filter(stroke => !stroke.erase);
  const counts = madeBy(S.layers);
  const total = counts.hand + counts.placed + counts.ai + counts.kit;
  const yours = total ? Math.round((counts.hand + counts.placed - counts.placedAi) / total * 100) : 100;
  const stats = [['Strokes', strokes.length], ['Points', S.pointCount.toLocaleString()], ['Layers', S.layers.length], ['Your hand', `${yours}%`]];
  $('hood-stats').replaceChildren(...stats.map(([label, value]) => {
    const row = el('div');
    row.append(el('dt', '', label), el('dd', '', String(value)));
    return row;
  }));
  const last = strokes[strokes.length - 1];
  const r = v => Math.round(v * 1000) / 1000;
  $('hood-json').textContent = last
    ? JSON.stringify({
      color: last.color, width: last.width, ...(last.ai ? { ai: true } : {}),
      points: [...last.points.slice(0, 3).map(p => ({ x: r(p.x), y: r(p.y), pressure: r(p.pressure ?? 0.5) })), `\u2026 ${Math.max(0, last.points.length - 3)} more`],
    }, null, 1).replace(/\n\s*/g, ' ')
    : 'Draw a line, then open this again: your stroke shows up here as data.';
  $('hood').showModal();
}

const MENU_ACTIONS = {
  home: () => setView('home'),
  export: () => openExport(),
  draw: () => { if (canvasIsBlank() && !S.editing) newCanvas('asset'); else setView('studio'); },
  starters: () => $('starters-sheet').showModal(),
  catalog: () => openCatalog(),
  save: () => { setView('studio'); $('save-card').open = true; reveal($('save-card'), 'center'); },
  find: () => openFinder(),
  help: () => $('help').showModal(),
  hood: () => openHood(),
};
fn.saveShortcut = MENU_ACTIONS.save;

function openMenu() {
  $('menu-account').textContent = S.account ? (S.account.user.email || 'Local studio') : '';
  $('menu-account').hidden = !S.account;
  $('menu-status').textContent = [$('connection').textContent,
    S.account ? $('account-counts').textContent : ''].filter(Boolean).join(' \u00b7 ');
  $('menu-sign-out').hidden = !S.account || S.authConfig?.mode === 'off';
  $('menu').classList.remove('closing');
  $('menu').style.transform = '';
  $('menu').showModal();
  $('menu-open').setAttribute('aria-expanded', 'true');
  buzz();
}

function closeMenu(then) {
  const menu = $('menu');
  if (!menu.open) { then?.(); return; }
  if (menu.classList.contains('closing')) return;
  const done = () => {
    menu.classList.remove('closing');
    menu.style.transform = '';
    menu.close();
    then?.();
  };
  if (reduceMotion()) { done(); return; }
  menu.classList.add('closing');
  menu.addEventListener('animationend', done, { once: true });
}

// ---------------------------------------------------------------- Accounts (m-stash)
let gateMode = 'signup';

function setGateMode(mode) {
  gateMode = mode;
  document.querySelectorAll('[data-gate]').forEach(tab => tab.setAttribute('aria-selected', String(tab.dataset.gate === mode)));
  $('gate-submit').textContent = mode === 'signup' ? 'Create my studio' : 'Sign in';
  $('gate-password').autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
  $('gate-pw-hint').textContent = mode === 'signup' ? '12+ characters' : '';
  gateStatus('');
}

function gateStatus(text, error = false) {
  $('gate-status').textContent = text;
  $('gate-status').classList.toggle('error', error);
  if (error) {
    $('gate-form').classList.remove('shake');
    void $('gate-form').offsetWidth;
    $('gate-form').classList.add('shake');
  }
}

// m-stash wants a username; artists shouldn't have to invent one (mirrors backend/auth.py username_for).
function usernameFor(email) {
  const base = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20).replace(/^-+|-+$/g, '') || 'artist';
  const suffix = [...crypto.getRandomValues(new Uint8Array(2))].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${base}-${suffix}`;
}

function mstashMessage(error) {
  if (error.status === 401) return 'That email and password don\u2019t match. Try again, or create an account.';
  const text = String(error.body?.error || '').trim();
  if ([400, 413, 422, 429].includes(error.status) && text) return `${text.charAt(0).toUpperCase()}${text.slice(1).replace(/\.$/, '')}.`;
  return 'The account service had a problem. Try again in a moment.';
}

async function mstashAccount(client, mode, email, password) {
  if (mode === 'login') return { token: (await client.login({ email, password })).token, created: false };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return { token: (await client.signup({ email, password, username: usernameFor(email) })).token, created: true };
    } catch (error) {
      if (error.status !== 409) throw error;
      if (error.body?.code !== 'username_taken') break;
    }
  }
  // Already a member: a matching password just signs them in, so nobody gets stuck on the wrong tab.
  try {
    return { token: (await client.login({ email, password })).token, created: false };
  } catch (error) {
    if (error.status === 401) throw new Error('That email already has an Underdraw studio. Switch to Sign in.');
    throw error;
  }
}

// Sign in from the browser through the m-stash embed (window.mStash), so m-stash limits each artist's own
// address, then trade the token for Underdraw's HttpOnly session cookie and drop it from page memory.
// Resolves null when the embed can't be used here (not loaded, or this origin isn't allowed by the app),
// so the caller falls back to the server-to-server route.
async function mstashSignIn(mode, email, password) {
  const client = window.mStash;
  if (S.authConfig?.mode !== 'mstash' || !client) return null;
  try {
    const { token, created } = await mstashAccount(client, mode, email, password);
    const me = await api('/api/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    });
    return { ...me, created };
  } catch (error) {
    if (!(window.MStashError && error instanceof window.MStashError)) throw error;
    if (error.status === 0 || (error.status === 403 && /origin/i.test(error.message))) return null;
    throw new Error(mstashMessage(error));
  } finally {
    client.logout();
  }
}

export function showGate(reason = '') {
  S.account = null;
  $('account-button').hidden = true;
  $('account-menu').hidden = true;
  const gate = $('gate');
  if (!gate.open) gate.showModal();
  if (reason) { setGateMode('login'); gateStatus(reason, true); }
  setTimeout(() => $('gate-email').focus(), 60);
}
fn.showGate = showGate;

export function renderAccount() {
  if (!S.account) return;
  const email = S.account.user.email;
  $('account-button').hidden = S.authConfig?.mode === 'off';
  $('account-initial').textContent = (email || '?').charAt(0);
  $('account-email').textContent = email || 'Local studio';
  const lib = S.account.library || {};
  $('account-counts').textContent = plural(lib.assets || 0, 'asset');
  const ai = S.account.budget?.ai;
  const embeds = S.account.budget?.embeds;
  const lines = [];
  if (ai?.limit) lines.push(`\u2726 ${ai.left} of ${ai.limit} AI drafts left this hour`);
  if (embeds?.limit && embeds.left < embeds.limit * 0.2) lines.push(`${embeds.left} saves & searches left this hour`);
  $('account-budget').textContent = lines.join(' \u00b7 ');
  $('account-budget').hidden = !lines.length;
}
fn.renderAccount = renderAccount;

async function starterPackOnce() {
  const key = `${STORE}.starter.${S.account?.user.id}`;
  try { if (localStorage.getItem(key)) return; localStorage.setItem(key, '1'); } catch { /* fine */ }
  const added = await addStarterPack();
  if (added) message('library-status', `\ud83c\udf81 Your starter pack is in: ${plural(added, 'ready-made asset')}. Search them anytime (\u2318K).`);
}

async function signedIn(me, fresh = false) {
  S.account = me;
  try { localStorage.setItem(`${STORE}.lastUser`, me.user.id); } catch { /* fine */ }
  restoreDraft();
  if ($('gate').open) $('gate').close();
  renderAccount();
  loadGallery();
  const empty = !me.library?.assets;
  if (empty && me.demo && (fresh || !localStorage.getItem(`${STORE}.welcomed.${me.user.id}`))) $('welcome').showModal();
  else if (empty && me.demo) starterPackOnce();
}

function welcomed() {
  try { localStorage.setItem(`${STORE}.welcomed.${S.account?.user.id}`, '1'); } catch { /* fine */ }
  $('welcome').close();
}

export async function boot() {
  if (S.offline) {
    setOffline(true, { quiet: true });
    await restoreDraft();
    launchShortcut();
    return;
  }
  try {
    S.authConfig = await api('/api/auth/config');
  } catch {
    S.authConfig = { mode: 'off' };
  }
  try {
    await signedIn(await api('/api/session'));
  } catch (error) {
    if (error.network) { setOffline(true, { quiet: true }); await restoreDraft(); return; }
    showGate();
  }
  launchShortcut();
}
fn.boot = boot;

// ---------------------------------------------------------------- PWA install & shortcuts
let installPrompt = null;
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const appleMobile = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function renderInstall() { $('menu-install').hidden = standalone() || !(installPrompt || appleMobile); }

function launchShortcut() {
  const params = new URLSearchParams(location.search);
  if (![...params.keys()].length) return;
  history.replaceState(null, '', location.pathname);
  if (params.get('focus')) setFocus(true);
  else if (params.get('find') && !S.offline) openFinder();
}

// ---------------------------------------------------------------- bind Shell, Menu, Tooltips, Auth & PWA events
export function initShell() {
  $('new-asset').addEventListener('click', () => newCanvas('asset'));
  $('new-backdrop').addEventListener('click', () => newCanvas('backdrop'));
  $('go-home').addEventListener('click', () => setView('home'));
  document.querySelector('.topbar .brand').addEventListener('click', event => { event.preventDefault(); setView('home'); });

  document.addEventListener('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's' || event.shiftKey) return;
    if (!document.body.classList.contains('view-studio') || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    if (S.offline || !hasInk()) {
      flashTray(S.offline ? 'Kept on this device. It saves to your library when you\u2019re back online.' : 'Draw something first, then \u2318S saves it.', !S.offline);
      return;
    }
    flashTray('Saving\u2026 keep drawing.');
    $('save-form').requestSubmit();
  });

  document.addEventListener('keydown', event => {
    if (isTyping(event.target) || document.querySelector('dialog[open]')) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (mod && key === 'z') {
      event.preventDefault();
      event.shiftKey ? redo() : undo();
    } else if (mod && !event.shiftKey && key === 'c' && !getSelection()?.toString()) {
      event.preventDefault();
      copyLayer();
    } else if (mod && key === 'v' && !busy()) {
      event.preventDefault();
      pasteClipboard();
    } else if (mod && key === 'd' && !busy()) {
      event.preventDefault();
      duplicateLayer();
    } else if (!mod && !event.altKey && /^[1-7]$/.test(event.key)) {
      event.preventDefault();
      const dot = document.querySelectorAll('.ink-dot')[Number(event.key) - 1];
      if (dot && S.active && S.tool === 'pen') fn.splitActiveStroke?.(dot.dataset.color);
      else dot?.click();
    } else if (!mod && !event.altKey && key === 'c') {
      event.preventDefault();
      if (S.active && S.tool === 'pen') {
        const dots = [...document.querySelectorAll('.ink-dot')];
        const idx = dots.findIndex(d => d.dataset.color.toLowerCase() === $('ink').value.toLowerCase());
        const next = dots[(idx + 1) % Math.max(1, dots.length - 1)]?.dataset.color || '#dc2626';
        fn.splitActiveStroke?.(next);
      } else {
        fn.setChainColor?.(!S.chainColor);
      }
    } else if (event.key === '?') {
      event.preventDefault();
      $('help').showModal();
    } else if (!mod && !event.altKey && TOOL_KEYS[key] && !busy()) {
      event.preventDefault();
      setTool(TOOL_KEYS[key]);
    } else if (!mod && !event.altKey && !event.shiftKey && AI_KEYS[key] && !busy()) {
      event.preventDefault();
      $(AI_KEYS[key]).click();
    } else if (mod && key === 'e') {
      event.preventDefault();
      openExport();
    } else if (!mod && key === 'f' && !busy()) {
      event.preventDefault();
      setFocus(!document.body.classList.contains('focus-mode'));
    } else if (!mod && (event.key === '[' || event.key === ']')) {
      event.preventDefault();
      setWidth(Number($('width').value) + (event.key === ']' ? 2 : -2));
    } else if (event.key === 'Enter' && S.magicSel && !event.target.closest?.('button, a, [role="button"]')) {
      event.preventDefault();
      fn.liftMagicToLayer?.({ cutOriginal: false });
    } else if (event.key === 'Enter' && activeSpark() && !event.target.closest?.('button, a, [role="button"]')) {
      event.preventDefault();
      acceptSpark();
    } else if (event.key === 'Escape') {
      if (S.magicSel || S.magicBusy) fn.clearMagicSel?.();
      else if (document.body.classList.contains('focus-mode') && !activeSpark() && S.tool !== 'place') setFocus(false);
      else if ($('layers-panel').classList.contains('open')) setLayersOpen(false);
      else if (!$('kit').hidden) fn.closeKit?.();
      else if (!$('refine-pick').hidden) closeRefinePick();
      else if (!$('moment-pick').hidden) fn.closeMoment?.();
      else if (!$('ref-card').hidden) fn.closeRefCard?.();
      else if (!$('spark-card').hidden) fn.closeSpark?.();
      else if (S.tool === 'place') { setTool(S.drawTool); flashTray('Placement cancelled.'); }
      else if (activeSpark()) dismissSpark();
    }
  });

  $('help-open').addEventListener('click', () => $('help').showModal());
  $('help-close').addEventListener('click', () => $('help').close());
  $('help-demo').addEventListener('click', async () => {
    try {
      const data = await api('/api/assets?q=Red%20Rocket');
      const rocket = data.items.find(item => item.name === 'Red Rocket') || data.items[0];
      if (!rocket) throw new Error('No assets yet. Seed the demo (see README) or save your first asset.');
      $('help').close();
      openAssetPage(rocket);
    } catch (error) {
      $('help-demo').dataset.tip = `Not available|${error.message}`;
      $('help-demo').textContent = 'No example yet';
    }
  });

  $('hood-close').addEventListener('click', () => $('hood').close());
  $('hood').addEventListener('click', event => { if (event.target === $('hood')) $('hood').close(); });
  $('help-hood').addEventListener('click', () => { $('help').close(); openHood(); });
  document.querySelector('.connection').addEventListener('click', openHood);
  document.querySelector('.fine-print').addEventListener('click', openHood);

  $('menu-open').addEventListener('click', openMenu);
  $('menu-close').addEventListener('click', () => closeMenu());
  $('menu').addEventListener('cancel', event => { event.preventDefault(); closeMenu(); });
  $('menu').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeMenu(); } });
  $('menu').addEventListener('close', () => { $('menu-open').setAttribute('aria-expanded', 'false'); $('menu-open').focus({ preventScroll: true }); });
  $('menu').addEventListener('click', event => {
    if (event.target === $('menu')) {
      const r = $('menu').getBoundingClientRect();
      if (event.clientX < r.left) closeMenu();
      return;
    }
    const go = event.target.closest('[data-go]');
    if (go) closeMenu(MENU_ACTIONS[go.dataset.go]);
  });
  $('menu-sign-out').addEventListener('click', () => closeMenu(() => $('sign-out').click()));

  let swipe = null;
  $('menu').addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse') return;
    swipe = { x: event.clientX, y: event.clientY, dx: 0, locked: false };
  });
  $('menu').addEventListener('pointermove', event => {
    if (!swipe) return;
    const dx = event.clientX - swipe.x, dy = event.clientY - swipe.y;
    if (!swipe.locked && Math.abs(dy) > Math.abs(dx)) { swipe = null; return; }
    if (Math.abs(dx) > 6) swipe.locked = true;
    swipe.dx = Math.max(0, dx);
    if (swipe.locked) $('menu').style.transform = `translateX(${swipe.dx}px)`;
  });
  const endSwipe = () => {
    if (!swipe) return;
    const far = swipe.dx > Math.min(110, $('menu').offsetWidth * 0.3);
    $('menu').style.transition = 'transform .3s cubic-bezier(.2, .8, .2, 1)';
    $('menu').style.transform = far ? 'translateX(105%)' : '';
    setTimeout(() => {
      $('menu').style.transition = '';
      if (far) { $('menu').style.transform = ''; $('menu').close(); }
    }, far ? 280 : 300);
    swipe = null;
  };
  $('menu').addEventListener('pointerup', endSwipe);
  $('menu').addEventListener('pointercancel', endSwipe);

  const RIPPLES = '.scene-go, .tool, .starter, .primary-mini, .save-button, .next-action, .menu-list button';
  document.addEventListener('pointerdown', event => {
    const target = event.target.closest?.(RIPPLES);
    if (!target || target.disabled || reduceMotion()) return;
    const r = target.getBoundingClientRect();
    const size = Math.max(r.width, r.height) * 2.2;
    const ink = document.createElement('span');
    ink.className = 'ripple';
    ink.setAttribute('aria-hidden', 'true');
    ink.style.cssText = `width:${size}px;height:${size}px;left:${event.clientX - r.left - size / 2}px;top:${event.clientY - r.top - size / 2}px`;
    target.append(ink);
    ink.addEventListener('animationend', () => ink.remove());
  }, { passive: true });
  document.querySelectorAll('.scene-go').forEach(button => button.addEventListener('click', buzz));

  const topbar = document.querySelector('.topbar');
  addEventListener('scroll', () => topbar.classList.toggle('scrolled', scrollY > 4), { passive: true });

  const tooltip = $('tooltip');
  let tipTarget = null;
  let tipTimer = null;
  function showTip(target) {
    const [title, body] = target.dataset.tip.split('|');
    tooltip.querySelector('strong').textContent = title;
    tooltip.querySelector('span').textContent = body || '';
    tooltip.classList.toggle('single', !body);
    const host = target.closest('dialog[open]') || document.body;
    if (tooltip.parentElement !== host) host.append(tooltip);
    tooltip.hidden = false;
    const r = target.getBoundingClientRect();
    const t = tooltip.getBoundingClientRect();
    let top = r.top - t.height - 10;
    if (top < 8) top = r.bottom + 10;
    const left = Math.max(8, Math.min(innerWidth - t.width - 8, r.left + r.width / 2 - t.width / 2));
    tooltip.style.top = `${top}px`;
    tooltip.style.left = `${left}px`;
    target.setAttribute('aria-describedby', 'tooltip');
    tipTarget = target;
  }
  function hideTip() {
    clearTimeout(tipTimer);
    tooltip.hidden = true;
    tipTarget?.removeAttribute('aria-describedby');
    tipTarget = null;
  }
  document.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    const target = event.target.closest?.('[data-tip]');
    if (target === tipTarget) return;
    hideTip();
    if (target) tipTimer = setTimeout(() => showTip(target), 380);
  });
  document.addEventListener('focusin', event => {
    const target = event.target.closest?.('[data-tip]');
    hideTip();
    if (target && target.matches(':focus-visible')) showTip(target);
  });
  document.addEventListener('focusout', hideTip);
  document.addEventListener('pointerdown', hideTip, true);
  document.addEventListener('scroll', hideTip, true);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') hideTip(); }, true);

  $('gate').addEventListener('cancel', event => event.preventDefault());
  document.querySelectorAll('[data-gate]').forEach(tab => tab.addEventListener('click', () => setGateMode(tab.dataset.gate)));
  $('gate-reveal').addEventListener('click', () => {
    const show = $('gate-password').type === 'password';
    $('gate-password').type = show ? 'text' : 'password';
    $('gate-reveal').textContent = show ? 'Hide' : 'Show';
    $('gate-reveal').setAttribute('aria-pressed', String(show));
  });
  $('gate-form').addEventListener('submit', async event => {
    event.preventDefault();
    const email = $('gate-email').value.trim();
    const password = $('gate-password').value;
    if (!/^\S+@\S+\.\S+$/.test(email)) { gateStatus('Enter your email, like ada@studio.com.', true); $('gate-email').focus(); return; }
    if (gateMode === 'signup' && (password.length < 12 || password.length > 72)) { gateStatus('Use a password of 12 to 72 characters. A short phrase works well.', true); $('gate-password').focus(); return; }
    if (!password) { gateStatus('Enter your password.', true); $('gate-password').focus(); return; }
    const submit = $('gate-submit');
    submit.disabled = true;
    submit.setAttribute('aria-busy', 'true');
    gateStatus(gateMode === 'signup' ? 'Setting up your studio\u2026' : 'Signing you in\u2026');
    const slow = setTimeout(() => gateStatus('Waking the account service (the first sign-in of the day can take ~30 s)\u2026'), 4000);
    try {
      const me = await mstashSignIn(gateMode, email, password) ?? await api(`/api/auth/${gateMode}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      $('gate-password').value = '';
      await signedIn(me, me.created);
    } catch (error) {
      gateStatus(error.message === 'Failed to fetch' ? 'Can\u2019t reach Underdraw. Check your connection and try again.' : error.message, true);
    } finally {
      clearTimeout(slow);
      submit.disabled = false;
      submit.removeAttribute('aria-busy');
    }
  });

  $('account-button').addEventListener('click', event => {
    event.stopPropagation();
    const open = $('account-menu').hidden;
    $('account-menu').hidden = !open;
    $('account-button').setAttribute('aria-expanded', String(open));
    if (open) api('/api/session').then(me => { S.account = me; renderAccount(); }).catch(() => {});
  });
  document.addEventListener('click', event => {
    if (!$('account-menu').hidden && !event.target.closest('#account-menu')) {
      $('account-menu').hidden = true;
      $('account-button').setAttribute('aria-expanded', 'false');
    }
  });
  $('sign-out').addEventListener('click', async () => {
    if (S.revision !== S.savedRevision && !confirm('You have unsaved changes on the canvas. Sign out anyway?')) return;
    await fetch('/api/session', { method: 'DELETE' }).catch(() => {});
    await draftStore('readwrite', store => store.delete(DRAFT_KEY)).catch(() => {});
    try { localStorage.removeItem(`${STORE}.lastUser`); } catch { /* fine */ }
    S.savedRevision = S.revision;
    location.reload();
  });

  $('welcome-close').addEventListener('click', welcomed);
  $('welcome-fresh').addEventListener('click', () => { welcomed(); starterPackOnce(); setView('home'); });
  $('welcome-demo').addEventListener('click', async () => {
    const button = $('welcome-demo');
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    $('welcome-status').textContent = 'Copying the demo into your library\u2026';
    try {
      const result = await api('/api/library/demo', { method: 'POST' });
      S.account.library = result.library;
      renderAccount();
      welcomed();
      await loadGallery();
      message('library-status', `Added ${plural(result.copied.assets || 0, 'asset')} to your library. Search them by words or a doodle, or open Little Fox to see it four ways.`);
      setView('home');
    } catch (error) {
      $('welcome-status').textContent = error.message;
    } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  });

  window.addEventListener('offline', () => setOffline(true));
  window.addEventListener('online', () => fn.checkConnection?.());

  window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); installPrompt = event; renderInstall(); });
  window.addEventListener('appinstalled', () => { installPrompt = null; renderInstall(); message('drawing-status', '\ud83d\udcf2 Underdraw is on your home screen. It opens even in airplane mode.'); });
  MENU_ACTIONS.install = async () => {
    if (installPrompt) {
      installPrompt.prompt();
      await installPrompt.userChoice.catch(() => null);
      installPrompt = null;
      renderInstall();
    } else {
      message('drawing-status', '\ud83d\udcf2 In Safari, tap Share, then \u201cAdd to Home Screen\u201d. Underdraw then opens like an app, even offline.');
    }
  };
  renderInstall();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }
}
