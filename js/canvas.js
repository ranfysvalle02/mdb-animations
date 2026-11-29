import {
  $, S, W, H, MAX_STROKES, MAX_POINTS, MAX_LAYERS, MAX_HISTORY, SHAPES, SWATCH_COLORS, STORE,
  canvas, el, plural, clampTo, message, buzz, countPoints, allStrokes, activeLayer, recount,
  logEvent, busy, newLayer, nextSeq, resyncSeq, api, postJSON, fn,
} from './core.js';
import {
  inked, hasInk, pointBounds, copyStack, layerCanvas, paintPoint, withMode,
  drawStroke, renderLayer, frameImage, paintArtwork, composite, scheduleComposite,
  canvasIsBlank, rebuildAll, updateControls, madeBy,
} from './render.js';
import {
  segmentAtPoint, buildMaskHighlight, extractCutoutCanvas, selectStrokesInMask,
} from './magic.js';

// ---------------------------------------------------------------- history
export const snapshot = () => ({ active: S.activeId, layers: copyStack(S.layers) });

export function pushUndo(state = snapshot()) {
  S.undoStack.push(state);
  if (S.undoStack.length > MAX_HISTORY) S.undoStack.shift();
  S.redoBackup = S.redoStack.slice();
  S.redoStack.length = 0;
  S.revision++;
  updateControls();
}

export function restore(state) {
  S.layers = copyStack(state.layers);
  S.activeId = S.layers.some(layer => layer.id === state.active) ? state.active : S.layers[S.layers.length - 1].id;
  recount();
  rebuildAll();
}

export function undo() {
  endOpacityEdit();
  if (busy() || !S.undoStack.length) return;
  S.redoStack.push(snapshot());
  restore(S.undoStack.pop());
  S.revision++;
}
fn.undo = undo;

export function redo() {
  endOpacityEdit();
  if (busy() || !S.redoStack.length) return;
  S.undoStack.push(snapshot());
  restore(S.redoStack.pop());
  S.revision++;
}

// ---------------------------------------------------------------- layers panel
export function renderLayersPanel() {
  const list = $('layer-list');
  list.replaceChildren(...[...S.layers].reverse().map(layer => {
    const item = document.createElement('li');
    item.className = `layer${layer.id === S.activeId ? ' active' : ''}${layer.visible ? '' : ' hidden-layer'}`;
    item.setAttribute('aria-current', String(layer.id === S.activeId));
    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'layer-eye';
    eye.setAttribute('aria-pressed', String(layer.visible));
    eye.setAttribute('aria-label', `${layer.visible ? 'Hide' : 'Show'} ${layer.name}`);
    eye.dataset.tip = layer.visible ? 'Hide layer|Hidden layers are kept but not shown, exported, or searched.' : 'Show layer';
    eye.innerHTML = layer.visible
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><path d="M4 4l16 16"/></svg>';
    eye.addEventListener('click', () => {
      pushUndo();
      layer.visible = !layer.visible;
      composite();
      renderLayersPanel();
    });
    const thumb = document.createElement('canvas');
    thumb.className = 'layer-thumb';
    thumb.width = 60;
    thumb.height = 39;
    const t = thumb.getContext('2d');
    t.fillStyle = '#ffffff';
    t.fillRect(0, 0, 60, 39);
    t.globalAlpha = layer.opacity;
    t.drawImage(layerCanvas(layer.id), 0, 0, 60, 39);
    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'layer-name';
    name.textContent = layer.name;
    name.dataset.tip = `${layer.name}|Click to draw on this layer. Double-click to rename it.`;
    name.addEventListener('click', () => { S.activeId = layer.id; renderLayersPanel(); });
    name.addEventListener('dblclick', () => renameLayer(layer, item, name));
    if (layer.asset) {
      const badge = document.createElement('span');
      badge.className = 'asset-badge';
      badge.textContent = `\u25c6 v${layer.asset.version}`;
      badge.dataset.tip = `Placed from an asset (v${layer.asset.version})|Save this as an asset to flatten it into your own strokes.`;
      name.prepend(badge);
      item.classList.add('linked');
    }
    item.append(eye, thumb, name);
    return item;
  }));
  const current = activeLayer();
  const index = S.layers.indexOf(current);
  $('layer-opacity').value = String(Math.round(current.opacity * 100));
  $('layer-opacity-value').value = `${Math.round(current.opacity * 100)}%`;
  $('layer-up').disabled = index === S.layers.length - 1;
  $('layer-down').disabled = index === 0;
  $('layer-delete').disabled = S.layers.length === 1;
  $('layer-add').disabled = S.layers.length >= MAX_LAYERS;
  $('layer-copy').disabled = S.layers.length >= MAX_LAYERS;
  $('layer-brush').disabled = !activeLayer().strokes.some(stroke => !stroke.erase);
  $('layers-count').textContent = String(S.layers.length);
  fn.renderSaveKind?.();
  updateHud();
}
fn.renderLayersPanel = renderLayersPanel;

function renameLayer(layer, item, nameButton) {
  const input = document.createElement('input');
  input.className = 'layer-rename';
  input.value = layer.name;
  input.maxLength = 40;
  input.setAttribute('aria-label', `Rename ${layer.name}`);
  let done = false;
  const finish = save => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (save && value && value !== layer.name) {
      pushUndo();
      layer.name = value;
    }
    renderLayersPanel();
  };
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); finish(true); }
    if (event.key === 'Escape') { event.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  item.replaceChild(input, nameButton);
  input.focus();
  input.select();
}

function moveLayer(step) {
  const index = S.layers.indexOf(activeLayer());
  const target = index + step;
  if (target < 0 || target >= S.layers.length) return;
  pushUndo();
  [S.layers[index], S.layers[target]] = [S.layers[target], S.layers[index]];
  composite();
  renderLayersPanel();
}

function endOpacityEdit() {
  if (!S.opacityBefore) return;
  const before = S.opacityBefore.layers.find(layer => layer.id === S.activeId);
  const changed = before && before.opacity !== activeLayer().opacity;
  if (changed) pushUndo(S.opacityBefore);
  S.opacityBefore = null;
  renderLayersPanel();
}

// ---------------------------------------------------------------- pointer input
function normPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
  };
}

const inkDist = (a, b) => Math.hypot((a.x - b.x) * W, (a.y - b.y) * H);

function pushInk(point) {
  if (S.pointCount >= MAX_POINTS) {
    message('drawing-status', 'This canvas has reached 20,000 points. Save it or undo a stroke to continue.', true);
    return false;
  }
  const previous = S.active.points[S.active.points.length - 1];
  S.active.points.push(point);
  S.pointCount++;
  const c = layerCanvas(S.activeStrokeLayer.id).getContext('2d');
  withMode(c, S.active, () => paintPoint(c, S.active, point, previous));
  return true;
}

function curveTo(a, control, b) {
  const steps = Math.max(1, Math.ceil((inkDist(a, control) + inkDist(control, b)) / 2.5));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps, u = 1 - t;
    if (!pushInk({
      x: u * u * a.x + 2 * u * t * control.x + t * t * b.x,
      y: u * u * a.y + 2 * u * t * control.y + t * t * b.y,
      pressure: a.pressure + (b.pressure - a.pressure) * t,
    })) return;
  }
}

function appendPoint(event) {
  const raw = normPoint(event);
  if (!S.inkState) {
    const pen = event.pointerType === 'pen';
    const base = pen ? Math.max(0.05, event.pressure || 0.5) : 0.5;
    const first = { ...raw, pressure: pen ? base : base * 0.55 };
    S.inkState = { pen, stab: first, base, from: first, ctrl: null, n: 1 };
    pushInk(first);
    scheduleComposite();
    return;
  }
  const pull = S.inkState.pen ? 0.7 : 0.45;
  const at = { x: S.inkState.stab.x + (raw.x - S.inkState.stab.x) * pull, y: S.inkState.stab.y + (raw.y - S.inkState.stab.y) * pull };
  const step = inkDist(at, S.inkState.stab);
  if (step < 0.8) return;
  S.inkState.base = S.inkState.pen
    ? S.inkState.base * 0.4 + Math.max(0.05, event.pressure || S.inkState.base) * 0.6
    : S.inkState.base * 0.75 + Math.max(0.3, 0.62 - step / 70) * 0.25;
  S.inkState.n++;
  const point = { ...at, pressure: Math.min(1, S.inkState.pen ? S.inkState.base : S.inkState.base * Math.min(1, 0.55 + S.inkState.n * 0.09)) };
  S.inkState.stab = point;
  if (!S.inkState.ctrl) { S.inkState.ctrl = point; return; }
  const to = {
    x: (S.inkState.ctrl.x + point.x) / 2,
    y: (S.inkState.ctrl.y + point.y) / 2,
    pressure: (S.inkState.ctrl.pressure + point.pressure) / 2,
  };
  curveTo(S.inkState.from, S.inkState.ctrl, to);
  S.inkState.from = to;
  S.inkState.ctrl = point;
  scheduleComposite();
  if (S.chainColor && S.tool === 'pen') {
    clearTimeout(S.chainPauseTimer);
    S.chainPauseTimer = setTimeout(() => {
      if (S.active && S.chainColor && S.tool === 'pen') {
        const next = nextSwatchColor();
        if (splitActiveStroke(next)) { buzz(); fn.flashTray?.('Switched color mid-line!'); }
      }
    }, 520);
  }
}

function endInk() {
  clearTimeout(S.chainPauseTimer);
  S.chainPauseTimer = null;
  if (!S.inkState || !S.active) { S.inkState = null; return; }
  if (S.inkState.ctrl) {
    curveTo(
      S.inkState.from,
      { x: (S.inkState.from.x + S.inkState.ctrl.x) / 2, y: (S.inkState.from.y + S.inkState.ctrl.y) / 2, pressure: S.inkState.ctrl.pressure },
      S.inkState.ctrl,
    );
  }
  const points = S.active.points;
  if (!S.inkState.pen && points.length > 6) {
    const k = Math.min(12, Math.floor(points.length / 3));
    for (let i = 0; i < k; i++) points[points.length - 1 - i].pressure *= 0.3 + 0.7 * (i / k);
    renderLayer(S.activeStrokeLayer);
  }
  S.inkState = null;
  scheduleComposite();
}

export function canDrawOn(layer) {
  if (!layer.visible) {
    message('drawing-status', `"${layer.name}" is hidden. Show it to draw on it.`, true);
    return false;
  }
  if (allStrokes().length >= MAX_STROKES || S.pointCount >= MAX_POINTS) {
    message('drawing-status', 'Canvas limit reached. Save your work, or undo to keep drawing.', true);
    return false;
  }
  return true;
}

export function shapeStroke({ tool: kind, start, end, shift }) {
  let x0 = start.x * W;
  let y0 = start.y * H;
  let x1 = end.x * W;
  let y1 = end.y * H;
  if (Math.hypot(x1 - x0, y1 - y0) < 3) return null;
  if (shift && kind === 'line') {
    const angle = Math.round(Math.atan2(y1 - y0, x1 - x0) / (Math.PI / 4)) * (Math.PI / 4);
    const length = Math.hypot(x1 - x0, y1 - y0);
    x1 = x0 + length * Math.cos(angle);
    y1 = y0 + length * Math.sin(angle);
  } else if (shift) {
    const side = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    x1 = x0 + Math.sign(x1 - x0 || 1) * side;
    y1 = y0 + Math.sign(y1 - y0 || 1) * side;
  }
  let pixels;
  if (kind === 'line') pixels = [[x0, y0], [x1, y1]];
  else if (kind === 'rect') pixels = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
  else {
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const rx = Math.abs(x1 - x0) / 2;
    const ry = Math.abs(y1 - y0) / 2;
    pixels = Array.from({ length: 73 }, (_, i) => [cx + rx * Math.cos(i / 36 * Math.PI), cy + ry * Math.sin(i / 36 * Math.PI)]);
  }
  const clamp = value => Math.max(0, Math.min(1, value));
  return {
    color: $('ink').value,
    width: Number($('width').value),
    points: pixels.map(([x, y]) => ({ x: clamp(x / W), y: clamp(y / H), pressure: 0.75 })),
    erase: false,
    fill: kind !== 'line' && $('fill-on').checked ? $('fill-color').value : null,
  };
}

export function commitStrokes(list) {
  const layer = inkTarget();
  if (!canDrawOn(layer)) return false;
  if (allStrokes().length + list.length > MAX_STROKES || S.pointCount + countPoints(list) > MAX_POINTS) {
    message('drawing-status', 'That would exceed the canvas limits. Undo a few strokes first.', true);
    return false;
  }
  pushUndo();
  for (const stroke of list) if (stroke.seq == null) stroke.seq = nextSeq();
  layer.strokes.push(...list);
  const c = layerCanvas(layer.id).getContext('2d');
  list.forEach(stroke => drawStroke(c, stroke));
  recount();
  composite();
  renderLayersPanel();
  return true;
}

