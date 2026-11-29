export const $ = id => document.getElementById(id);

export const canvas = $('drawing');
export const ctx = canvas.getContext('2d');
export const overlay = $('overlay');
export const octx = overlay.getContext('2d');
export const W = canvas.width;
export const H = canvas.height;
// Crisp ink on retina screens: bitmaps follow the screen's pixel density (up to 2x), while every
// coordinate stays in the 1000 x 650 artwork space that is saved and rendered by the server.
export const DENSITY = Math.min(2, Math.max(1, window.devicePixelRatio || 1));

export function hiRes(c) {
  c.width = Math.round(W * DENSITY);
  c.height = Math.round(H * DENSITY);
  const g = c.getContext('2d');
  g.setTransform(DENSITY, 0, 0, DENSITY, 0, 0);
  return g;
}

hiRes(canvas);
hiRes(overlay);

export const MAX_STROKES = 1000;
export const MAX_POINTS = 20000;
export const MAX_LAYERS = 12;
export const MAX_HISTORY = 100;
export const MAX_PENDING_SPARKS = 3;
// On-device storage (localStorage keys, IndexedDB name) predates the Underdraw rebrand. Renaming it would strand
// every artist's offline draft, clipboard, and welcome state, so the namespace stays as-is.
export const STORE = 'inkling';
export const TAG_PATTERN = /^[a-z0-9][a-z0-9 -]{0,29}$/;
export const TEXT_INPUTS = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number']);
export const SHAPES = new Set(['line', 'rect', 'ellipse']);
export const TOOL_KEYS = { b: 'pen', p: 'pen', g: 'fill', w: 'magic', e: 'eraser', l: 'line', u: 'rect', o: 'ellipse', v: 'move', k: 'stamp' };
// One key per AI tool, so asking never means leaving the page: I spark, H a hand (reference), M a moment, R refine.
export const AI_KEYS = { i: 'spark-now', h: 'reference-now', m: 'moment-now', r: 'refine-now' };
export const SWATCH_COLORS = ['#123b38', '#dc2626', '#f97316', '#eab308', '#16a34a', '#2563eb', '#ffffff'];
export const TYPE_LABELS = { character: 'Character', prop: 'Prop', environment: 'Backdrop', fx: 'Effect', other: 'Other' };
export const typeLabel = type => TYPE_LABELS[type] || type;

export const S = {
  layerSeq: 0,
  layers: [],
  activeId: 0,
  offline: !navigator.onLine,
  draftRevision: -1,
  draftChecked: false,
  peeking: false,
  moving: null,
  journal: [],
  handStrokes: 0,
  savedHistory: [],
  pendingOrigin: null,
  penSeen: false,
  strokeSeq: 0,
  activeStart: 0,
  undoStack: [],
  redoStack: [],
  redoBackup: [],
  layerCanvases: new Map(),
  sparks: [],
  keptSparks: [],
  tool: 'pen',
  drawTool: 'pen',
  active: null,
  activeStrokeLayer: null,
  shapeDraft: null,
  pointer: null,
  inkState: null,
  pointCount: 0,
  revision: 0,
  savedRevision: 0,
  galleryRequest: null,
  tags: [],
  currentQuery: '',
  trayTimer: null,
  animating: false,
  compositeQueued: false,
  opacityBefore: null,
  placing: null,
  placeDraft: null,
  stamp: null,
  stampHover: null,
  stamping: null,
  filling: null,
  chainColor: false,
  chainTail: null,
  chainPauseTimer: null,
  magicSel: null,
  magicBusy: false,
  editing: null,
  autoMeta: null,
  account: null,
  authConfig: null,
  startersDismissed: false,
  starterRevision: -1,
  skipDuplicateCheck: false,
  lastSearch: null,
  found: null,
  assetTypeFilter: '',
  handOnly: false,
  assetColor: '',
  librarySort: 'recent',
  selecting: false,
  selectedIds: new Set(),
  lastSelectedIndex: -1,
  visibleItems: [],
};

// Cross-module callback hooks registered on boot/module load to avoid circular imports.
export const fn = {};

export const newLayer = (name, props = {}) => ({
  id: ++S.layerSeq, name, visible: true, opacity: 1, strokes: [], asset: null, raster: null, ...props,
});
S.layers = [newLayer('Layer 1')];
S.activeId = S.layers[0].id;

export const nextSeq = () => ++S.strokeSeq;
export const resyncSeq = () => {
  S.strokeSeq = Math.max(0, ...S.layers.flatMap(layer => layer.strokes.map(stroke => stroke.seq || 0)));
};

export const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const r4 = v => Math.round(v * 1e4) / 1e4;
export const clampTo = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const titleCase = text => text.replace(/(^|\s)\S/g, c => c.toUpperCase());
export const esc = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
export const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
export const buzz = () => { try { navigator.vibrate?.(8); } catch { /* not every device can */ } };
export const reveal = (node, block = 'start') => node.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block });