// ---------------------------------------------------------------- your hand, always visible
export function renderAuthorship() {
  const counts = madeBy(S.layers);
  const ai = counts.ai + counts.placedAi;
  const mine = counts.hand + counts.placed - counts.placedAi;
  const total = mine + ai + counts.kit + counts.code;
  const meter = $('authorship');
  meter.hidden = !total;
  if (!total) return;
  const pct = n => Math.round(n / total * 100);
  meter.textContent = !mine && !ai && counts.code ? '\u27e8/\u27e9 Code over your lines \u270d'
    : !mine && !ai ? '\ud83e\udde9 Kit lines \u00b7 your turn \u270d'
    : `\u270d ${pct(mine)}% your hand${ai ? ` \u00b7 \u2726 ${pct(ai)}% AI` : ''}${counts.code ? ` \u00b7 \u27e8/\u27e9 ${pct(counts.code)}% code` : ''}${counts.kit ? ` \u00b7 ${pct(counts.kit)}% kit` : ''}`;
  meter.classList.toggle('pure', !ai);
}
fn.renderAuthorship = renderAuthorship;

// ---------------------------------------------------------------- copy, paste, duplicate
const CLIP_KEY = `${STORE}.clipboard.v1`;
let clipboard = (() => { try { return JSON.parse(localStorage.getItem(CLIP_KEY) || 'null'); } catch { return null; } })();
const cloneStroke = stroke => ({ ...stroke, points: stroke.points.map(point => ({ ...point })) });

export function setClipboard(item) {
  clipboard = item;
  try { localStorage.setItem(CLIP_KEY, JSON.stringify(item)); } catch { /* too big for localStorage; tab keeps it */ }
}

export function clipboardActions() {
  return [
    { label: 'Paste', tip: 'Paste \u00b7 Cmd/Ctrl+V', run: pasteClipboard },
    { label: '\ud83d\udd8c Use as brush', tip: 'Stamp brush|Your own art as a brush. Tap to stamp, drag to scatter.', run: brushFromClipboard },
  ];
}

export function copyLayer() {
  const layer = activeLayer();
  if (!layer.strokes.some(stroke => !stroke.erase)) { fn.flashTray?.('Nothing to copy on this layer yet.'); return; }
  setClipboard({ name: layer.name, strokes: layer.strokes.map(cloneStroke), link: layer.asset ? { ...layer.asset } : null });
  message('drawing-status', `Copied \u201c${layer.name}\u201d. It's yours to reuse, as a copy or as a brush.`, false, clipboardActions());
}

export function pasteStrokes(name, strokes, link = null) {
  const bounds = pointBounds(strokes);
  if (!bounds) return;
  const dx = Math.min(0.03, 1 - bounds.x1), dy = Math.min(0.03, 1 - bounds.y1);
  const total = countPoints(strokes);
  if (S.layers.length >= MAX_LAYERS || allStrokes().length + strokes.length > MAX_STROKES || S.pointCount + total > MAX_POINTS) {
    message('drawing-status', 'That would exceed the canvas limits. Delete a layer or undo a few strokes first.', true);
    return;
  }
  pushUndo();
  const copy = newLayer(`${name.slice(0, 33)} copy`, {
    asset: link ? { ...link } : null,
    strokes: strokes.map(stroke => ({
      ...cloneStroke(stroke),
      seq: nextSeq(),
      points: stroke.points.map(point => ({ ...point, x: point.x + dx, y: point.y + dy })),
    })),
  });
  S.layers.splice(S.layers.indexOf(activeLayer()) + 1, 0, copy);
  S.activeId = copy.id;
  recount();
  rebuildAll();
  logEvent('artist', 'Pasted', copy.name);
  setTool('move');
  fn.flashTray?.(`Pasted \u201c${copy.name}\u201d. Drag it into place, or pull its corner to resize.`);
}

export function pasteClipboard() {
  if (!clipboard) { fn.flashTray?.('Copy something first: Cmd/Ctrl+C copies the layer you\u2019re on.'); return; }
  if (clipboard.item) { showTop(); startPlacing(clipboard.item); return; }
  pasteStrokes(clipboard.name, clipboard.strokes, clipboard.link);
}

export function duplicateLayer() {
  const layer = activeLayer();
  if (!layer.strokes.length) { fn.flashTray?.('Nothing to duplicate on this layer yet.'); return; }
  pasteStrokes(layer.name, layer.strokes, layer.asset);
}

const showTop = () => { setFocus(false); fn.setView?.('studio'); };

// ---------------------------------------------------------------- stamp brush & kit
const stampSize = () => 24 * Number($('width').value);

function makeStamp(name, strokes) {
  const ink = strokes.filter(stroke => !stroke.erase && stroke.points.length);
  const b = pointBounds(ink);
  if (!b) return null;
  const cx = (b.x0 + b.x1) / 2 * W, cy = (b.y0 + b.y1) / 2 * H;
  const step = Math.max(1, Math.ceil(countPoints(ink) / 800));
  return {
    name: name.slice(0, 40),
    size: Math.max((b.x1 - b.x0) * W, (b.y1 - b.y0) * H, 4),
    strokes: ink.map(stroke => {
      const points = stroke.points.filter((_, i) => i % step === 0 || i === stroke.points.length - 1);
      return {
        color: stroke.color, width: stroke.width, fill: stroke.fill || null, ai: !!stroke.ai, kit: !!stroke.kit,
        points: points.map(p => ({ x: p.x * W - cx, y: p.y * H - cy, pressure: p.pressure ?? 0.75 })),
      };
    }),
  };
}

export function stampStrokes(at, scatter) {
  const k = stampSize() / S.stamp.size * (scatter ? 0.88 + Math.random() * 0.24 : 1);
  const angle = scatter ? (Math.random() - 0.5) * 0.35 : 0;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const clamp = v => Math.max(0, Math.min(1, v));
  const ink = S.stamp.tint ? $('ink').value : null;
  return S.stamp.strokes.map(({ ai, kit, ...stroke }) => ({
    ...stroke,
    erase: false,
    width: Math.max(1, Math.min(40, Math.round(stroke.width * k * 10) / 10)),
    ...(ink ? { color: ink, fill: stroke.fill ? ink : null } : {}),
    ...(ai ? { ai: true } : {}),
    ...(kit ? { kit: true } : {}),
    points: stroke.points.map(p => ({
      x: clamp((p.x * cos - p.y * sin) * k / W + at.x),
      y: clamp((p.x * sin + p.y * cos) * k / H + at.y),
      pressure: p.pressure,
    })),
  }));
}

function placeStamp(at, scatter) {
  const list = stampStrokes(at, scatter);
  if (allStrokes().length + list.length > MAX_STROKES || S.pointCount + countPoints(list) > MAX_POINTS) {
    fn.flashTray?.('Canvas limit reached. Save it, or undo a few stamps.', true);
    return;
  }
  const layer = S.stamping.layer;
  for (const stroke of list) stroke.seq = nextSeq();
  layer.strokes.push(...list);
  const c = layerCanvas(layer.id).getContext('2d');
  list.forEach(stroke => drawStroke(c, stroke));
  S.stamping.count++;
  recount();
  scheduleComposite();
}

function drawStampIcon(icon = $('stamp-icon'), source = S.stamp) {
  const c = icon.getContext('2d');
  c.clearRect(0, 0, icon.width, icon.height);
  const k = icon.width * 0.82 / source.size;
  c.save();
  c.translate(icon.width / 2, icon.height / 2);
  for (const stroke of source.strokes) {
    const tint = $('ink').value;
    const color = source.tint ? tint : stroke.color;
    if (stroke.fill) {
      c.fillStyle = source.tint ? tint : stroke.fill;
      c.beginPath();
      stroke.points.forEach((p, i) => (i ? c.lineTo(p.x * k, p.y * k) : c.moveTo(p.x * k, p.y * k)));
      c.closePath();
      c.fill();
    }
    c.strokeStyle = color;
    c.lineWidth = Math.max(1, stroke.width * k);
    c.lineCap = c.lineJoin = 'round';
    c.beginPath();
    stroke.points.forEach((p, i) => (i ? c.lineTo(p.x * k, p.y * k) : c.moveTo(p.x * k, p.y * k)));
    if (stroke.points.length === 1) c.lineTo(stroke.points[0].x * k + 0.1, stroke.points[0].y * k);
    c.stroke();
  }
  c.restore();
}

let myBrush = null;
export function useAsBrush(name, strokes) {
  const made = makeStamp(name, strokes);
  if (!made) { fn.flashTray?.('Nothing to make a brush from yet.', true); return; }
  myBrush = made;
  selectStamp(made, `\ud83d\udd8c \u201c${made.name}\u201d is your brush. Tap to stamp, drag to scatter. The size slider (or [ ]) sets its size.`);
  logEvent('artist', 'Made a brush', made.name);
}
fn.useAsBrush = useAsBrush;

function selectStamp(made, tip) {
  S.stamp = made;
  drawStampIcon();
  const button = document.querySelector('.tool[data-tool="stamp"]');
  button.hidden = false;
  button.setAttribute('aria-label', `Stamp brush: ${S.stamp.name}`);
  button.classList.remove('fresh');
  void button.offsetWidth;
  button.classList.add('fresh');
  setTool('stamp');
  fn.flashTray?.(tip);
  renderKit();
}

export async function brushFromClipboard() {
  if (!clipboard) return;
  if (!clipboard.item) { showTop(); useAsBrush(clipboard.name, clipboard.strokes); return; }
  await brushFromAsset(clipboard.item);
}

export async function brushFromAsset(item) {
  try {
    const record = await api(`/api/assets/${encodeURIComponent(item.id)}`);
    showTop();
    useAsBrush(item.name, record.layers.filter(layer => layer.visible !== false).flatMap(layer => layer.strokes));
  } catch (error) {
    message('drawing-status', error.message, true);
  }
}
fn.brushFromAsset = brushFromAsset;

const arc = (cx, cy, rx, ry = rx, n = 40, from = 0, to = Math.PI * 2) =>
  Array.from({ length: n + 1 }, (_, i) => { const t = from + (to - from) * i / n; return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)]; });
const path = (...pts) => pts;
const KIT = [
  { id: 'star', name: 'Star', group: 'Brushes', make: () => [{ fill: true, pts: Array.from({ length: 11 }, (_, i) => {
    const r = i % 2 ? 22 : 50, t = -Math.PI / 2 + i * Math.PI / 5; return [r * Math.cos(t), r * Math.sin(t)]; }) }] },
  { id: 'heart', name: 'Heart', group: 'Brushes', make: () => [{ fill: true, pts: Array.from({ length: 49 }, (_, i) => {
    const t = i / 48 * Math.PI * 2; return [3 * 16 * Math.sin(t) ** 3, -3 * (13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t))]; }) }] },
  { id: 'leaf', name: 'Leaf', group: 'Brushes', make: () => [
    { pts: [...arc(0, 26, 56, 56, 16, -Math.PI * 0.75, -Math.PI * 0.25), ...arc(0, -26, 56, 56, 16, Math.PI * 0.25, Math.PI * 0.75)] },
    { width: 3, pts: path([-52, 8], [-40, 0], [38, 0]) }, { width: 2, pts: path([-12, 0], [2, -12]) }, { width: 2, pts: path([10, 0], [22, 10]) }] },
  { id: 'cloud', name: 'Cloud', group: 'Brushes', make: () => [{ pts: [...arc(-30, 6, 22, 22, 14, Math.PI * 0.5, Math.PI * 1.5), ...arc(-6, -12, 28, 28, 14, Math.PI, Math.PI * 2),
    ...arc(28, 0, 24, 24, 14, -Math.PI * 0.5, Math.PI * 0.5), [-30, 28]] }] },
  { id: 'grass', name: 'Grass', group: 'Brushes', make: () => [-24, -10, 4, 18, 30].map((x, i) => ({ width: 4,
    pts: Array.from({ length: 9 }, (_, j) => [x + (j / 8) ** 2 * (i % 2 ? 14 : -12), 40 - j * (9 + (i % 3) * 1.5)]) })) },
  { id: 'sparkle', name: 'Sparkle', group: 'Brushes', make: () => [{ fill: true, pts: Array.from({ length: 41 }, (_, i) => {
    const t = i / 40 * Math.PI * 2; return [50 * Math.cos(t) ** 3, 50 * Math.sin(t) ** 3]; }) }] },
  { id: 'flower', name: 'Flower', group: 'Brushes', make: () => [
    ...[0, 1, 2, 3, 4].map(i => { const t = -Math.PI / 2 + i * Math.PI * 2 / 5; return { pts: arc(Math.cos(t) * 26, Math.sin(t) * 26, 18, 18, 20) }; }),
    { fill: true, pts: arc(0, 0, 11, 11, 18) }] },
  { id: 'drop', name: 'Drop', group: 'Brushes', make: () => [{ fill: true, pts: [[0, -50], ...arc(0, 14, 30, 30, 24, -Math.PI * 0.15, Math.PI * 1.15), [0, -50]] }] },
  { id: 'bubbles', name: 'Bubbles', group: 'Brushes', make: () => [{ pts: arc(-14, 10, 26, 26, 30) }, { pts: arc(26, -18, 15, 15, 22) }, { pts: arc(24, 26, 9, 9, 16) }] },
  { id: 'wave', name: 'Wave', group: 'Brushes', make: () => [{ width: 5, pts: Array.from({ length: 41 }, (_, i) => [-60 + i * 3, 14 * Math.sin(i / 40 * Math.PI * 4)]) }] },
  { id: 'figure', name: 'Figure', group: 'Figures', make: () => [{ pts: arc(0, -46, 13, 13, 24) }, { pts: path([0, -33], [0, 12]) },
    { pts: path([-28, -8], [0, -22], [28, -8]) }, { pts: path([-20, 52], [0, 12], [20, 52]) }] },
  { id: 'house', name: 'House', group: 'Figures', make: () => [{ pts: path([-40, -4], [-40, 46], [40, 46], [40, -4]) }, { pts: path([-50, 2], [0, -46], [50, 2]) },
    { pts: path([-10, 46], [-10, 18], [10, 18], [10, 46]) }] },
  { id: 'tree', name: 'Tree', group: 'Figures', make: () => [{ pts: path([-6, 50], [-6, 10]) }, { pts: path([6, 50], [6, 10]) },
    { pts: [...arc(-20, -6, 20, 20, 12, Math.PI * 0.5, Math.PI * 1.4), ...arc(0, -30, 24, 24, 14, Math.PI * 1.1, Math.PI * 1.9), ...arc(20, -6, 20, 20, 12, -Math.PI * 0.4, Math.PI * 0.5), [-20, 14]] }] },
  { id: 'mountain', name: 'Mountain', group: 'Figures', make: () => [{ pts: path([-60, 36], [-18, -30], [2, -4], [20, -36], [60, 36]) }, { pts: path([-30, -12], [-18, -30], [-8, -14]) }] },
  { id: 'sun', name: 'Sun', group: 'Figures', make: () => [{ fill: true, pts: arc(0, 0, 22, 22, 32) },
    ...Array.from({ length: 8 }, (_, i) => { const t = i * Math.PI / 4; return { pts: path([Math.cos(t) * 32, Math.sin(t) * 32], [Math.cos(t) * 48, Math.sin(t) * 48]) }; })] },
  { id: 'face', name: 'Face', group: 'Figures', make: () => [{ pts: arc(0, 0, 46, 46, 40) }, { fill: true, pts: arc(-16, -10, 5, 5, 12) },
    { fill: true, pts: arc(16, -10, 5, 5, 12) }, { pts: arc(0, 6, 22, 18, 16, Math.PI * 0.15, Math.PI * 0.85) }] },
];