export const message = (id, text, error = false, actions = []) => {
  $(id).textContent = text;
  $(id).classList.toggle('error', error);
  if (actions.length) {
    const row = document.createElement('span');
    row.className = 'next-actions';
    for (const { label, tip, run } of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'next-action';
      button.textContent = label;
      if (tip) button.dataset.tip = tip;
      button.addEventListener('click', run);
      row.append(button);
    }
    $(id).append(row);
  }
};

export const isTyping = target => target instanceof HTMLElement && (
  target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
  || (target.tagName === 'INPUT' && TEXT_INPUTS.has(target.type))
);

export const countPoints = list => list.reduce((total, stroke) => total + stroke.points.length, 0);
export const allStrokes = () => S.layers.flatMap(layer => layer.strokes);
export const activeLayer = () => S.layers.find(layer => layer.id === S.activeId) || S.layers[S.layers.length - 1];
export const recount = () => { S.pointCount = countPoints(allStrokes()); };

export function logEvent(by, action, detail = '') {
  S.journal.push({ at: new Date().toISOString(), by, action, detail: String(detail).slice(0, 240) });
  if (S.journal.length > 55) S.journal.splice(0, S.journal.length - 55);
}

export function pendingEvents() {
  return S.handStrokes ? [...S.journal, {
    at: new Date().toISOString(), by: 'artist', action: 'Drew',
    detail: `${S.handStrokes} stroke${S.handStrokes === 1 ? '' : 's'} and shapes by hand`,
  }] : S.journal.slice();
}

// True while a stroke, shape, or selection is in progress; self-heals if a pointerup was ever missed.
export function busy() {
  if (S.pointer !== null && !canvas.hasPointerCapture(S.pointer)) {
    S.pointer = null;
    S.active = null;
    S.activeStrokeLayer = null;
    S.shapeDraft = null;
    S.placeDraft = null;
    S.moving = null;
    S.stamping = null;
    S.filling = null;
    S.inkState = null;
  }
  return S.pointer !== null;
}

export function pulse(selector) {
  setTimeout(() => document.querySelectorAll(selector).forEach(node => {
    node.classList.remove('pulse');
    void node.offsetWidth;
    node.classList.add('pulse');
  }), 450);
}

// ---------------------------------------------------------------- Network & offline
export async function failed(response, path) {
  if (response.status === 401 && !path.startsWith('/api/session') && !path.startsWith('/api/auth/')) {
    fn.showGate?.('Your session ended. Sign in again to keep going; your drawing is still here.');
  }
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('application/json') ? await response.json() : null;
  const detail = typeof body?.detail === 'string' ? body.detail
    : Array.isArray(body?.detail) && body.detail[0]?.msg ? `${body.detail[0].msg.replace(/^Value error, /, '')}` : null;
  return new Error(detail || `Request failed (${response.status}). Check the API and try again.`);
}

const PROBES = new Set(['/api/ready', '/api/session', '/api/auth/config']);
const OFFLINE_NOTE = 'You\u2019re offline. This needs a connection; your pencil doesn\u2019t.';

export async function reach(path, options) {
  if (S.offline && !PROBES.has(path)) throw Object.assign(new Error(OFFLINE_NOTE), { network: true });
  try {
    return await fetch(path, options);
  } catch {
    throw Object.assign(new Error('Can\u2019t reach Underdraw right now. Your drawing is safe on this device.'), { network: true });
  }
}

export async function api(path, options = {}) {
  const response = await reach(path, options);
  if (!response.ok) throw await failed(response, path);
  return response.status === 204 ? null : response.json();
}

export const postJSON = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

export function setOffline(on, { quiet = false } = {}) {
  if (S.offline === on && !quiet) return;
  S.offline = on;
  document.body.classList.toggle('offline', on);
  $('connection').textContent = on ? '\u2708 Offline \u00b7 drawing only' : 'Library online';
  $('connection-dot').classList.toggle('online', !on);
  $('connection').closest('.connection').dataset.tip = on
    ? 'Offline|Your pencil works anywhere. AI, search, and your library come back with the connection. Your drawing is kept on this device.'
    : 'Your library|Saved in MongoDB Atlas. Searched by meaning with Voyage AI. AI drafts by Gemini.';
  for (const id of ['finder', 'welcome']) if ($(id)?.open) $(id).close();
  if (quiet) return;
  if (on) {
    message('drawing-status', '\u2708 Offline. Your pencil still works: draw, layer, stamp, and export a PNG. AI, search, and your library come back with the signal.');
  } else {
    const unsaved = S.revision !== S.savedRevision && fn.hasInk?.();
    message('drawing-status', `Back online. \u2726 AI, search, and your library are back.${unsaved ? ' Your drawing is still here.' : ''}`, false,
      unsaved ? [{ label: '\u2193 Save to your library', run: () => fn.saveShortcut?.() }] : []);
    if (S.account) fn.loadGallery?.(); else fn.boot?.();
  }
}