function kitStamp(item) {
  const strokes = item.make().map(({ pts, fill, width }) => ({
    color: '#123b38', width: width ?? 4, fill: fill ? '#123b38' : null, kit: true,
    points: pts.map(([x, y]) => ({ x, y, pressure: 0.75 })),
  }));
  const xs = strokes.flatMap(s => s.points.map(p => p.x)), ys = strokes.flatMap(s => s.points.map(p => p.y));
  return { name: item.name, tint: true, size: Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)), strokes };
}

function kitButton(made, onPick, label = made.name) {
  const button = el('button', 'kit-item');
  button.type = 'button';
  button.setAttribute('aria-pressed', String(S.stamp?.name === made.name && S.stamp?.tint === made.tint));
  const icon = document.createElement('canvas');
  icon.width = icon.height = 56;
  drawStampIcon(icon, made);
  button.append(icon, el('span', '', label));
  button.addEventListener('click', onPick);
  return button;
}

function renderKit() {
  const groups = ['Brushes', 'Figures'].map(group => {
    const wrap = el('div', 'kit-group');
    wrap.append(el('p', 'kit-label', group));
    const grid = el('div', 'kit-grid');
    grid.append(...KIT.filter(item => item.group === group).map(item => {
      const made = kitStamp(item);
      return kitButton(made, () => { closeKit(); selectStamp(made, `${made.name}: tap to stamp, drag to scatter. Uses your ink color; [ ] sets the size.`); });
    }));
    wrap.append(grid);
    return wrap;
  });
  const mine = el('div', 'kit-group');
  mine.append(el('p', 'kit-label', 'Yours'));
  if (myBrush) {
    const grid = el('div', 'kit-grid');
    grid.append(kitButton(myBrush, () => { closeKit(); selectStamp(myBrush, `\ud83d\udd8c \u201c${myBrush.name}\u201d: tap to stamp, drag to scatter.`); }));
    mine.append(grid);
  }
  mine.append(el('p', 'kit-hint', myBrush ? 'Make another: Layers \u203a \ud83d\udd8c Brush, or \ud83d\udd8c Brush on any asset card.'
    : 'Any drawing can be a brush: Layers \u203a \ud83d\udd8c Brush, or \ud83d\udd8c Brush on an asset card.'));
  $('kit-body').replaceChildren(...groups, mine);
}

function openKit() {
  fn.closeSpark?.();
  renderKit();
  $('kit').hidden = false;
  $('kit').classList.remove('dealt');
  void $('kit').offsetWidth;
  $('kit').classList.add('dealt');
  document.querySelector('.stamp-tool').setAttribute('aria-expanded', 'true');
  syncDrawerScrim();
}

export function closeKit() {
  $('kit').hidden = true;
  document.querySelector('.stamp-tool').setAttribute('aria-expanded', 'false');
  syncDrawerScrim();
}
fn.closeKit = closeKit;

function toggleKit() { $('kit').hidden ? openKit() : closeKit(); }

// ---------------------------------------------------------------- tools, focus, ink, layers drawer
export function setTool(next) {
  if (next === 'stamp' && !S.stamp) { openKit(); return; }
  const wasPlacing = S.tool === 'place';
  if (next !== 'place') S.placing = null;
  S.tool = next;
  if (next !== 'place') S.drawTool = next;
  canvas.classList.toggle('place-mode', S.tool === 'place');
  document.querySelectorAll('.tool[data-tool]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.tool === S.tool)));
  canvas.classList.toggle('eraser-mode', S.tool === 'eraser');
  canvas.classList.toggle('move-mode', S.tool === 'move');
  canvas.classList.toggle('stamp-mode', S.tool === 'stamp');
  canvas.classList.toggle('fill-mode', S.tool === 'fill');
  canvas.classList.toggle('magic-mode', S.tool === 'magic');
  canvas.classList.toggle('ink-mode', S.tool === 'pen' || S.tool === 'eraser');
  if (S.tool !== 'pen' && S.tool !== 'eraser') { $('brush-cursor').hidden = true; $('canvas-frame').classList.remove('brushing'); }
  if (S.tool !== 'stamp' && S.stampHover) { S.stampHover = null; fn.renderOverlay?.(); }
  if (S.tool !== 'magic' && S.magicSel) clearMagicSel();
  updateHud();
  if (wasPlacing && next !== 'place') fn.renderTray?.();
}

export function clearMagicSel() {
  if (!S.magicSel && !S.magicBusy) return;
  S.magicSel = null;
  S.magicBusy = false;
  fn.renderOverlay?.();
  fn.renderTray?.();
}
fn.clearMagicSel = clearMagicSel;

async function persistCutoutRaster(canvasOut) {
  const dataUrl = canvasOut.toDataURL('image/png');
  if (S.offline) return dataUrl;
  const res = await postJSON('/api/rasters', JSON.stringify({ image: dataUrl }));
  return res.id;
}

export async function runMagicSelect(point) {
  if (S.magicBusy) return;
  const current = activeLayer();
  const target = inked(current) ? current : [...S.layers].reverse().find(l => l.visible && inked(l));
  if (!target) {
    fn.flashTray?.('Nothing to extract yet: draw or bring in a photo first.');
    return;
  }
  S.activeId = target.id;
  renderLayersPanel();
  S.magicBusy = true;
  S.magicSel = null;
  fn.renderOverlay?.();
  fn.renderTray?.();
  try {
    const isRaster = !!target.raster;
    const whiteSrc = frameImage([{ ...target, visible: true, opacity: 1 }], W);
    const { mask, width: mw, height: mh, fallback } = await segmentAtPoint(whiteSrc, point.x, point.y);
    if (!S.magicBusy) return;
    if (isRaster) {
      const alphaCanvas = document.createElement('canvas');
      alphaCanvas.width = W;
      alphaCanvas.height = H;
      alphaCanvas.getContext('2d').drawImage(layerCanvas(target.id), 0, 0, W, H);
      const { canvas: highlight, count } = buildMaskHighlight(mask, mw, mh, W, H);
      if (!count) {
        S.magicBusy = false;
        fn.flashTray?.('No distinct object found there. Try tapping directly on the subject.');
        return;
      }
      S.magicSel = {
        layerId: target.id, layerName: target.name, isRaster: true,
        mask, mw, mh, highlight, alphaCanvas, whiteSrc, fallback,
      };
    } else {
      let strokes = selectStrokesInMask(target, mask, mw, mh);
      if (!strokes.length) {
        const hit = hitStrokePoint(target, point, 20);
        if (hit) strokes = [hit.stroke];
      }
      if (!strokes.length) {
        S.magicBusy = false;
        fn.flashTray?.('No strokes found at that tap. Tap directly on a drawing part.');
        return;
      }
      S.magicSel = {
        layerId: target.id, layerName: target.name, isRaster: false,
        strokes, mask, mw, mh, whiteSrc, fallback,
      };
    }
  } catch (error) {
    fn.flashTray?.(`Magic select couldn't run: ${error.message}`, true);
  } finally {
    S.magicBusy = false;
    fn.renderOverlay?.();
    fn.renderTray?.();
  }
}

export async function liftMagicToLayer({ cutOriginal = false } = {}) {
  const sel = S.magicSel;
  if (!sel) return;
  const source = S.layers.find(l => l.id === sel.layerId);
  if (!source) { clearMagicSel(); return; }
  if (S.layers.length >= MAX_LAYERS) {
    fn.flashTray?.('Canvas already has 12 layers. Delete or merge one first.', true);
    return;
  }
  if (sel.isRaster) {
    const cutout = extractCutoutCanvas(sel.alphaCanvas, sel.mask, sel.mw, sel.mh);
    if (!cutout) { fn.flashTray?.('Selection was empty.', true); return; }
    S.magicBusy = true;
    fn.renderTray?.();
    try {
      const rasterId = await persistCutoutRaster(cutout.canvas);
      let updatedSourceRaster = null;
      if (cutOriginal && source.raster) {
        // Erase the extracted object from the source layer's pixels.
        const erased = document.createElement('canvas');
        erased.width = W;
        erased.height = H;
        const eg = erased.getContext('2d');
        eg.drawImage(sel.alphaCanvas, 0, 0);
        const maskCanvas = document.createElement('canvas');
        maskCanvas.width = sel.mw;
        maskCanvas.height = sel.mh;
        const mg = maskCanvas.getContext('2d');
        const mImg = mg.createImageData(sel.mw, sel.mh);
        for (let i = 0; i < sel.mask.length; i++) {
          mImg.data[i * 4 + 3] = Math.round(Math.max(0, Math.min(1, (sel.mask[i] - 0.42) / 0.18)) * 255);
        }
        mg.putImageData(mImg, 0, 0);
        eg.globalCompositeOperation = 'destination-out';
        eg.drawImage(maskCanvas, 0, 0, W, H);
        const remId = await persistCutoutRaster(erased);
        updatedSourceRaster = { id: remId, x: 0, y: 0, w: 1, h: 1 };
      }
      pushUndo();
      if (updatedSourceRaster) source.raster = updatedSourceRaster;
      const lifted = newLayer(`Cutout \u00b7 ${source.name}`.slice(0, 40), {
        raster: { id: rasterId, ...cutout.box },
      });
      const idx = S.layers.indexOf(source) + 1;
      S.layers.splice(idx, 0, lifted);
      S.activeId = lifted.id;
      S.magicSel = null;
      S.magicBusy = false;
      recount();
      rebuildAll();
      setTool('move');
      logEvent('ai', cutOriginal ? 'Cut & lifted layer' : 'Extracted layer', lifted.name);
      fn.flashTray?.(`\u2726 Lifted \u201c${lifted.name}\u201d onto its own layer! Drag or resize it.`);
    } catch (error) {
      S.magicBusy = false;
      fn.flashTray?.(`Couldn't lift cutout: ${error.message}`, true);
      fn.renderTray?.();
    }
    return;
  }

  // Vector stroke extraction
  const picked = sel.strokes.filter(s => source.strokes.includes(s));
  if (!picked.length) { clearMagicSel(); return; }
  pushUndo();
  const movedStrokes = picked.map(s => ({ ...s, points: s.points.map(p => ({ ...p })), seq: nextSeq() }));
  if (cutOriginal) {
    const pickedSet = new Set(picked);
    source.strokes = source.strokes.filter(s => !pickedSet.has(s));
  }
  const lifted = newLayer(`Cutout \u00b7 ${source.name}`.slice(0, 40), { strokes: movedStrokes });
  S.layers.splice(S.layers.indexOf(source) + 1, 0, lifted);
  S.activeId = lifted.id;
  S.magicSel = null;
  recount();
  rebuildAll();
  setTool('move');
  logEvent('ai', cutOriginal ? 'Lifted strokes to layer' : 'Copied strokes to layer', `${plural(movedStrokes.length, 'stroke')} -> ${lifted.name}`);
  fn.flashTray?.(`\u2726 Lifted ${plural(movedStrokes.length, 'stroke')} onto \u201c${lifted.name}\u201d! Drag or resize.`);
}
fn.liftMagicToLayer = liftMagicToLayer;

export async function searchMagicCutout() {
  const sel = S.magicSel;
  if (!sel) return;
  const cutout = sel.isRaster
    ? extractCutoutCanvas(sel.whiteSrc, sel.mask, sel.mw, sel.mh)
    : (() => {
      const shot = frameImage([{ visible: true, opacity: 1, strokes: sel.strokes }], 512);
      return { canvas: shot };
    })();
  if (!cutout) return;
  const flat = document.createElement('canvas');
  flat.width = cutout.canvas.width;
  flat.height = cutout.canvas.height;
  const g = flat.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, flat.width, flat.height);
  g.drawImage(cutout.canvas, 0, 0);
  const image = flat.toDataURL('image/jpeg', 0.86);
  clearMagicSel();
  fn.showLibrary?.();
  await fn.searchPerspectives?.({ image }, 'Magic cutout');
}
fn.searchMagicCutout = searchMagicCutout;

export function nextSwatchColor(current = $('ink').value) {
  const palette = SWATCH_COLORS.filter(c => c !== '#ffffff');
  const idx = palette.findIndex(c => c.toLowerCase() === current.toLowerCase());
  return palette[(idx + 1) % palette.length];
}

export function setChainColor(on) {
  S.chainColor = !!on;
  $('chain-ink').setAttribute('aria-pressed', String(S.chainColor));
  if (!S.chainColor) {
    clearTimeout(S.chainPauseTimer);
    S.chainPauseTimer = null;
    S.chainTail = null;
    fn.renderOverlay?.();
  } else {
    if (S.tool !== 'pen') setTool('pen');
    fn.flashTray?.('Chain color on: stop or pause briefly to switch colors and continue seamlessly from the tip.');
  }
}
fn.setChainColor = setChainColor;

export function splitActiveStroke(nextColor) {
  if (!S.active || !S.activeStrokeLayer || S.tool !== 'pen') return false;
  const pts = S.active.points;
  if (!pts.length) { setInk(nextColor); return true; }
  if (allStrokes().length >= MAX_STROKES) return false;
  const join = { ...pts[pts.length - 1] };
  S.active.ms = Math.min(3_600_000, Math.round(performance.now() - S.activeStart));
  setInk(nextColor);
  S.active = {
    color: nextColor,
    width: Number($('width').value),
    points: [{ ...join }],
    erase: false,
    fill: null,
    seq: nextSeq(),
  };
  S.activeStart = performance.now();
  S.activeStrokeLayer.strokes.push(S.active);
  S.inkState = {
    pen: S.inkState?.pen ?? false,
    stab: join,
    base: join.pressure,
    from: join,
    ctrl: null,
    n: 1,
  };
  const c = layerCanvas(S.activeStrokeLayer.id).getContext('2d');
  withMode(c, S.active, () => paintPoint(c, S.active, join, null));
  scheduleComposite();
  return true;
}
fn.splitActiveStroke = splitActiveStroke;

export const setWidth = value => {
  $('width').value = String(Math.max(1, Math.min(40, value)));
  $('width-value').value = $('width').value;
  if (S.tool === 'stamp' && S.stampHover) fn.renderOverlay?.();
};

export function clearCanvas() {
  if (busy() || (!allStrokes().length && S.layers.length === 1)) return;
  pushUndo();
  S.layers = [newLayer('Layer 1')];
  S.pendingOrigin = null;
  S.activeId = S.layers[0].id;
  S.sparks.length = 0;
  S.keptSparks = [];
  recount();
  rebuildAll();
  fn.renderOverlay?.();
  fn.renderTray?.();
  message('drawing-status', 'A fresh canvas. Undo brings your layers back.');
}

export function fitFocus() {
  const frame = $('canvas-frame');
  if (!document.body.classList.contains('focus-mode')) { frame.style.width = ''; return; }
  const body = document.querySelector('.canvas-body');
  const side = (getComputedStyle($('layers-panel')).display !== 'none' && innerWidth >= 1024 ? $('layers-panel').offsetWidth : 0)
    + (body.classList.contains('rail-open') ? $('ai-rail').offsetWidth : 0);
  const width = Math.max(120, Math.min(body.clientWidth - side - 20, (body.clientHeight - 20) * W / H));
  frame.style.width = `${Math.floor(width)}px`;
}
fn.fitFocus = fitFocus;

export function setFocus(on) {
  if (document.body.classList.contains('focus-mode') === on) return;
  document.body.classList.toggle('focus-mode', on);
  $('focus-toggle').setAttribute('aria-pressed', String(on));
  $('focus-toggle').querySelector('span').textContent = on ? 'Done' : 'Focus';
  if (on) setLayersOpen(false);
  if (on && !document.fullscreenElement && document.documentElement.requestFullscreen) {
    document.documentElement.requestFullscreen({ navigationUI: 'hide' })
      .then(() => matchMedia('(pointer: coarse)').matches && screen.orientation?.lock?.('landscape'))
      .catch(() => {});
  } else if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  requestAnimationFrame(fitFocus);
}
fn.setFocus = setFocus;

export function setInk(color) {
  $('ink').value = color;
  document.querySelectorAll('#swatches .ink-dot').forEach(dot => dot.setAttribute('aria-pressed', String(dot.dataset.color === color)));
  drawStampIcon($('stamp-icon'), S.stamp || kitStamp(KIT[0]));
  if (S.tool === 'stamp' && S.stampHover) fn.renderOverlay?.();
}

export function syncDrawerScrim() {
  const mobile = matchMedia('(max-width: 1023px)').matches;
  const open = mobile && (
    $('layers-panel').classList.contains('open')
    || ['kit', 'spark-card', 'ref-card', 'refine-pick', 'moment-pick'].some(id => !$(id).hidden)
  );
  $('drawer-scrim').hidden = !open;
}
fn.syncDrawerScrim = syncDrawerScrim;

export function setLayersOpen(open) {
  $('layers-panel').classList.toggle('open', open);
  $('layers-toggle').setAttribute('aria-expanded', String(open));
  syncDrawerScrim();
}

// ---------------------------------------------------------------- placing assets & direct manipulation
export function layerBounds(layer) {
  const b = inkBounds(layer.strokes);
  if (!layer.raster) return b;
  const r = layer.raster;
  const x0 = Math.max(0, r.x * W), y0 = Math.max(0, r.y * H), x1 = Math.min(W, (r.x + r.w) * W), y1 = Math.min(H, (r.y + r.h) * H);
  if (x1 <= x0 || y1 <= y0) return b;
  const u = b ? { x0: Math.min(x0, b.x), y0: Math.min(y0, b.y), x1: Math.max(x1, b.x + b.w), y1: Math.max(y1, b.y + b.h) } : { x0, y0, x1, y1 };
  return { x: u.x0, y: u.y0, w: u.x1 - u.x0, h: u.y1 - u.y0 };
}

export function inkBounds(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const stroke of strokes) {
    if (stroke.erase) continue;
    const pad = stroke.width / 2;
    for (const p of stroke.points) {
      x0 = Math.min(x0, p.x * W - pad); y0 = Math.min(y0, p.y * H - pad);
      x1 = Math.max(x1, p.x * W + pad); y1 = Math.max(y1, p.y * H + pad);
    }
  }
  return x1 > x0 ? { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) } : null;
}

function placementBox({ x0, y0, x1, y1 }) {
  let box = { x: Math.min(x0, x1) * W, y: Math.min(y0, y1) * H, w: Math.abs(x1 - x0) * W, h: Math.abs(y1 - y0) * H };
  if (box.w < 24 && box.h < 24) {
    const { w, h } = S.placing.bbox;
    box = { x: x0 * W - w / 2, y: y0 * H - h / 2, w, h };
  }
  box.x = Math.max(0, Math.min(W - box.w, box.x));
  box.y = Math.max(0, Math.min(H - box.h, box.y));
  return box;
}

export function placedStrokes(asset, box) {
  const { bbox } = asset;
  const k = Math.min(box.w / bbox.w, box.h / bbox.h);
  const ox = box.x + (box.w - bbox.w * k) / 2;
  const oy = box.y + (box.h - bbox.h * k) / 2;
  const clamp = v => Math.max(0, Math.min(1, v));
  return asset.strokes.map(stroke => ({
    ...stroke,
    width: Math.max(1, Math.min(40, stroke.width * k)),
    points: stroke.points.map(p => ({ x: clamp((ox + (p.x * W - bbox.x) * k) / W), y: clamp((oy + (p.y * H - bbox.y) * k) / H), pressure: p.pressure })),
  }));
}

export async function startPlacing(item, at = null, record = null) {
  try {
    const asset = record || await api(`/api/assets/${encodeURIComponent(item.id)}`);
    const strokes = asset.layers.filter(layer => layer.visible).flatMap(layer => layer.strokes);
    const bbox = inkBounds(strokes);
    if (!bbox && asset.layers.some(layer => layer.raster)) throw new Error(`${asset.name} is painted pixels from your own tool: open it (Edit) to draw over it, or export it.`);
    if (!bbox) throw new Error('This asset has no visible ink to place.');
    if (S.layers.length >= MAX_LAYERS) throw new Error('A drawing can have 12 layers. Merge or delete one first.');
    S.placing = { id: asset.id, version: asset.version, name: asset.name, strokes, bbox };
    const k = Math.min(W * 0.34 / bbox.w, H * 0.42 / bbox.h, 1.5);
    const w = bbox.w * k, h = bbox.h * k;
    const cx = at ? at.x : W / 2, cy = at ? at.y : H * 0.56;
    placeAsset({ x: Math.max(0, Math.min(W - w, cx - w / 2)), y: Math.max(0, Math.min(H - h, cy - h / 2)), w, h });
  } catch (error) {
    message('drawing-status', error.message, true);
  }
}
fn.startPlacing = startPlacing;

function placeAsset(box) {
  if (!S.placing) return;
  const placedAt = nextSeq();
  const strokes = placedStrokes(S.placing, box).map(stroke => ({ ...stroke, seq: placedAt, ms: undefined }));
  if (S.layers.length >= MAX_LAYERS || allStrokes().length + strokes.length > MAX_STROKES || S.pointCount + countPoints(strokes) > MAX_POINTS) {
    message('drawing-status', 'Placing this asset would exceed the canvas limits.', true);
    return;
  }
  pushUndo();
  const layer = newLayer(S.placing.name.slice(0, 40), { strokes, asset: { asset_id: S.placing.id, version: S.placing.version } });
  S.layers.splice(S.layers.indexOf(activeLayer()) + 1, 0, layer);
  const stray = S.layers.find(other => other !== layer && !other.asset && !other.strokes.length && /^Layer \d+$/.test(other.name));
  if (stray && S.layers.length === 2) S.layers.splice(S.layers.indexOf(stray), 1);
  S.activeId = layer.id;
  const name = S.placing.name;
  S.placing = null;
  setTool('move');
  recount();
  rebuildAll();
  fn.renderSaveKind?.();
  fn.flashTray?.(`\u25c6 ${name} is in. Drag it anywhere, pull the corner to resize, draw around it.`);
  logEvent('artist', 'Placed', `${name} v${layer.asset.version}`);
}

export function isScenery(layer) {
  if (layer.asset) return false;
  const b = layerBounds(layer);
  return !b || b.w * b.h > W * H * 0.6 || (!layer.raster && layer.strokes.every(stroke => stroke.kit));
}

function inkAt(layer, point, radius = 7) {
  const x = Math.round(point.x * W), y = Math.round(point.y * H);
  const size = radius * 2 + 1;
  const data = layerCanvas(layer.id).getContext('2d', { willReadFrequently: true })
    .getImageData(Math.max(0, x - radius), Math.max(0, y - radius), size, size).data;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 24) return true;
  return false;
}

function pickLayer(point) {
  const candidates = [...S.layers].reverse().filter(layer => layer.visible && (layer.strokes.length || layer.raster));
  return candidates.find(layer => !isScenery(layer) && inkAt(layer, point))
    || candidates.find(layer => layer.id === S.activeId && inkAt(layer, point)) || null;
}

export const handleRadius = () => 16 * W / canvas.getBoundingClientRect().width;
function onHandle(layer, point) {
  const b = layerBounds(layer);
  return b && Math.hypot(point.x * W - (b.x + b.w), point.y * H - (b.y + b.h)) <= handleRadius() * 1.4;
}

function scaledStrokes(strokes, center, k) {
  const clamp = v => Math.max(0, Math.min(1, v));
  return strokes.map(stroke => ({
    ...stroke,
    width: Math.max(1, Math.min(40, stroke.width * k)),
    points: stroke.points.map(p => ({ ...p, x: clamp((center.x + (p.x * W - center.x) * k) / W), y: clamp((center.y + (p.y * H - center.y) * k) / H) })),
  }));
}