let warming = false;
export async function checkConnection() {
  if (!navigator.onLine) { setOffline(true); return; }
  try {
    await api('/api/ready');
    if (S.offline) setOffline(false);
    $('connection').textContent = 'Library online';
    $('connection').title = '';
    $('connection-dot').classList.add('online');
    if (warming) { warming = false; message('library-status', 'Search is ready.'); fn.loadGallery?.(); }
  } catch (error) {
    if (error.network) { setOffline(true); setTimeout(checkConnection, 20000); return; }
    const building = /index|minute|demo library/i.test(error.message);
    $('connection').textContent = building ? 'Warming up\u2026' : 'Offline';
    $('connection').title = error.message;
    $('connection-dot').classList.remove('online');
    message('library-status', building ? `${error.message} You can draw meanwhile.` : error.message, !building);
    warming = true;
    setTimeout(checkConnection, building ? 8000 : 20000);
  }
}
fn.checkConnection = checkConnection;

// ---------------------------------------------------------------- Voice dictation
export function initVoice() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let listening = null;
  if (!SpeechRecognition || !window.isSecureContext) return;
  document.querySelectorAll('[data-voice-for]').forEach(button => {
    const input = $(button.dataset.voiceFor);
    const form = input.closest('form');
    const status = document.createElement('p');
    status.className = 'voice-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.hidden = true;
    form.insertAdjacentElement('afterend', status);
    button.hidden = false;
    button.setAttribute('aria-pressed', 'false');
    button.title = 'Voice uses your browser\u2019s speech service; speech may be sent to its provider.';
    button.addEventListener('click', () => {
      if (listening?.button === button) { listening.recognition.stop(); return; }
      if (listening) return;
      const recognition = new SpeechRecognition();
      recognition.lang = document.documentElement.lang || navigator.language;
      recognition.continuous = false;
      recognition.interimResults = false;
      let err = false;
      let heard = false;
      listening = { recognition, button, input };
      document.querySelectorAll('[data-voice-for]').forEach(other => { if (other !== button) other.disabled = true; });
      button.setAttribute('aria-pressed', 'true');
      button.setAttribute('aria-label', 'Stop listening');
      status.hidden = false;
      status.classList.remove('error');
      status.textContent = 'Listening\u2026 Your browser may send audio to its speech service. Tap again to stop.';
      recognition.onresult = event => {
        for (let i = event.resultIndex; i < event.results.length; i++) {
          if (!event.results[i].isFinal || !input.getClientRects().length) continue;
          const text = event.results[i][0].transcript.trim();
          if (!text) continue;
          const separator = input.value && !/\s$/.test(input.value) ? ' ' : '';
          const next = `${input.value}${separator}${text}`;
          input.value = next.slice(0, input.maxLength > 0 ? input.maxLength : undefined);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          heard = true;
          status.textContent = next.length > input.value.length ? 'Text reached the field limit. Review it before submitting.' : 'Added your words. Review them before submitting.';
        }
      };
      recognition.onerror = event => {
        err = true;
        status.classList.add('error');
        status.textContent = ({
          'not-allowed': 'Microphone permission was denied. Allow it in your browser or type instead.',
          'service-not-allowed': 'Voice input is blocked by your browser. Type instead.',
          'audio-capture': 'No microphone found. Check your device or type instead.',
          'no-speech': 'No speech heard. Try again or type instead.',
          network: 'The browser speech service is unavailable. Try again or type instead.',
          aborted: 'Voice input stopped.',
        })[event.error] || `Voice input failed (${event.error}). Try again or type instead.`;
      };
      recognition.onend = () => {
        listening = null;
        button.setAttribute('aria-pressed', 'false');
        button.setAttribute('aria-label', button.dataset.voiceLabel);
        document.querySelectorAll('[data-voice-for]').forEach(other => { other.disabled = false; });
        if (!err && !heard) status.textContent = 'No words added. Try again or type instead.';
      };
      try { recognition.start(); } catch (error) {
        err = true;
        status.classList.add('error');
        status.textContent = `Could not start voice input: ${error.message}`;
        recognition.onend();
      }
    });
    button.dataset.voiceLabel = button.getAttribute('aria-label');
    form.closest('dialog')?.addEventListener('close', () => { if (listening?.input === input) listening.recognition.abort(); });
  });
}

// ---------------------------------------------------------------- Shared confirmation modal
let confirmResolver = null;
export function confirmAction({ title, body, okLabel = 'Delete', danger = true }) {
  $('cf-title').textContent = title;
  $('cf-body').textContent = body;
  $('cf-ok').textContent = okLabel;
  $('cf-ok').classList.toggle('danger', danger);
  $('cf-ok').classList.toggle('primary', !danger);
  $('confirm-sheet').showModal();
  return new Promise(resolve => { confirmResolver = resolve; });
}
const finishConfirm = ok => {
  if ($('confirm-sheet').open) $('confirm-sheet').close();
  const resolve = confirmResolver;
  confirmResolver = null;
  resolve?.(ok);
};
$('cf-cancel').addEventListener('click', () => finishConfirm(false));
$('cf-ok').addEventListener('click', () => finishConfirm(true));
$('confirm-sheet').addEventListener('cancel', () => finishConfirm(false));
$('confirm-sheet').addEventListener('click', event => { if (event.target === $('confirm-sheet')) finishConfirm(false); });