export function inkTarget() {
  const layer = activeLayer();
  if (!layer.asset) return layer;
  const at = S.layers.indexOf(layer);
  const above = S.layers[at + 1];
  if (above && !above.asset && above.visible) { S.activeId = above.id; }
  else if (S.layers.length < MAX_LAYERS) {
    const fresh = newLayer('Ink');
    S.layers.splice(at + 1, 0, fresh);
    S.activeId = fresh.id;
  } else return layer;
  renderLayersPanel();
  fn.flashTray?.(`\u270e Your ink goes on "${activeLayer().name}", above ${layer.name}. Linked assets stay clean.`);
  return activeLayer();
}

export function updateHud() {
  const hud = $('layer-hud');
  const layer = activeLayer();
  hud.hidden = canvasIsBlank();
  hud.textContent = `${S.tool === 'move' ? '\u2725' : '\u270e'} ${layer.asset ? '\u25c6 ' : ''}${layer.name}`;
  hud.classList.toggle('asset', !!layer.asset);
  fn.renderOverlay?.();
}

// ---------------------------------------------------------------- starters
const unit = v => Math.max(0, Math.min(1, v));
const ink = (points, color, width = 3, fill = null) => ({
  color, width, fill, erase: false, points: points.map(([x, y]) => ({ x: unit(x), y: unit(y), pressure: 0.75 })),
});
const box = (x0, y0, x1, y1, color, fill = null, width = 2) => ink([[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]], color, width, fill);
const oval = (cx, cy, rx, ry, color, fill = null, width = 3, n = 48) =>
  ink(Array.from({ length: n + 1 }, (_, i) => [cx + rx / W * Math.cos(i / n * 2 * Math.PI), cy + ry / H * Math.sin(i / n * 2 * Math.PI)]), color, width, fill);
const ring = (cx, cy, r, color, fill = null, width = 3) => oval(cx, cy, r, r, color, fill, width);
const dot = (x, y, color, width = 4) => ink([[x, y]], color, width);
const land = (y, amp, waves, color, fill, width = 3, phase = 0) =>
  ink([...Array.from({ length: 41 }, (_, i) => [i / 40, y + amp * Math.sin(i / 40 * waves * 2 * Math.PI + phase)]), [1, 1], [0, 1], [0, y + amp * Math.sin(phase)]], color, width, fill);
const pine = (x, base, h, color = '#166534', fill = '#22c55e') => [
  ink([[x, base], [x, base - h * 0.25]], '#78350f', Math.max(4, h * 22)),
  ink([[x, base - h], [x - h * 0.28, base - h * 0.25], [x + h * 0.28, base - h * 0.25], [x, base - h]], color, 3, fill),
];
const sky = (top, bottom) => box(0, 0, 1, 1, bottom, top, 1);
const L = (name, strokes, props = {}) => ({ name, strokes, ...props });
const starterStars = (n, seed = 7) => Array.from({ length: n }, (_, i) => {
  const r = Math.sin((i + 1) * 12.9898 * seed) * 43758.5453;
  const r2 = Math.sin((i + 1) * 78.233 * seed) * 12345.678;
  return dot(r - Math.floor(r), (r2 - Math.floor(r2)) * 0.6, '#fef9c3', 2 + (i % 3));
});

export const STARTERS = [
  { id: 'blank', name: 'Blank', icon: '\u2b1c', kind: null, hint: 'A clean sheet.', build: () => [L('Layer 1', [])] },
  { id: 'beach', name: 'Beach', icon: '\ud83c\udfd6\ufe0f', kind: 'scene', hint: 'Sky, sun, sea, sand, and a palm.',
    build: () => [
      L('Sky', [sky('#e0f2fe', '#bae6fd'), ring(0.8, 0.2, 46, '#f59e0b', '#fde68a', 4)]),
      L('Sea', [land(0.55, 0.008, 3, '#0284c7', '#7dd3fc'), ink([[0.05, 0.62], [0.2, 0.6], [0.35, 0.62]], '#e0f2fe', 3), ink([[0.55, 0.66], [0.7, 0.64], [0.85, 0.66]], '#e0f2fe', 3)]),
      L('Sand', [land(0.76, 0.02, 1.2, '#d97706', '#fde68a', 3, 1)]),
      L('Palm', [ink([[0.16, 0.92], [0.18, 0.78], [0.21, 0.62], [0.24, 0.5]], '#78350f', 11),
        ...[-0.13, -0.08, 0.08, 0.13].map(dx => ink([[0.24, 0.5], [0.24 + dx * 0.45, 0.455], [0.24 + dx * 0.85, 0.48], [0.24 + dx, 0.545]], '#15803d', 8)),
        ink([[0.24, 0.5], [0.235, 0.43], [0.22, 0.4]], '#15803d', 7), ring(0.235, 0.515, 7, '#78350f', '#a16207', 2), ring(0.25, 0.52, 7, '#78350f', '#a16207', 2)]),
      L('Draw here', []),
    ] },
  { id: 'mountains', name: 'Mountains', icon: '\ud83c\udfd4\ufe0f', kind: 'scene', hint: 'Peaks with snow, hills, a sky.',
    build: () => [
      L('Sky', [sky('#eef2ff', '#c7d2fe')]),
      L('Mountains', [ink([[0, 0.72], [0.18, 0.36], [0.34, 0.6], [0.55, 0.2], [0.76, 0.58], [0.9, 0.4], [1, 0.52], [1, 0.8], [0, 0.8], [0, 0.72]], '#475569', 3, '#cbd5e1'),
        ink([[0.5, 0.29], [0.55, 0.2], [0.6, 0.29], [0.575, 0.27], [0.55, 0.31], [0.525, 0.27], [0.5, 0.29]], '#94a3b8', 2, '#ffffff'),
        ink([[0.15, 0.42], [0.18, 0.36], [0.21, 0.42], [0.18, 0.44], [0.15, 0.42]], '#94a3b8', 2, '#ffffff')]),
      L('Hills', [land(0.74, 0.03, 1.5, '#15803d', '#86efac'), ...pine(0.82, 0.86, 0.16), ...pine(0.9, 0.9, 0.12)]),
      L('Draw here', []),
    ] },
  { id: 'forest', name: 'Forest', icon: '\ud83c\udf32', kind: 'scene', hint: 'Layers of pines to walk through.',
    build: () => [
      L('Sky', [sky('#f0fdf4', '#dcfce7')]),
      L('Far trees', [0.05, 0.2, 0.36, 0.52, 0.68, 0.84, 0.97].flatMap((x, i) => pine(x, 0.66, 0.26 + (i % 2) * 0.05, '#4d7c0f', '#bbf7d0'))),
      L('Ground', [land(0.7, 0.015, 2, '#3f6212', '#a3e635')]),
      L('Near trees', [...pine(0.12, 0.95, 0.5), ...pine(0.88, 0.97, 0.56)]),
      L('Draw here', []),
    ] },
  { id: 'city', name: 'City at night', icon: '\ud83c\udf03', kind: 'scene', hint: 'Skyline, lit windows, a moon.',
    build: () => {
      const towers = [[0.02, 0.45, 0.14], [0.15, 0.3, 0.26], [0.28, 0.52, 0.38], [0.4, 0.22, 0.5], [0.53, 0.4, 0.64], [0.67, 0.28, 0.78], [0.8, 0.48, 0.9], [0.91, 0.36, 0.99]];
      const windows = towers.flatMap(([x0, top, x1], t) => Array.from({ length: 6 }, (_, i) => {
        const col = i % 2, row = Math.floor(i / 2);
        const wx = x0 + (x1 - x0) * (0.22 + col * 0.38), wy = top + 0.06 + row * 0.09;
        return (t + i) % 3 ? box(wx, wy, wx + (x1 - x0) * 0.2, wy + 0.04, '#facc15', '#fde047', 1) : null;
      }).filter(Boolean));
      return [
        L('Night sky', [sky('#1e1b4b', '#312e81'), ...starterStars(26), ring(0.86, 0.14, 34, '#fde68a', '#fef3c7', 3)]),
        L('Skyline', [...towers.map(([x0, top, x1]) => box(x0, top, x1, 0.86, '#0f172a', '#334155', 2)), box(0, 0.86, 1, 1, '#0f172a', '#1e293b', 2)]),
        L('Windows', windows),
        L('Draw here', []),
      ];
    } },
  { id: 'space', name: 'Outer space', icon: '\ud83e\ude90', kind: 'scene', hint: 'Stars, a ringed planet, a moon.',
    build: () => [
      L('Space', [sky('#020617', '#0f172a'), ...starterStars(40, 3)]),
      L('Planet', [ring(0.7, 0.45, 110, '#7c3aed', '#a78bfa', 4), oval(0.7, 0.45, 190, 34, '#f59e0b', null, 6), ring(0.2, 0.22, 28, '#94a3b8', '#e2e8f0', 3)]),
      L('Draw here', []),
    ] },
  { id: 'character', name: 'Character sheet', icon: '\ud83e\uddcd', kind: 'asset', hint: 'Proportion guides: 5 heads tall. Hide them when done.',
    build: () => {
      const blue = '#4f8fe6';
      const marks = [0.06, 0.24, 0.42, 0.6, 0.78, 0.94].map(y => ink([[0.36, y], [0.64, y]], blue, 2));
      return [
        L('Guides', [ring(0.5, 0.15, 58, blue, null, 2), ink([[0.5, 0.04], [0.5, 0.96]], blue, 2), ...marks,
          ink([[0.38, 0.3], [0.62, 0.3]], blue, 3), ink([[0.42, 0.52], [0.58, 0.52]], blue, 3), oval(0.5, 0.95, 120, 14, blue, null, 2)], { opacity: 0.55 }),
        L('Draw here', []),
      ];
    } },
];

export const previewCache = new Map();
export function starterPreview(starter) {
  return frameImage(starter.build().map(layer => ({ visible: true, opacity: 1, ...layer })), 160);
}

function starterButton(starter, big = false) {
  const button = el('button', `starter${big ? ' big' : ''}`);
  button.type = 'button';
  button.dataset.tip = `${starter.name}|${starter.hint}`;
  const thumb = el('span', 'starter-thumb');
  if (!previewCache.has(starter.id)) previewCache.set(starter.id, starterPreview(starter).toDataURL());
  const image = el('img');
  image.src = previewCache.get(starter.id);
  image.alt = '';
  thumb.append(image);
  const label = el('span', 'starter-name', `${starter.icon} ${starter.name}`);
  button.append(thumb, label);
  if (big) button.append(el('span', 'starter-hint', starter.hint));
  button.addEventListener('click', () => useStarter(starter));
  return button;
}

export function useStarter(starter) {
  const dirty = S.revision !== S.savedRevision && S.revision !== S.starterRevision && !canvasIsBlank();
  if (dirty && !confirm('Start over from this starter? Unsaved changes will be lost.')) return;
  if ($('starters-sheet').open) $('starters-sheet').close();
  const stack = starter.build().map(layer => newLayer(layer.name, {
    strokes: layer.strokes.map(stroke => ({ ...stroke, points: stroke.points.slice(), kit: true, seq: 0 })),
    opacity: layer.opacity ?? 1,
    visible: layer.visible ?? true,
  }));
  if (starter.kind === 'scene') $('asset-type').value = 'environment';
  fn.loadCanvas?.(stack, {
    note: starter.id === 'blank' ? 'A clean sheet. Draw anything, or \ud83d\udca1 Spark an idea.'
      : `${starter.icon} ${starter.name}: ${plural(stack.length, 'layer')} you can edit. Draw on "Draw here", or \u25c6 Place an asset. Starter strokes stay marked as kit, never as your hand.`,
  });
  if (starter.id === 'blank') { S.savedRevision = S.revision; }
  else logEvent('artist', 'Started from', `the ${starter.name} starter`);
  S.starterRevision = S.revision;
  S.startersDismissed = false;
  renderStarters();
}

export function renderStarters() {
  const show = canvasIsBlank() && !S.startersDismissed && !S.sparks.length && S.tool !== 'place';
  $('starter-strip').classList.toggle('show', show);
  $('starter-strip').setAttribute('aria-hidden', String(!show));
  $('starter-strip').inert = !show;
}
fn.renderStarters = renderStarters;

export function buildStarters() {
  $('starter-list').replaceChildren(...STARTERS.filter(s => s.kind === 'scene').map(s => starterButton(s)));
  $('starters-grid').replaceChildren(...STARTERS.map(s => starterButton(s, true)));
}

// ---------------------------------------------------------------- on-device draft persistence
export const DRAFT_KEY = 'current';
export function draftStore(mode, act) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(STORE, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('drafts');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('drafts', mode);
      const request = act(tx.objectStore('drafts'));
      tx.oncomplete = () => { open.result.close(); resolve(request.result); };
      tx.onerror = () => { open.result.close(); reject(tx.error); };
    };
  });
}

const lastUser = () => { try { return localStorage.getItem(`${STORE}.lastUser`); } catch { return null; } };

export async function keepDraft() {
  if (!S.draftChecked || !window.indexedDB || S.pointer !== null) return;
  const at = S.revision;
  try {
    if (at === S.savedRevision || !hasInk()) {
      await draftStore('readwrite', store => store.delete(DRAFT_KEY));
    } else {
      await draftStore('readwrite', store => store.put({
        v: 2, at: Date.now(), owner: S.account?.user?.id || lastUser(),
        title: $('title').value, description: $('description').value, layers: S.layers.map(({ name, visible, opacity, strokes, asset, raster }) => ({
          name, visible, opacity, strokes, ...(asset ? { asset } : {}), ...(raster ? { raster } : {}),
        })),
      }, DRAFT_KEY));
    }
    S.draftRevision = at;
  } catch { /* private mode or storage full */ }
}

export async function restoreDraft() {
  if (S.draftChecked || !window.indexedDB) return;
  S.draftChecked = true;
  let draft = null;
  try { draft = await draftStore('readonly', store => store.get(DRAFT_KEY)); } catch { return; }
  const me = S.account?.user?.id || lastUser();
  if (!draft?.layers?.length || (draft.owner && me && draft.owner !== me) || hasInk()) return;
  S.layers = draft.layers.map(layer => newLayer(layer.name, {
    visible: layer.visible, opacity: layer.opacity, asset: layer.asset || null,
    strokes: (layer.strokes || []).filter(stroke => !stroke.code),
  }));
  S.activeId = S.layers[S.layers.length - 1].id;
  $('title').value = draft.title || '';
  $('description').value = draft.description || '';
  resyncSeq();
  S.revision++;
  S.draftRevision = S.revision;
  recount();
  rebuildAll();
  fn.renderSaveKind?.();
  fn.setView?.('studio');
  const minutes = Math.round((Date.now() - draft.at) / 60000);
  message('drawing-status', `\u21ba Picked up where you left off (${minutes < 1 ? 'moments' : minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`} ago), kept on this device.`, false,
    [{ label: '\u2190 Your assets', tip: 'Your assets|Start something new. This drawing stays on this device until you replace it.', run: () => fn.setView?.('home') }]);
}
fn.restoreDraft = restoreDraft;

// ---------------------------------------------------------------- Fill shapes & recolor stroke sections
function hitStrokePoint(layer, point, radiusPx = 14) {
  const px = point.x * W, py = point.y * H;
  let best = null;
  for (let si = layer.strokes.length - 1; si >= 0; si--) {
    const stroke = layer.strokes[si];
    if (stroke.erase || !stroke.points.length) continue;
    const hitR = Math.max(radiusPx, stroke.width * 0.75 + 8);
    for (let pi = 0; pi < stroke.points.length; pi++) {
      const p = stroke.points[pi];
      const d = Math.hypot(p.x * W - px, p.y * H - py);
      if (d <= hitR && (!best || d < best.d)) best = { stroke, idx: pi, d };
    }
  }
  return best;
}

function isClosedStroke(stroke) {
  const pts = stroke.points;
  if (pts.length < 4) return false;
  if (stroke.fill) return true;
  const a = pts[0], b = pts[pts.length - 1];
  return Math.hypot((a.x - b.x) * W, (a.y - b.y) * H) <= Math.max(24, stroke.width * 2);
}

function pointInPoly(pts, x, y) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x, yi = pts[i].y, xj = pts[j].x, yj = pts[j].y;
    const hit = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-9) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

function applyFillSession(session) {
  const { layer, color, touched, moved, before } = session;
  if (!touched.size) return false;
  pushUndo(before);
  if (!moved && touched.size === 1) {
    const [stroke] = touched.keys();
    stroke.color = color;
    logEvent('artist', 'Recolored', layer.name);
    fn.flashTray?.('Line recolored. Drag across part of a line to tint just one section.');
  } else {
    const nextStrokes = [];
    let sections = 0;
    for (const stroke of layer.strokes) {
      const range = touched.get(stroke);
      if (!range || stroke.erase || stroke.points.length < 2) { nextStrokes.push(stroke); continue; }
      const lo = Math.max(0, Math.min(range.min, range.max));
      const hi = Math.min(stroke.points.length - 1, Math.max(range.min, range.max));
      if (lo === 0 && hi === stroke.points.length - 1) {
        nextStrokes.push({ ...stroke, color });
        sections++;
        continue;
      }
      if (lo > 0) nextStrokes.push({ ...stroke, points: stroke.points.slice(0, lo + 1) });
      nextStrokes.push({ ...stroke, color, seq: nextSeq(), points: stroke.points.slice(lo, hi + 1) });
      if (hi < stroke.points.length - 1) nextStrokes.push({ ...stroke, seq: nextSeq(), points: stroke.points.slice(hi) });
      sections++;
    }
    if (nextStrokes.length <= MAX_STROKES) layer.strokes = nextStrokes;
    logEvent('artist', 'Tinted section', `${plural(sections, 'line')} on ${layer.name}`);
    fn.flashTray?.('Section recolored!');
  }
  recount();
  renderLayer(layer);
  composite();
  renderLayersPanel();
  return true;
}

// ---------------------------------------------------------------- Photo to B&W Pencil Sketch layer
let psImage = null;
let psName = 'Photo sketch';
let psMode = 'filter';
let psMask = null; // { mask, mw, mh, highlight, origCanvas }

function photoSourceCanvas(img) {
  const maxSide = 960;
  const k = Math.min(1, maxSide / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.max(24, Math.round(img.width * k));
  c.height = Math.max(24, Math.round(img.height * k));
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

function clientPencilCanvas(imgOrCanvas, strength = 1.0) {
  const src = imgOrCanvas instanceof HTMLCanvasElement ? imgOrCanvas : photoSourceCanvas(imgOrCanvas);
  const w = src.width, h = src.height;
  const srcData = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;

  const grayCanvas = document.createElement('canvas');
  grayCanvas.width = w; grayCanvas.height = h;
  const gg = grayCanvas.getContext('2d');
  const gImg = gg.createImageData(w, h);
  const gray = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const l = 0.299 * srcData[i * 4] + 0.587 * srcData[i * 4 + 1] + 0.114 * srcData[i * 4 + 2];
    gray[i] = l;
    const inv = 255 - l;
    gImg.data[i * 4] = gImg.data[i * 4 + 1] = gImg.data[i * 4 + 2] = inv;
    gImg.data[i * 4 + 3] = 255;
  }
  gg.putImageData(gImg, 0, 0);

  const blurCanvas = document.createElement('canvas');
  blurCanvas.width = w; blurCanvas.height = h;
  const bg = blurCanvas.getContext('2d');
  const radius = Math.max(5, Math.round(Math.min(w, h) * 0.022));
  bg.filter = `blur(${radius}px)`;
  bg.drawImage(grayCanvas, 0, 0);
  const blurData = bg.getImageData(0, 0, w, h).data;

  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const og = out.getContext('2d');
  const oImg = og.createImageData(w, h);
  const exp = 0.72 / Math.max(0.4, strength);
  const boost = 1.15 * strength;
  for (let i = 0; i < w * h; i++) {
    const dodge = Math.min(255, (gray[i] * 255) / Math.max(1, 255 - blurData[i * 4]));
    let d = Math.max(0, Math.min(1, (250 - dodge) / 250));
    d = d < 0.045 ? 0 : Math.min(1, Math.pow(d, exp) * boost);
    oImg.data[i * 4] = 24;
    oImg.data[i * 4 + 1] = 34;
    oImg.data[i * 4 + 2] = 30;
    oImg.data[i * 4 + 3] = Math.round(d * 255);
  }
  og.putImageData(oImg, 0, 0);
  return out;
}

function renderPhotoSketchPreview() {
  if (!psImage) return;
  const strength = Number($('ps-strength').value);
  $('ps-strength-val').value = strength.toFixed(1);
  const rendered = clientPencilCanvas(psImage, strength);
  const preview = $('ps-preview');
  preview.width = rendered.width;
  preview.height = rendered.height;
  const pg = preview.getContext('2d');
  pg.clearRect(0, 0, preview.width, preview.height);
  pg.drawImage(rendered, 0, 0);
  if (psMask?.highlight) {
    pg.drawImage(psMask.highlight, 0, 0, preview.width, preview.height);
  }
  $('ps-cutout-btn').hidden = !psMask;
  $('ps-clear-sel').hidden = !psMask;
  $('ps-add').textContent = psMask ? 'Add selected as pencil layer' : 'Add as pencil layer';
}

function photoDataUrl(imgOrCanvas) {
  if (imgOrCanvas instanceof HTMLCanvasElement) return imgOrCanvas.toDataURL('image/png');
  const k = Math.min(1, 1024 / Math.max(imgOrCanvas.width, imgOrCanvas.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(imgOrCanvas.width * k));
  c.height = Math.max(1, Math.round(imgOrCanvas.height * k));
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(imgOrCanvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.88);
}

function openPhotoSketchFile(file) {
  if (!file) return;
  psName = file.name.replace(/\.\w+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 32) || 'Photo sketch';
  psMode = 'filter';
  psMask = null;
  $('ps-filter-btn').setAttribute('aria-pressed', 'true');
  $('ps-ai-btn').setAttribute('aria-pressed', 'false');
  $('ps-strength').value = '1.0';
  message('ps-status', 'Live B&W graphite preview. Tap any object to isolate it, or add the whole photo.');
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    psImage = img;
    renderPhotoSketchPreview();
    if (!$('photo-sketch-sheet').open) $('photo-sketch-sheet').showModal();
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    message('drawing-status', 'Could not read that picture. Try a PNG, JPEG, or WebP.', true);
  };
  img.src = url;
}

// ---------------------------------------------------------------- bind canvas UI events
export function initCanvas() {
  $('layer-add').addEventListener('click', () => {
    if (S.layers.length >= MAX_LAYERS) return;
    pushUndo();
    const used = new Set(S.layers.map(layer => layer.name));
    let n = S.layers.length + 1;
    while (used.has(`Layer ${n}`)) n++;
    const at = S.layers.indexOf(activeLayer()) + 1;
    const layer = newLayer(`Layer ${n}`);
    S.layers.splice(at, 0, layer);
    S.activeId = layer.id;
    rebuildAll();
  });
  $('layer-delete').addEventListener('click', () => {
    if (S.layers.length === 1) return;
    pushUndo();
    const index = S.layers.indexOf(activeLayer());
    const [removed] = S.layers.splice(index, 1);
    S.activeId = S.layers[Math.max(0, Math.min(index - 1, S.layers.length - 1))].id;
    recount();
    rebuildAll();
    message('drawing-status', `Deleted "${removed.name}". Undo brings it back.`);
  });
  $('layer-up').addEventListener('click', () => moveLayer(1));
  $('layer-down').addEventListener('click', () => moveLayer(-1));
  $('layer-opacity').addEventListener('input', event => {
    S.opacityBefore ??= snapshot();
    activeLayer().opacity = Number(event.target.value) / 100;
    $('layer-opacity-value').value = `${event.target.value}%`;
    scheduleComposite();
  });
  for (const type of ['change', 'pointerup', 'blur']) $('layer-opacity').addEventListener(type, endOpacityEdit);
  $('layer-copy').addEventListener('click', duplicateLayer);
  $('layer-brush').addEventListener('click', () => { const layer = activeLayer(); useAsBrush(layer.name, layer.strokes); });

  canvas.addEventListener('pointerdown', event => {
    if (busy() || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    if (event.pointerType === 'pen' && !S.penSeen) {
      S.penSeen = true;
      fn.flashTray?.('\u270f\ufe0f Pencil detected: your palm and fingers won\'t draw. Pressure works.');
    }
    if (S.penSeen && event.pointerType === 'touch') return;
    if ($('starter-strip').classList.contains('show')) { S.startersDismissed = true; renderStarters(); }
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) document.activeElement.blur();
    const point = normPoint(event);
    if (S.tool === 'place' && S.placing) {
      S.pointer = event.pointerId;
      canvas.setPointerCapture(S.pointer);
      S.placeDraft = { x0: point.x, y0: point.y, x1: point.x, y1: point.y };
      fn.renderOverlay?.();
      return;
    }
    if (S.tool === 'magic') {
      runMagicSelect(point);
      return;
    }
    if (S.tool === 'move') {
      const selected = activeLayer();
      const scaling = selected.visible && onHandle(selected, point);
      const target = scaling ? selected : pickLayer(point);
      if (!target) {
        fn.flashTray?.('\u2725 Tap something you drew or placed to grab it. Scenery stays put (pick it in Layers to move it).');
        return;
      }
      S.activeId = target.id;
      renderLayersPanel();
      const b = layerBounds(target);
      S.pointer = event.pointerId;
      canvas.setPointerCapture(S.pointer);
      S.moving = {
        layer: target, start: point, original: target.strokes, raster: target.raster,
        mode: scaling ? 'scale' : 'move',
        bounds: { x0: b.x / W, y0: b.y / H, x1: (b.x + b.w) / W, y1: (b.y + b.h) / H },
        center: { x: b.x + b.w / 2, y: b.y + b.h / 2 }, before: snapshot(), changed: false,
      };
      return;
    }
    if (S.tool === 'stamp' && S.stamp) {
      const layer = inkTarget();
      if (!canDrawOn(layer)) return;
      S.pointer = event.pointerId;
      canvas.setPointerCapture(S.pointer);
      pushUndo();
      S.stamping = { layer, last: point, count: 0 };
      S.stampHover = null;
      placeStamp(point, false);
      return;
    }
    if (S.tool === 'fill') {
      const layer = activeLayer();
      if (!canDrawOn(layer)) return;
      const color = $('ink').value;
      const hit = hitStrokePoint(layer, point, 12);
      if (hit) {
        S.pointer = event.pointerId;
        canvas.setPointerCapture(S.pointer);
        S.filling = { mode: 'stroke', layer, color, touched: new Map([[hit.stroke, { min: hit.idx, max: hit.idx }]]), before: snapshot(), moved: false, start: point };
        return;
      }
      const closed = [...layer.strokes].reverse().find(s => !s.erase && isClosedStroke(s) && pointInPoly(s.points, point.x, point.y));
      if (closed) {
        pushUndo();
        closed.fill = closed.fill === color ? null : color;
        renderLayer(layer);
        composite();
        renderLayersPanel();
        logEvent('artist', closed.fill ? 'Filled shape' : 'Cleared fill', layer.name);
      } else {
        fn.flashTray?.('Tap inside a closed shape to fill it, or tap/drag along a line to color it.');
      }
      return;
    }
    const layer = S.tool === 'eraser' ? activeLayer() : inkTarget();
    if (!canDrawOn(layer)) return;
    S.pointer = event.pointerId;
    canvas.setPointerCapture(S.pointer);
    if (SHAPES.has(S.tool)) {
      S.shapeDraft = { tool: S.tool, start: point, end: point, shift: event.shiftKey, t0: performance.now() };
      fn.renderOverlay?.();
      return;
    }
    pushUndo();
    S.handStrokes++;
    const snapTail = S.tool === 'pen' && S.chainColor && S.chainTail && S.chainTail.layerId === layer.id
      && Math.hypot((point.x - S.chainTail.x) * W, (point.y - S.chainTail.y) * H) <= 28;
    S.active = {
      color: S.tool === 'eraser' ? '#000000' : $('ink').value,
      width: Number($('width').value), points: [], erase: S.tool === 'eraser', fill: null, seq: nextSeq(),
    };
    S.activeStart = performance.now();
    S.activeStrokeLayer = layer;
    layer.strokes.push(S.active);
    S.inkState = null;
    if (snapTail) {
      const join = { x: S.chainTail.x, y: S.chainTail.y, pressure: S.chainTail.pressure };
      S.inkState = { pen: event.pointerType === 'pen', stab: join, base: join.pressure, from: join, ctrl: null, n: 1 };
      pushInk(join);
    }
    appendPoint(event);
  });

  canvas.addEventListener('pointermove', event => {
    if (event.pointerId !== S.pointer) return;
    if (S.moving) {
      const point = normPoint(event);
      if (!S.moving.changed) {
        if (Math.hypot((point.x - S.moving.start.x) * W, (point.y - S.moving.start.y) * H) < 2) return;
        pushUndo(S.moving.before);
        S.moving.changed = true;
      }
      if (S.moving.mode === 'scale') {
        const { center } = S.moving;
        const from = Math.hypot(S.moving.start.x * W - center.x, S.moving.start.y * H - center.y) || 1;
        const k = Math.max(0.15, Math.min(6, Math.hypot(point.x * W - center.x, point.y * H - center.y) / from));
        S.moving.layer.strokes = scaledStrokes(S.moving.original, center, k);
        const r = S.moving.raster;
        if (r) S.moving.layer.raster = { ...r, x: (center.x + (r.x * W - center.x) * k) / W, y: (center.y + (r.y * H - center.y) * k) / H, w: r.w * k, h: r.h * k };
        S.moving.k = k;
      } else {
        const { bounds } = S.moving;
        const dx = Math.max(-bounds.x0, Math.min(1 - bounds.x1, point.x - S.moving.start.x));
        const dy = Math.max(-bounds.y0, Math.min(1 - bounds.y1, point.y - S.moving.start.y));
        S.moving.layer.strokes = S.moving.original.map(stroke => ({
          ...stroke, points: stroke.points.map(p => ({ ...p, x: p.x + dx, y: p.y + dy })),
        }));
        if (S.moving.raster) S.moving.layer.raster = { ...S.moving.raster, x: S.moving.raster.x + dx, y: S.moving.raster.y + dy };
        S.moving.dx = dx;
        S.moving.dy = dy;
      }
      renderLayer(S.moving.layer);
      scheduleComposite();
      fn.renderOverlay?.();
    } else if (S.placeDraft) {
      const point = normPoint(event);
      S.placeDraft.x1 = point.x;
      S.placeDraft.y1 = point.y;
      fn.renderOverlay?.();
    } else if (S.shapeDraft) {
      S.shapeDraft.end = normPoint(event);
      S.shapeDraft.shift = event.shiftKey;
      fn.renderOverlay?.();
    } else if (S.stamping) {
      const point = normPoint(event);
      if (Math.hypot((point.x - S.stamping.last.x) * W, (point.y - S.stamping.last.y) * H) >= Math.max(12, stampSize() * 0.8)) {
        S.stamping.last = point;
        placeStamp(point, true);
      }
    } else if (S.filling) {
      const point = normPoint(event);
      if (Math.hypot((point.x - S.filling.start.x) * W, (point.y - S.filling.start.y) * H) >= 5) S.filling.moved = true;
      const hit = hitStrokePoint(S.filling.layer, point, 16);
      if (hit) {
        const entry = S.filling.touched.get(hit.stroke);
        if (entry) { entry.min = Math.min(entry.min, hit.idx); entry.max = Math.max(entry.max, hit.idx); }
        else S.filling.touched.set(hit.stroke, { min: hit.idx, max: hit.idx });
      }
    } else if (S.active) {
      const samples = event.getCoalescedEvents?.();
      for (const sample of samples?.length ? samples : [event]) appendPoint(sample);
    }
  });

  function finish(event) {
    if (event.pointerId !== S.pointer) return;
    S.pointer = null;
    if (S.moving) {
      const { layer, mode, changed } = S.moving;
      S.moving = null;
      if (changed) {
        recount();
        logEvent('artist', mode === 'scale' ? 'Resized' : 'Moved', layer.name);
      }
      renderLayersPanel();
    } else if (S.placeDraft) {
      const box = placementBox(S.placeDraft);
      S.placeDraft = null;
      fn.renderOverlay?.();
      placeAsset(box);
    } else if (S.shapeDraft) {
      const stroke = shapeStroke(S.shapeDraft);
      const started = S.shapeDraft.t0;
      S.shapeDraft = null;
      fn.renderOverlay?.();
      if (stroke) stroke.ms = Math.round(performance.now() - started);
      if (stroke && commitStrokes([stroke])) S.handStrokes++;
    } else if (S.stamping) {
      const { count } = S.stamping;
      S.stamping = null;
      if (count) logEvent('artist', 'Stamped', `${count} \u00d7 ${S.stamp.name}`);
      renderLayersPanel();
    } else if (S.filling) {
      const session = S.filling;
      S.filling = null;
      applyFillSession(session);
    } else if (S.active) {
      endInk();
      S.active.ms = Math.min(3_600_000, Math.round(performance.now() - S.activeStart));
      const finishedLayer = S.activeStrokeLayer;
      const pts = S.active.points;
      if (S.tool === 'pen' && S.chainColor && pts.length) {
        const tail = pts[pts.length - 1];
        S.chainTail = { x: tail.x, y: tail.y, pressure: tail.pressure ?? 0.6, layerId: finishedLayer.id };
        setInk(nextSwatchColor());
      } else {
        S.chainTail = null;
      }
      S.active = null;
      S.activeStrokeLayer = null;
      renderLayersPanel();
      fn.renderOverlay?.();
    }
  }
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', event => {
    if (event.pointerId === S.pointer && (S.shapeDraft || S.placeDraft)) {
      S.placeDraft = null;
      S.shapeDraft = null;
      fn.renderOverlay?.();
    }
    finish(event);
  });
  canvas.addEventListener('lostpointercapture', finish);

  const touches = new Map();
  let gesture = null;
  function callOff() {
    if (S.pointer !== null && canvas.hasPointerCapture(S.pointer)) canvas.releasePointerCapture(S.pointer);
    const started = S.active || S.stamping || S.moving?.changed;
    if (S.active) S.handStrokes = Math.max(0, S.handStrokes - 1);
    S.pointer = null;
    S.active = null;
    S.activeStrokeLayer = null;
    S.inkState = null;
    S.stamping = null;
    S.filling = null;
    S.moving = null;
    S.shapeDraft = null;
    S.placeDraft = null;
    if (started && S.undoStack.length) {
      restore(S.undoStack.pop());
      S.redoStack.splice(0, S.redoStack.length, ...S.redoBackup);
      updateControls();
    } else fn.renderOverlay?.();
  }
  canvas.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch') return;
    touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (touches.size < 2) return;
    if (!gesture) { gesture = { fingers: touches.size, t0: performance.now(), moved: false }; callOff(); }
    else gesture.fingers = Math.max(gesture.fingers, touches.size);
  });
  canvas.addEventListener('pointermove', event => {
    const start = touches.get(event.pointerId);
    if (gesture && start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 14) gesture.moved = true;
  });
  const touchUp = event => {
    if (!touches.delete(event.pointerId) || !gesture || touches.size) return;
    const tap = !gesture.moved && performance.now() - gesture.t0 < 400;
    if (tap && gesture.fingers === 2 && S.undoStack.length) { undo(); fn.flashTray?.('\u21b6 Undo \u00b7 two-finger tap'); }
    else if (tap && gesture.fingers >= 3 && S.redoStack.length) { redo(); fn.flashTray?.('\u21b7 Redo \u00b7 three-finger tap'); }
    gesture = null;
  };
  canvas.addEventListener('pointerup', touchUp);
  canvas.addEventListener('pointercancel', touchUp);

  const brushCursor = $('brush-cursor');
  function placeBrushCursor(x, y) {
    const rect = canvas.getBoundingClientRect();
    const frame = $('canvas-frame').getBoundingClientRect();
    const size = Math.max(4, Number($('width').value) * rect.width / W);
    brushCursor.style.setProperty('--size', `${size}px`);
    brushCursor.style.setProperty('--ink', S.tool === 'eraser' ? '#64748b' : $('ink').value);
    brushCursor.style.transform = `translate(${x - frame.left - size / 2}px, ${y - frame.top - size / 2}px)`;
  }
  const inkTool = () => S.tool === 'pen' || S.tool === 'eraser';
  function showBrush(on) {
    brushCursor.hidden = !on;
    $('canvas-frame').classList.toggle('brushing', on);
  }
  canvas.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch' || !inkTool()) { showBrush(false); return; }
    showBrush(true);
    brushCursor.classList.toggle('erasing', S.tool === 'eraser');
    placeBrushCursor(event.clientX, event.clientY);
  });
  canvas.addEventListener('pointerleave', () => showBrush(false));

  let sizePreview = null;
  $('width').addEventListener('input', () => {
    if (!inkTool()) return;
    const rect = canvas.getBoundingClientRect();
    showBrush(true);
    brushCursor.classList.add('preview');
    placeBrushCursor(rect.left + rect.width / 2, rect.top + rect.height / 2);
    clearTimeout(sizePreview);
    sizePreview = setTimeout(() => { showBrush(false); brushCursor.classList.remove('preview'); }, 700);
  });

  canvas.addEventListener('pointermove', event => {
    if (S.tool !== 'stamp' || !S.stamp || S.pointer !== null || event.pointerType === 'touch') return;
    S.stampHover = normPoint(event);
    fn.renderOverlay?.();
  });
  canvas.addEventListener('pointerleave', () => { if (S.stampHover) { S.stampHover = null; fn.renderOverlay?.(); } });

  drawStampIcon($('stamp-icon'), kitStamp(KIT[0]));
  $('kit-close').addEventListener('click', closeKit);
  $('kit').addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); closeKit(); } });

  canvas.addEventListener('pointerdown', () => { if (S.pointer !== null) document.body.classList.add('inking'); });
  for (const type of ['pointerup', 'pointercancel']) addEventListener(type, () => document.body.classList.remove('inking'));

  document.querySelectorAll('.tool[data-tool]').forEach(button => button.addEventListener('click', () => {
    if (button.dataset.tool === 'stamp') { toggleKit(); return; }
    setTool(button.dataset.tool);
  }));
  $('width').addEventListener('input', () => setWidth(Number($('width').value)));
  for (const id of ['title', 'description']) $(id).addEventListener('input', () => { S.revision++; });
  $('undo').addEventListener('click', undo);
  $('redo').addEventListener('click', redo);
  $('clear').addEventListener('click', () => clearCanvas());
  $('download').addEventListener('click', () => {
    const exported = document.createElement('canvas');
    exported.width = W;
    exported.height = H;
    paintArtwork(exported.getContext('2d'));
    exported.toBlob(blob => {
      if (!blob) { message('drawing-status', 'PNG export failed. Please try again.', true); return; }
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${($('title').value.trim() || 'underdraw').replace(/[^\w-]+/g, '-').toLowerCase()}.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }, 'image/png');
  });
  window.addEventListener('beforeunload', event => {
    if (S.revision !== S.savedRevision && S.revision !== S.draftRevision) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  document.addEventListener('fullscreenchange', () => requestAnimationFrame(fitFocus));
  $('focus-toggle').addEventListener('click', () => setFocus(!document.body.classList.contains('focus-mode')));
  addEventListener('resize', () => { requestAnimationFrame(fitFocus); syncDrawerScrim(); });

  document.querySelectorAll('#swatches .ink-dot').forEach(dot => dot.addEventListener('click', () => {
    setInk(dot.dataset.color);
    if (S.tool !== 'pen' && S.tool !== 'stamp' && S.tool !== 'fill' && !SHAPES.has(S.tool)) setTool('pen');
  }));
  $('ink').addEventListener('input', () => setInk($('ink').value));
  $('chain-ink').addEventListener('click', () => setChainColor(!S.chainColor));
  $('layers-toggle').addEventListener('click', () => setLayersOpen(!$('layers-panel').classList.contains('open')));
  $('layers-close').addEventListener('click', () => setLayersOpen(false));
  $('drawer-scrim').addEventListener('click', () => {
    setLayersOpen(false);
    closeKit();
    fn.closeSpark?.();
    fn.closeRefCard?.();
    fn.closeRefinePick?.();
    fn.closeMoment?.();
  });

  // Touch swipe-right on mobile Layers drawer
  let layerSwipe = null;
  $('layers-panel').addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse' || window.innerWidth >= 1024) return;
    layerSwipe = { x: event.clientX, y: event.clientY, dx: 0, locked: false };
  });
  $('layers-panel').addEventListener('pointermove', event => {
    if (!layerSwipe) return;
    const dx = event.clientX - layerSwipe.x, dy = event.clientY - layerSwipe.y;
    if (!layerSwipe.locked && Math.abs(dy) > Math.abs(dx)) { layerSwipe = null; return; }
    if (Math.abs(dx) > 8) layerSwipe.locked = true;
    layerSwipe.dx = Math.max(0, dx);
    if (layerSwipe.locked) $('layers-panel').style.transform = `translateX(${layerSwipe.dx}px)`;
  });
  const endLayerSwipe = () => {
    if (!layerSwipe) return;
    const close = layerSwipe.dx > 80;
    $('layers-panel').style.transition = 'transform .22s ease';
    $('layers-panel').style.transform = close ? 'translateX(105%)' : '';
    setTimeout(() => {
      $('layers-panel').style.transition = '';
      $('layers-panel').style.transform = '';
      if (close) setLayersOpen(false);
    }, 220);
    layerSwipe = null;
  };
  $('layers-panel').addEventListener('pointerup', endLayerSwipe);
  $('layers-panel').addEventListener('pointercancel', endLayerSwipe);

  // Touch swipe-down on mobile floating bottom sheets
  for (const [sheetId, closeFn] of [['kit', closeKit]]) {
    let sheetSwipe = null;
    $(sheetId).addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse' || window.innerWidth >= 1024) return;
      if (event.target.closest('input, button, select, textarea')) return;
      sheetSwipe = { y: event.clientY, dy: 0 };
    });
    $(sheetId).addEventListener('pointermove', event => {
      if (!sheetSwipe) return;
      sheetSwipe.dy = Math.max(0, event.clientY - sheetSwipe.y);
      if (sheetSwipe.dy > 8) $(sheetId).style.transform = `translateY(${sheetSwipe.dy}px)`;
    });
    const endSheetSwipe = () => {
      if (!sheetSwipe) return;
      const close = sheetSwipe.dy > 85;
      $(sheetId).style.transform = '';
      if (close) closeFn();
      sheetSwipe = null;
    };
    $(sheetId).addEventListener('pointerup', endSheetSwipe);
    $(sheetId).addEventListener('pointercancel', endSheetSwipe);
  }

  // Photo to B&W Pencil Sketch layer sheet
  $('photo-sketch-open').addEventListener('click', () => $('sketch-photo-file').click());
  $('sketch-photo-file').addEventListener('change', () => {
    const file = $('sketch-photo-file').files[0];
    $('sketch-photo-file').value = '';
    if (file) openPhotoSketchFile(file);
  });
  $('ps-other').addEventListener('click', () => $('sketch-photo-file').click());
  $('ps-close').addEventListener('click', () => $('photo-sketch-sheet').close());
  $('photo-sketch-sheet').addEventListener('click', e => { if (e.target === $('photo-sketch-sheet')) $('photo-sketch-sheet').close(); });
  $('ps-strength').addEventListener('input', renderPhotoSketchPreview);
  $('ps-filter-btn').addEventListener('click', () => {
    psMode = 'filter';
    $('ps-filter-btn').setAttribute('aria-pressed', 'true');
    $('ps-ai-btn').setAttribute('aria-pressed', 'false');
    renderPhotoSketchPreview();
    message('ps-status', 'Instant graphite filter ready.');
  });
  $('ps-ai-btn').addEventListener('click', () => {
    if (S.offline) { message('ps-status', 'AI pencil sketch needs an internet connection. Instant filter works offline!', true); return; }
    psMode = 'ai';
    $('ps-filter-btn').setAttribute('aria-pressed', 'false');
    $('ps-ai-btn').setAttribute('aria-pressed', 'true');
    message('ps-status', 'AI will draw a clean black & white pencil sketch from this photo when you add it.');
  });
  $('ps-preview').addEventListener('click', async event => {
    if (!psImage) return;
    const rect = $('ps-preview').getBoundingClientRect();
    const nx = Math.max(0.001, Math.min(0.999, (event.clientX - rect.left) / rect.width));
    const ny = Math.max(0.001, Math.min(0.999, (event.clientY - rect.top) / rect.height));
    message('ps-status', '\u2726 Running MagicTouch segmentation\u2026');
    try {
      const origCanvas = photoSourceCanvas(psImage);
      const { mask, width: mw, height: mh } = await segmentAtPoint(origCanvas, nx, ny);
      const { canvas: highlight, count } = buildMaskHighlight(mask, mw, mh, origCanvas.width, origCanvas.height);
      if (!count) { message('ps-status', 'No object isolated there. Tap directly on a subject.'); return; }
      psMask = { mask, mw, mh, highlight, origCanvas };
      renderPhotoSketchPreview();
      message('ps-status', '\u2726 Subject isolated! Add it as a pencil sketch layer or lift the color cutout.');
    } catch (error) {
      message('ps-status', error.message, true);
    }
  });
  $('ps-clear-sel').addEventListener('click', () => {
    psMask = null;
    renderPhotoSketchPreview();
    message('ps-status', 'Selection cleared \u2014 showing the whole photo.');
  });
  $('ps-cutout-btn').addEventListener('click', async () => {
    if (!psMask || S.layers.length >= MAX_LAYERS) return;
    const cutout = extractCutoutCanvas(psMask.origCanvas, psMask.mask, psMask.mw, psMask.mh);
    if (!cutout) { message('ps-status', 'Cutout was empty.', true); return; }
    $('ps-cutout-btn').disabled = true;
    message('ps-status', '\u2726 Lifting color cutout onto its own layer\u2026');
    try {
      const rasterId = await persistCutoutRaster(cutout.canvas);
      const fit = Math.min(W / psMask.origCanvas.width, H / psMask.origCanvas.height);
      const ox = (1 - psMask.origCanvas.width * fit / W) / 2;
      const oy = (1 - psMask.origCanvas.height * fit / H) / 2;
      const w = cutout.box.w * psMask.origCanvas.width * fit / W;
      const h = cutout.box.h * psMask.origCanvas.height * fit / H;
      const x = ox + cutout.box.x * psMask.origCanvas.width * fit / W;
      const y = oy + cutout.box.y * psMask.origCanvas.height * fit / H;
      pushUndo();
      const layer = newLayer(`Cutout \u00b7 ${psName}`.slice(0, 40), {
        visible: true, opacity: 1, strokes: [], raster: { id: rasterId, x, y, w, h },
      });
      S.layers.splice(S.layers.indexOf(activeLayer()) + 1, 0, layer);
      S.activeId = layer.id;
      recount();
      rebuildAll();
      $('photo-sketch-sheet').close();
      setTool('move');
      logEvent('ai', 'Magic cutout', layer.name);
      message('drawing-status', `\u2726 Lifted \u201c${layer.name}\u201d onto its own layer! Drag or resize with Move (V).`);
    } catch (error) {
      message('ps-status', error.message, true);
    } finally {
      $('ps-cutout-btn').disabled = false;
    }
  });
  $('ps-add').addEventListener('click', async () => {
    if (!psImage) return;
    if (S.layers.length >= MAX_LAYERS) { message('ps-status', 'Maximum 12 layers reached. Delete or merge one first.', true); return; }
    const strength = Number($('ps-strength').value);
    $('ps-add').disabled = true;
    message('ps-status', psMode === 'ai' ? '\u2726 AI is sketching your photo in black & white pencil\u2026' : 'Creating pencil sketch layer\u2026');
    try {
      let inputImg = psImage;
      let cutoutBox = null;
      if (psMask) {
        const iso = extractCutoutCanvas(psMask.origCanvas, psMask.mask, psMask.mw, psMask.mh);
        if (iso) {
          const whiteFlat = document.createElement('canvas');
          whiteFlat.width = iso.canvas.width;
          whiteFlat.height = iso.canvas.height;
          const wg = whiteFlat.getContext('2d');
          wg.fillStyle = '#ffffff';
          wg.fillRect(0, 0, whiteFlat.width, whiteFlat.height);
          wg.drawImage(iso.canvas, 0, 0);
          inputImg = whiteFlat;
          cutoutBox = iso.box;
        }
      }
      let layerData;
      if (S.offline) {
        const rendered = clientPencilCanvas(inputImg, strength);
        const fit = Math.min(W / rendered.width, H / rendered.height);
        const w = rendered.width * fit / W, h = rendered.height * fit / H;
        layerData = {
          name: `Pencil \u00b7 ${psName}`.slice(0, 40),
          visible: true,
          opacity: 0.72,
          strokes: [],
          raster: { id: rendered.toDataURL('image/png'), x: (1 - w) / 2, y: (1 - h) / 2, w, h },
        };
      } else {
        const res = await postJSON('/api/sketch/photo', JSON.stringify({
          image: photoDataUrl(inputImg), name: psName, mode: psMode, strength,
        }));
        layerData = res.layer;
        if (cutoutBox && psMask) {
          const fit = Math.min(W / psMask.origCanvas.width, H / psMask.origCanvas.height);
          const ox = (1 - psMask.origCanvas.width * fit / W) / 2;
          const oy = (1 - psMask.origCanvas.height * fit / H) / 2;
          layerData.raster = {
            ...layerData.raster,
            x: ox + cutoutBox.x * psMask.origCanvas.width * fit / W,
            y: oy + cutoutBox.y * psMask.origCanvas.height * fit / H,
            w: cutoutBox.w * psMask.origCanvas.width * fit / W,
            h: cutoutBox.h * psMask.origCanvas.height * fit / H,
          };
        }
      }
      pushUndo();
      const sketchLayer = newLayer(layerData.name, {
        visible: layerData.visible ?? true,
        opacity: layerData.opacity ?? 0.72,
        strokes: [],
        raster: layerData.raster,
      });
      S.layers.splice(Math.max(0, S.layers.indexOf(activeLayer())), 0, sketchLayer);
      if (S.layers.length < MAX_LAYERS && !S.layers.some(l => l !== sketchLayer && !l.raster)) {
        const drawLayer = newLayer('Draw here');
        S.layers.push(drawLayer);
        S.activeId = drawLayer.id;
      }
      recount();
      rebuildAll();
      $('photo-sketch-sheet').close();
      logEvent(psMode === 'ai' ? 'ai' : 'artist', 'Pencil sketch', sketchLayer.name);
      message('drawing-status', `Added B&W pencil layer \u201c${sketchLayer.name}\u201d. Draw on top, or move/resize it with Move (V).`);
    } catch (error) {
      message('ps-status', error.message, true);
    } finally {
      $('ps-add').disabled = false;
    }
  });
  $('layer-hud').addEventListener('click', () => {
    if (matchMedia('(max-width: 899px)').matches) setLayersOpen(true);
    else document.querySelectorAll('#layers-panel .layer.active').forEach(n => { n.classList.remove('pulse'); void n.offsetWidth; n.classList.add('pulse'); });
  });

  $('starters-open').addEventListener('click', () => { $('starters-sheet').showModal(); });
  $('starters-close').addEventListener('click', () => $('starters-sheet').close());
  $('starters-sheet').addEventListener('click', event => { if (event.target === $('starters-sheet')) $('starters-sheet').close(); });
  $('starter-skip').addEventListener('click', () => { S.startersDismissed = true; renderStarters(); });
  $('canvas-frame').addEventListener('dragover', event => {
    if (!event.dataTransfer.types.includes('application/x-underdraw-asset')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    $('canvas-frame').classList.add('drop-ok');
  });
  $('canvas-frame').addEventListener('dragleave', () => $('canvas-frame').classList.remove('drop-ok'));
  $('canvas-frame').addEventListener('drop', event => {
    $('canvas-frame').classList.remove('drop-ok');
    const raw = event.dataTransfer.getData('application/x-underdraw-asset');
    if (!raw) return;
    event.preventDefault();
    const at = normPoint(event);
    startPlacing(JSON.parse(raw), { x: at.x * W, y: at.y * H });
  });
  setInterval(() => { if (S.revision !== S.draftRevision) keepDraft(); }, 1500);
}
