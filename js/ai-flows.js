import {
  $, S, W, H, octx, canvas, MAX_STROKES, MAX_POINTS, MAX_LAYERS, MAX_PENDING_SPARKS,
  el, plural, clampTo, r4, message, countPoints, allStrokes, activeLayer, recount,
  logEvent, newLayer, nextSeq, postJSON, fn,
} from './core.js';
import {
  inked, hasInk, docLayers, paintStack, drawStroke, rebuildAll,
} from './render.js';
import {
  pushUndo, renderLayersPanel, shapeStroke, layerBounds, isScenery,
  stampStrokes, setTool, fitFocus, renderStarters, closeKit,
} from './canvas.js';
import { layerCanvas } from './render.js';

const OFFLINE_NOTE = 'You\u2019re offline. This needs a connection; your pencil doesn\u2019t.';

// ---------------------------------------------------------------- AI Spark: artist's block, broken by one good prompt
let idea = null;
let ideaSeed = '';
let ideaAsk = 0;
const recentIdeas = [];

async function dealSpark() {
  const ask = ++ideaAsk;
  idea = null;
  const card = $('spark-card');
  card.classList.add('loading');
  card.classList.remove('kept');
  $('spark-go').textContent = 'Draw it';
  $('spark-now').classList.add('working');
  $('spark-kicker').textContent = ideaSeed ? 'Spark \u00b7 from a pattern in your library' : 'Spark';
  $('spark-title').textContent = 'Looking at your canvas and your library\u2026';
  $('spark-rule').hidden = true;
  $('spark-why').hidden = true;
  for (const id of ['spark-go', 'spark-sketch', 'spark-again']) $(id).disabled = true;
  try {
    const result = await postJSON('/api/sparks/idea', JSON.stringify({
      title: $('title').value.trim().slice(0, 120),
      layers: hasInk() ? docLayers() : [],
      seed: ideaSeed.slice(0, 300),
      avoid: recentIdeas.slice(-8),
    }));
    if (ask !== ideaAsk) return;
    idea = result;
    recentIdeas.push(result.prompt.slice(0, 200));
    $('spark-title').textContent = result.prompt;
    $('spark-rule').textContent = result.rule ? `Rule: ${result.rule}` : '';
    $('spark-rule').hidden = !result.rule;
    $('spark-why').textContent = result.why;
    $('spark-why').hidden = !result.why;
  } catch (error) {
    if (ask === ideaAsk) $('spark-title').textContent = error.message;
  } finally {
    if (ask === ideaAsk) $('spark-now').classList.remove('working');
    if (ask === ideaAsk) {
      card.classList.remove('loading', 'dealt');
      void card.offsetWidth;
      card.classList.add('dealt');
      $('spark-go').disabled = $('spark-sketch').disabled = !idea;
      $('spark-again').disabled = false;
      (idea ? $('spark-go') : $('spark-again')).focus({ preventScroll: true });
    }
  }
}

export function openSpark(seed = '') {
  if (S.offline) { flashTray(OFFLINE_NOTE, true); return; }
  closeKit();
  if (!railed()) { closeRefinePick(); closeMoment(); }
  if (seed) fn.setView?.('studio');
  ideaSeed = seed;
  $('spark-card').hidden = false;
  $('spark-now').setAttribute('aria-expanded', 'true');
  dealSpark();
  fn.syncDrawerScrim?.();
  try { navigator.vibrate?.(8); } catch { /* ignore */ }
}
fn.openSpark = openSpark;

export function closeSpark() {
  ideaAsk++;
  $('spark-now').classList.remove('working');
  $('spark-card').hidden = true;
  $('spark-now').setAttribute('aria-expanded', 'false');
  fn.syncDrawerScrim?.();
}
fn.closeSpark = closeSpark;

function keepIdea() {
  if (!idea.kept) {
    idea.kept = true;
    S.keptSparks.push(idea.spark_id);
    logEvent('ai', 'Spark', `${idea.prompt}${idea.why ? ` (${idea.why})` : ''}`);
  }
  S.startersDismissed = true;
  renderStarters();
  if (railed()) {
    $('spark-card').classList.add('kept');
    $('spark-kicker').textContent = 'Your brief';
    $('spark-go').textContent = 'Drawing it';
    $('spark-go').disabled = true;
  } else {
    $('flow-text').textContent = idea.rule ? `${idea.prompt} Rule: ${idea.rule}` : idea.prompt;
    $('flow-banner').hidden = false;
    closeSpark();
  }
  return idea.prompt.replace(/^Draw\s+/i, '').replace(/\.$/, '');
}

// ---------------------------------------------------------------- the AI rail
const AI_PANELS = ['spark-card', 'ref-card', 'refine-pick', 'moment-pick'];
const panelHome = $('spark-card').parentNode;
const wideScreen = matchMedia('(min-width: 1024px)');
export const railed = () => wideScreen.matches;

export function dockPanels() {
  const target = railed() ? $('ai-rail') : panelHome;
  for (const id of AI_PANELS) if ($(id).parentNode !== target) target.append($(id));
  const open = railed() && AI_PANELS.some(id => !$(id).hidden);
  const body = document.querySelector('.canvas-body');
  if (body.classList.contains('rail-open') !== open) {
    body.classList.toggle('rail-open', open);
    setTimeout(fitFocus, 340);
  }
}

// ---------------------------------------------------------------- Refine and Reference: pick a layer, say how
const QUICK_REFINE = 'Clean up rough lines into smoother, more confident strokes. Keep every detail (eyes, face, markings, fills), my pose, proportions, style, and colors.';
const PICK = {
  refine: {
    button: 'refine-now', title: 'Refine what?', go: 'Refine it', required: false,
    placeholder: 'How? Optional: \u201cbigger ears\u201d, \u201csmoother lines\u201d\u2026',
    note: 'A preview: nothing changes until you keep it.',
  },
  reference: {
    button: 'reference-now', title: 'Side-by-side reference, matching\u2026', go: 'Show reference', required: true,
    placeholder: 'What do you need to look at? e.g. \u201ca left fist\u201d, \u201cthe paw from behind\u201d',
    note: 'Opens side-by-side beside your canvas in this layer\u2019s style so you draw it yourself \u2014 never traced.',
  },
};
let pickMode = 'refine';
let refinePicked = null;
const refineSelected = new Set();
const refineKind = layer => (layer.asset ? 'asset' : 'drawing');

function syncRefineCombineUI(choices) {
  const combining = pickMode === 'refine';
  $('refine-combine-row').hidden = !combining;
  if (!combining) return;
  const count = choices.filter(l => refineSelected.has(l.id)).length;
  const multi = count >= 2;
  const newCheck = $('refine-new-layer');
  if (multi) {
    newCheck.checked = true;
    newCheck.disabled = true;
  } else {
    newCheck.disabled = false;
  }
  $('refine-all-layers').textContent = count === choices.length ? 'Just active' : `Select all (${choices.length})`;
  $('refine-go').textContent = multi ? `Combine & refine (${count})` : newCheck.checked ? 'Refine onto new layer' : 'Refine it';
  $('refine-note').textContent = multi
    ? `Combines ${count} layers onto a brand-new merged layer \u2014 your originals stay untouched.`
    : newCheck.checked ? 'Refines onto a new layer above \u2014 original stays untouched.'
      : 'A preview: nothing changes until you keep it.';
}

function refineThumb(layer) {
  const thumb = document.createElement('canvas');
  thumb.width = 144;
  thumb.height = 96;
  const t = thumb.getContext('2d');
  t.fillStyle = '#ffffff';
  t.fillRect(0, 0, 144, 96);
  const b = layerBounds({ ...layer, strokes: layer.strokes.filter(stroke => !stroke.erase) }) || { x: 0, y: 0, w: W, h: H };
  const sheet = layerCanvas(layer.id), k = sheet.width / W, pad = 8;
  const fit = Math.min((144 - pad * 2) / b.w, (96 - pad * 2) / b.h);
  const w = b.w * fit, h = b.h * fit;
  t.drawImage(sheet, b.x * k, b.y * k, b.w * k, b.h * k, (144 - w) / 2, (96 - h) / 2, w, h);
  return thumb;
}

export function openRefinePick(mode = 'refine') {
  if (S.offline) { flashTray(OFFLINE_NOTE, true); return; }
  if (S.sparks.some(spark => spark.kind === mode && spark.status === 'pending')) {
    flashTray(mode === 'refine' ? '\u2726 Already refining. Keep drawing.' : '\u270b A reference is on its way. Keep drawing.');
    return;
  }
  const choices = [...S.layers].reverse().filter(layer => layer.visible && (mode === 'reference' ? inked(layer) : layer.strokes.some(stroke => !stroke.erase)));
  if (!choices.length) {
    flashTray(mode === 'refine' && hasInk() ? 'Refine edits strokes. Draw on top of your imported layers, then refine that.'
      : mode === 'refine' ? 'Draw something rough first, then \u2726 Refine cleans it up.'
        : 'Draw something first: a reference matches your style.', true);
    return;
  }
  closeRefinePick();
  if (!railed()) closeSpark();
  closeMoment();
  pickMode = mode;
  const text = PICK[mode];
  $('refine-pick-title').textContent = mode === 'refine' && choices.length > 1 ? 'Refine or combine layers' : text.title;
  $('refine-how').placeholder = mode === 'refine' && choices.length > 1
    ? 'How? e.g. \u201ccombine & harmonize lines\u201d, \u201csmoother\u201d\u2026' : text.placeholder;
  $('refine-how').required = text.required;
  $('refine-how').minLength = text.required ? 2 : 0;
  $('refine-go').textContent = text.go;
  $('refine-note').textContent = text.note;
  const first = refineTarget() || choices[0];
  refinePicked = first.id;
  refineSelected.clear();
  refineSelected.add(first.id);
  $('refine-new-layer').checked = false;
  $('refine-new-layer').disabled = false;
  const label = mode === 'reference'
    ? { drawing: ['\u270f\ufe0f', 'match this layer\u2019s style'], asset: ['\u25c6', 'match this placed asset\u2019s style'] }
    : { drawing: ['\u270f\ufe0f', 'your drawing'], asset: ['\u25c6', 'placed asset \u00b7 its copy here; the asset stays as it is'] };
  $('refine-options').replaceChildren(...choices.map(layer => {
    const [icon, what] = label[refineKind(layer)];
    const option = el('button', 'refine-option');
    option.type = 'button';
    option.dataset.layerId = String(layer.id);
    option.setAttribute('role', mode === 'refine' ? 'checkbox' : 'radio');
    option.setAttribute('aria-checked', String(layer.id === refinePicked));
    const words = el('span');
    words.append(el('b', '', `${icon} ${layer.name}`), el('small', '', what));
    option.append(refineThumb(layer), words);
    option.addEventListener('click', () => {
      if (mode === 'refine') {
        if (refineSelected.has(layer.id)) {
          if (refineSelected.size > 1) refineSelected.delete(layer.id);
        } else {
          refineSelected.add(layer.id);
        }
        refinePicked = layer.id;
        for (const opt of $('refine-options').children) {
          opt.setAttribute('aria-checked', String(refineSelected.has(Number(opt.dataset.layerId))));
        }
        syncRefineCombineUI(choices);
      } else {
        refinePicked = layer.id;
        for (const other of $('refine-options').children) other.setAttribute('aria-checked', String(other === option));
      }
      $('refine-how').focus();
    });
    option.addEventListener('dblclick', () => $('refine-pick').requestSubmit());
    return option;
  }));
  syncRefineCombineUI(choices);
  $('refine-how').value = '';
  $('refine-pick').hidden = false;
  $(text.button).setAttribute('aria-expanded', 'true');
  fn.syncDrawerScrim?.();
  $('refine-how').focus({ preventScroll: true });
}

export function closeRefinePick() {
  $('refine-pick').hidden = true;
  for (const mode of Object.keys(PICK)) $(PICK[mode].button).setAttribute('aria-expanded', 'false');
  fn.syncDrawerScrim?.();
}
fn.closeRefinePick = closeRefinePick;

// ---------------------------------------------------------------- AI Moment: your drawing, somewhere
const MOMENT_EXAMPLES = ['on a stormy pier at night', 'at a busy farmers market', 'lost in a snowy forest', 'waving from the moon'];

export function openMoment() {
  if (S.offline) { flashTray(OFFLINE_NOTE, true); return; }
  if (!hasInk()) { flashTray('Draw something first, then put it in a moment.', true); return; }
  if (S.sparks.some(spark => spark.kind === 'moment' && spark.status === 'pending')) { flashTray('\ud83c\udfac A moment is on its way. Keep drawing.'); return; }
  closeRefinePick();
  if (!railed()) closeSpark();
  $('moment-examples').replaceChildren(...MOMENT_EXAMPLES.map(example => {
    const chip = el('button', 'example', example);
    chip.type = 'button';
    chip.addEventListener('click', () => { $('moment-how').value = example; $('moment-pick').requestSubmit(); });
    return chip;
  }));
  $('moment-pick').hidden = false;
  $('moment-now').setAttribute('aria-expanded', 'true');
  fn.syncDrawerScrim?.();
  $('moment-how').focus({ preventScroll: true });
}

export function closeMoment() {
  $('moment-pick').hidden = true;
  $('moment-now').setAttribute('aria-expanded', 'false');
  fn.syncDrawerScrim?.();
}
fn.closeMoment = closeMoment;

// ---------------------------------------------------------------- Side-by-side Reference (never auto-traced)
let currentRef = null;
let refAsk = 0;

export function closeRefCard() {
  refAsk++;
  $('reference-now').classList.remove('working', 'ready');
  $('ref-card').hidden = true;
  $('reference-now').setAttribute('aria-expanded', 'false');
  fn.syncDrawerScrim?.();
}
fn.closeRefCard = closeRefCard;

export async function openRefCard(prompt, layer) {
  const ask = ++refAsk;
  if (!railed()) { closeSpark(); closeMoment(); }
  currentRef = { prompt, layerId: layer.id, spark_id: null, image: null, kept: false };
  $('ref-kicker').textContent = `Reference \u00b7 ${layer.name} style`;
  $('ref-title').textContent = prompt;
  $('ref-img').hidden = true;
  $('ref-img').removeAttribute('src');
  $('ref-loading').hidden = false;
  $('ref-loading').textContent = `Drawing \u201c${prompt}\u201d in ${layer.name}\u2019s style\u2026`;
  $('ref-keep').disabled = true;
  $('ref-keep').textContent = 'Keep on shelf';
  $('ref-again').disabled = false;
  $('ref-card').hidden = false;
  $('reference-now').setAttribute('aria-expanded', 'true');
  $('reference-now').classList.add('working');
  fn.syncDrawerScrim?.();
  try {
    const res = await postJSON('/api/sparks/reference', JSON.stringify({
      prompt, title: $('title').value.trim().slice(0, 120), target: S.layers.indexOf(layer), layers: docLayers(),
    }));
    if (ask !== refAsk) return;
    currentRef.image = res.image;
    currentRef.spark_id = res.spark_id;
    $('ref-img').src = res.image;
    $('ref-img').hidden = false;
    $('ref-loading').hidden = true;
    $('ref-keep').disabled = false;
    $('reference-now').classList.remove('working');
    $('reference-now').classList.add('ready');
    logEvent('ai', 'Reference', `Side-by-side "${prompt}"`);
  } catch (error) {
    if (ask !== refAsk) return;
    $('reference-now').classList.remove('working');
    $('ref-loading').textContent = error.message;
  }
}

// ---------------------------------------------------------------- Sparks execution, Moment tracing & Refine geometry
export const activeSpark = () => S.sparks.find(spark => spark.status === 'ready');
export const pendingCount = () => S.sparks.filter(spark => spark.status === 'pending').length;

const dataBlob = url => new Blob([Uint8Array.from(atob(url.split(',')[1]), c => c.charCodeAt(0))], { type: 'image/png' });
async function loadImage(src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

export async function startSpark(kind, prompt, label = prompt, combineOpts = null) {
  if (pendingCount() >= MAX_PENDING_SPARKS) {
    flashTray('Three AI requests are already running. Keep drawing; they\'ll land soon.', true);
    return;
  }
  const title = $('title').value.trim().slice(0, 120);
  const layered = kind === 'refine';
  let target = null;
  let requestLayers = docLayers();
  let targetIndex = 0;
  let sourceStrokes = null;
  let combineMeta = null;

  if (layered) {
    if (combineOpts?.sourceLayers?.length) {
      const selected = combineOpts.sourceLayers;
      const mergedStrokes = selected.flatMap(l => l.strokes.filter(s => !s.erase));
      if (!mergedStrokes.length) { flashTray('Selected layers have no strokes to refine.', true); return; }
      const selectedSet = new Set(selected);
      const contextLayers = S.layers.filter(l => !selectedSet.has(l)).slice(0, MAX_LAYERS - 1);
      const combinedName = selected.length > 1
        ? `Combined (${selected.map(l => l.name).join(' + ')})`.slice(0, 40)
        : `${selected[0].name} refined`.slice(0, 40);
      const virtualLayer = { name: combinedName, visible: true, opacity: 1, strokes: mergedStrokes };
      const contextDocs = contextLayers.map(({ name, visible, opacity, strokes, asset, raster }) => ({
        name, visible, opacity, strokes, ...(asset ? { asset } : {}), ...(raster ? { raster } : {}),
      }));
      requestLayers = [...contextDocs, virtualLayer];
      targetIndex = requestLayers.length - 1;
      sourceStrokes = mergedStrokes;
      target = selected[selected.length - 1];
      combineMeta = {
        newLayer: true,
        name: combinedName,
        sourceIds: selected.map(l => l.id),
      };
    } else {
      target = refineTarget(false);
      if (!target) {
        flashTray('Nothing to work from yet: draw something, or select a layer with ink.', true);
        return;
      }
      targetIndex = S.layers.indexOf(target);
      sourceStrokes = target.strokes.slice();
    }
  }
  const body = JSON.stringify(layered ? { prompt, title, target: targetIndex, layers: requestLayers }
    : { prompt, title, layers: requestLayers });
  if (new Blob([body]).size > 2 * 1024 * 1024) {
    flashTray('This drawing is too big to send to AI (2 MiB limit).', true);
    return;
  }
  const spark = { kind, prompt, label, status: 'pending', layerId: target?.id, source: sourceStrokes, combine: combineMeta };
  S.sparks.push(spark);
  clearTimeout(S.trayTimer);
  S.trayTimer = null;
  animate();
  renderTray();
  try {
    const result = await postJSON(`/api/sparks/${kind}`, body);
    if (kind === 'moment') {
      spark.img = await loadImage(result.image);
      result.strokes = await pictureStrokes(dataBlob(result.backdrop), { ai: true },
        { box: { x: 0, y: 0, w: W, h: H }, budget: Math.min(MAX_POINTS * 0.5, MAX_POINTS - S.pointCount - 200) });
      if (!result.strokes.length) throw new Error('there were no lines to trace in what came back. Try other words.');
    }
    if (!S.sparks.includes(spark)) return;
    spark.result = result;
    spark.status = 'ready';
    spark.readyAt = performance.now();
  } catch (error) {
    const index = S.sparks.indexOf(spark);
    if (index === -1) return;
    S.sparks.splice(index, 1);
    flashTray(`AI couldn't do that: ${error.message}`, true);
  }
  animate();
  renderTray();
}

function addAiLayer(spark, name, { opacity = 1, at = 'below' } = {}) {
  const strokes = spark.result.strokes.map(stroke => ({ ...stroke, seq: nextSeq() }));
  if (S.layers.length >= MAX_LAYERS || allStrokes().length + strokes.length > MAX_STROKES || S.pointCount + countPoints(strokes) > MAX_POINTS) {
    flashTray('No room for another layer. Delete or merge one first.', true);
    return null;
  }
  pushUndo();
  const layer = newLayer(name.slice(0, 40), { strokes, opacity });
  const source = S.layers.findIndex(item => item.id === spark.layerId);
  const index = at === 'bottom' ? 0 : at === 'above' ? (source >= 0 ? source + 1 : S.layers.length) : Math.max(0, S.layers.indexOf(activeLayer()));
  S.layers.splice(index, 0, layer);
  recount();
  rebuildAll();
  return layer;
}

function addSketchLayer(spark) {
  const layer = addAiLayer(spark, `\u2726 ${spark.prompt}`, { opacity: 0.6 });
  if (!layer) return false;
  message('drawing-status', `Added a blue-pencil sketch under "${activeLayer().name}". Draw over it, then hide or delete it.`, false, [
    { label: 'Hide the sketch', run: () => { pushUndo(); layer.visible = false; rebuildAll(); message('drawing-status', 'Sketch hidden. Show it again from Layers.'); } },
  ]);
  return true;
}

export function refineTarget(pixels = false) {
  const usable = layer => layer.visible && (pixels ? inked(layer) : layer.strokes.some(stroke => !stroke.erase));
  const active = activeLayer();
  if (active && usable(active)) return active;
  const top = [...S.layers].reverse().filter(usable);
  return top.find(layer => !layer.asset && !isScenery(layer)) || top.find(layer => layer.asset) || top[0] || null;
}

const refinedLabel = layer => `\u201c${layer.name}\u201d`;
const toPx = points => points.map(p => [p.x * W, p.y * H, p.pressure ?? 0.5]);
const fromPx = list => list.map(([x, y, pr]) => ({ x: r4(clampTo(x / W, 0, 1)), y: r4(clampTo(y / H, 0, 1)), pressure: r4(clampTo(pr, 0, 1)) }));
const pathLength = pts => pts.reduce((sum, p, i) => sum + (i ? Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);
const looksClosed = pts => pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < Math.max(24, pathLength(pts) * 0.14);
const meanPressure = pts => pts.reduce((sum, p) => sum + p[2], 0) / Math.max(1, pts.length);

function resample(pts, step) {
  if (pts.length < 2) return pts;
  const out = [pts[0]];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let t = step - carry;
    while (t <= d) {
      const f = t / d;
      out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]);
      t += step;
    }
    carry = d - (t - step);
  }
  if (out[out.length - 1] !== pts[pts.length - 1]) out.push(pts[pts.length - 1]);
  return out;
}

const centroid = pts => pts.reduce((c, p) => [c[0] + p[0] / pts.length, c[1] + p[1] / pts.length], [0, 0]);
const turning = pts => Math.sign(pts.reduce((a, p, i) => { const q = pts[(i + 1) % pts.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0)) || 1;

const REFINE_SHAPES = {
  smooth(pts) {
    if (pts.length < 3) return pts;
    const closed = looksClosed(pts), even = resample(pts, 4), n = even.length;
    const k = clampTo(Math.round(pathLength(pts) / 90), 1, 5);
    let out = even.map((p, i) => {
      const reach = closed ? k : Math.min(k, i, n - 1 - i);
      let x = 0, y = 0, c = 0;
      for (let j = -reach; j <= reach; j++) { const q = even[((i + j) % n + n) % n]; x += q[0]; y += q[1]; c++; }
      return [x / c, y / c, p[2]];
    });
    for (let round = 0; round < 2; round++) {
      const next = closed ? [] : [out[0]];
      for (let i = 0; i < out.length - (closed ? 0 : 1); i++) {
        const a = out[i], b = out[(i + 1) % out.length];
        next.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25, a[2]], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75, b[2]]);
      }
      if (closed) next.push(next[0]); else next.push(out[out.length - 1]);
      out = next;
    }
    return simplifyChain(out, 0.6);
  },
  line(pts) {
    const c = centroid(pts);
    let sxx = 0, sxy = 0, syy = 0;
    for (const [x, y] of pts) { sxx += (x - c[0]) ** 2; sxy += (x - c[0]) * (y - c[1]); syy += (y - c[1]) ** 2; }
    const a = 0.5 * Math.atan2(2 * sxy, sxx - syy), dir = [Math.cos(a), Math.sin(a)], pr = meanPressure(pts);
    const onLine = p => { const t = (p[0] - c[0]) * dir[0] + (p[1] - c[1]) * dir[1]; return [c[0] + dir[0] * t, c[1] + dir[1] * t]; };
    const [p0, p1] = [onLine(pts[0]), onLine(pts[pts.length - 1])];
    return Array.from({ length: 8 }, (_, i) => [p0[0] + (p1[0] - p0[0]) * i / 7, p0[1] + (p1[1] - p0[1]) * i / 7, pr]);
  },
  curve(pts) {
    const even = resample(pts, 3), p0 = pts[0], p2 = pts[pts.length - 1], pr = meanPressure(pts);
    const dx = p2[0] - p0[0], dy = p2[1] - p0[1], len = Math.hypot(dx, dy) || 1;
    let apex = even[0], far = -1;
    for (const p of even) { const d = Math.abs(dy * p[0] - dx * p[1] + p2[0] * p0[1] - p2[1] * p0[0]) / len; if (d > far) { far = d; apex = p; } }
    const ctrl = [2 * apex[0] - (p0[0] + p2[0]) / 2, 2 * apex[1] - (p0[1] + p2[1]) / 2];
    return Array.from({ length: 25 }, (_, i) => {
      const t = i / 24, u = 1 - t;
      return [u * u * p0[0] + 2 * u * t * ctrl[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * ctrl[1] + t * t * p2[1], pr];
    });
  },
  circle(pts) {
    const even = resample(pts, 3), c = centroid(even), pr = meanPressure(pts);
    const r = even.reduce((sum, p) => sum + Math.hypot(p[0] - c[0], p[1] - c[1]), 0) / even.length;
    const start = Math.atan2(pts[0][1] - c[1], pts[0][0] - c[0]), way = turning(even);
    return Array.from({ length: 65 }, (_, i) => { const a = start + way * i / 64 * Math.PI * 2; return [c[0] + Math.cos(a) * r, c[1] + Math.sin(a) * r, pr]; });
  },
  ellipse(pts) {
    const even = resample(pts, 3), c0 = centroid(even), pr = meanPressure(pts);
    let sxx = 0, sxy = 0, syy = 0;
    for (const [x, y] of even) { sxx += (x - c0[0]) ** 2; sxy += (x - c0[0]) * (y - c0[1]); syy += (y - c0[1]) ** 2; }
    const a = 0.5 * Math.atan2(2 * sxy, sxx - syy), u = [Math.cos(a), Math.sin(a)], v = [-u[1], u[0]];
    const along = even.map(p => (p[0] - c0[0]) * u[0] + (p[1] - c0[1]) * u[1]);
    const across = even.map(p => (p[0] - c0[0]) * v[0] + (p[1] - c0[1]) * v[1]);
    const [lo, hi, lo2, hi2] = [Math.min(...along), Math.max(...along), Math.min(...across), Math.max(...across)];
    const rx = (hi - lo) / 2, ry = (hi2 - lo2) / 2, mu = (hi + lo) / 2, mv = (hi2 + lo2) / 2;
    const c = [c0[0] + u[0] * mu + v[0] * mv, c0[1] + u[1] * mu + v[1] * mv];
    const p = [(pts[0][0] - c[0]) * u[0] + (pts[0][1] - c[1]) * u[1], (pts[0][0] - c[0]) * v[0] + (pts[0][1] - c[1]) * v[1]];
    const start = Math.atan2(p[1] / (ry || 1), p[0] / (rx || 1)), way = turning(even);
    return Array.from({ length: 65 }, (_, i) => {
      const t = start + way * i / 64 * Math.PI * 2, x = Math.cos(t) * rx, y = Math.sin(t) * ry;
      return [c[0] + u[0] * x + v[0] * y, c[1] + u[1] * x + v[1] * y, pr];
    });
  },
  close(pts) {
    if (pts.length < 3) return pts;
    const first = pts[0], last = pts[pts.length - 1];
    return Math.hypot(first[0] - last[0], first[1] - last[1]) < 1 ? pts : [...pts, [first[0], first[1], last[2]]];
  },
};

function applyEdits(strokes, edits) {
  const out = strokes.slice(), gone = new Set();
  for (const edit of edits || []) {
    const at = edit.strokes.filter(i => out[i] && !out[i].erase && !gone.has(i));
    if (!at.length) continue;
    if (edit.op === 'delete') { at.forEach(i => gone.add(i)); continue; }
    if (edit.op === 'transform') {
      const all = at.flatMap(i => toPx(out[i].points));
      const xs = all.map(p => p[0]), ys = all.map(p => p[1]);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      const k = edit.scale || 1, a = (edit.rotate || 0) * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
      for (const i of at) {
        const moved = toPx(out[i].points).map(([x, y, pr]) => {
          const dx = (x - cx) * k, dy = (y - cy) * k;
          return [cx + dx * cos - dy * sin + (edit.dx || 0), cy + dx * sin + dy * cos + (edit.dy || 0), pr];
        });
        out[i] = { ...out[i], points: fromPx(moved), width: clampTo(Math.round(out[i].width * Math.sqrt(k) * 10) / 10, 1, 40), ai: true };
      }
      continue;
    }
    const shape = REFINE_SHAPES[edit.op];
    if (!shape) continue;
    for (const i of at) out[i] = { ...out[i], points: fromPx(shape(toPx(out[i].points))), ai: true };
  }
  return { strokes: out.filter((_, i) => !gone.has(i)) };
}

function refinedStrokes(spark, layer) {
  spark.applied ||= applyEdits(spark.source, spark.result.edits);
  const next = [...spark.applied.strokes, ...(spark.result.add || [])];
  const changed = next.filter(stroke => !spark.source.includes(stroke));
  const since = !spark.combine && layer ? layer.strokes.filter(stroke => !spark.source.includes(stroke)) : [];
  return { next, changed, since };
}

function planCode(result) {
  const list = ids => ids.map(i => `S${i}`).join(', ');
  return [...(result.edits || []).map(edit => {
    if (edit.op !== 'transform') return `${edit.op}(${list(edit.strokes)})`;
    const args = [list(edit.strokes)];
    if (Math.abs(edit.scale - 1) > 0.009) args.push(`\u00d7${Math.round(edit.scale * 100) / 100}`);
    if (edit.rotate) args.push(`${Math.round(edit.rotate)}\u00b0`);
    if (edit.dx || edit.dy) args.push(`\u2192${Math.round(edit.dx)},${Math.round(edit.dy)}`);
    return `transform(${args.join(', ')})`;
  }), ...(result.add?.length ? [`add(${result.add.length} new)`] : [])].join(' \u00b7 ');
}

function editSummary(result) {
  const words = { smooth: 'smoothed', line: 'straightened', curve: 'curved', circle: 'rounded', ellipse: 'made oval', close: 'closed', delete: 'removed' };
  const count = {};
  for (const edit of result.edits || []) {
    const word = edit.op === 'transform'
      ? (edit.scale > 1.01 ? 'made bigger' : edit.scale < 0.99 ? 'made smaller' : edit.rotate ? 'turned' : 'moved')
      : words[edit.op];
    if (word) count[word] = (count[word] || 0) + edit.strokes.length;
  }
  if (result.add?.length) count.added = result.add.length;
  return Object.entries(count).map(([word, n]) => `${word} ${n}`).join(' \u00b7 ') || 'no changes';
}

function acceptRefine(spark) {
  if (spark.combine) {
    if (S.layers.length >= MAX_LAYERS) {
      flashTray('Canvas already has 12 layers. Delete or merge one before creating a combined layer.', true);
      return false;
    }
    const { next: plan } = refinedStrokes(spark, null);
    const next = plan.map(stroke => ({ ...stroke, seq: stroke.seq ?? nextSeq() }));
    if (allStrokes().length + next.length > MAX_STROKES || S.pointCount + countPoints(next) > MAX_POINTS) {
      flashTray('Combining those layers would exceed canvas point/stroke limits.', true);
      return false;
    }
    pushUndo();
    const sources = S.layers.filter(l => spark.combine.sourceIds.includes(l.id));
    const topIdx = sources.length ? Math.max(...sources.map(l => S.layers.indexOf(l))) + 1 : S.layers.length;
    const mergedLayer = newLayer(spark.combine.name, { strokes: next });
    S.layers.splice(topIdx, 0, mergedLayer);
    S.activeId = mergedLayer.id;
    recount();
    rebuildAll();
    renderLayersPanel();
    const r = spark.result, what = editSummary(r);
    logEvent('ai', 'Combine & Refine', `"${spark.label}" into "${mergedLayer.name}": ${what} (${r.note})`);
    message('drawing-status', `\u2726 Created merged layer \u201c${mergedLayer.name}\u201d (${what}). Original layers kept untouched.`, false, [
      {
        label: 'Hide originals',
        tip: 'Hide original layers|Keep originals safely in Layers, just hidden while you work on the combined layer.',
        run: () => {
          pushUndo();
          sources.forEach(l => { l.visible = false; });
          rebuildAll();
          message('drawing-status', `Original layers hidden; working on \u201c${mergedLayer.name}\u201d.`);
        },
      },
      { label: '\u21b6 Undo', tip: 'Undo \u00b7 Cmd/Ctrl+Z', run: () => { fn.undo?.(); message('drawing-status', 'Undone.'); } },
    ]);
    return true;
  }
  const layer = S.layers.find(l => l.id === spark.layerId);
  if (!layer) { flashTray('That layer is gone. Try the refinement again.', true); return false; }
  const { next: plan, since } = refinedStrokes(spark, layer);
  const next = [...plan.map(stroke => (spark.result.add?.includes(stroke) ? { ...stroke, seq: nextSeq() } : stroke)), ...since];
  const others = allStrokes().filter(stroke => !layer.strokes.includes(stroke));
  if (others.length + next.length > MAX_STROKES || countPoints(others) + countPoints(next) > MAX_POINTS) {
    flashTray('That would exceed the canvas limits. Undo a few strokes first.', true);
    return false;
  }
  pushUndo();
  layer.strokes = next;
  recount();
  rebuildAll();
  renderLayersPanel();
  const r = spark.result, what = editSummary(r);
  logEvent('ai', 'Refine', `"${spark.label}" on "${layer.name}": ${what} (${r.note})`);
  message('drawing-status', `\u2726 Refined ${refinedLabel(layer)}: ${what}.${layer.asset ? ' The asset itself is unchanged.' : ''}`, false, [
    { label: '\u21b6 Undo', tip: 'Undo \u00b7 Cmd/Ctrl+Z|Your layer exactly as it was.', run: () => { fn.undo?.(); message('drawing-status', 'Undone. Your layer is back as it was.'); } },
    { label: '\u2726 Refine more', run: () => startRefineFlow() },
  ]);
  return true;
}

export function acceptSpark() {
  const spark = activeSpark();
  if (!spark) return;
  const count = plural(spark.result.strokes?.length || 0, 'stroke');
  if (spark.kind === 'refine') {
    if (!acceptRefine(spark)) return;
  } else if (spark.kind === 'sketch') {
    if (!addSketchLayer(spark)) return;
    logEvent('ai', 'AI sketch', `"${spark.prompt}": ${plural(spark.result.strokes.length, 'blue-pencil stroke')} as their own layer`);
    undoable('\u2726 Sketch added as its own faint layer. Trace it, hide it, or undo.');
  } else if (spark.kind === 'moment') {
    if (!addAiLayer(spark, `\ud83c\udfac ${spark.prompt}`, { at: 'bottom' })) return;
    S.keptSparks.push(spark.result.spark_id);
    logEvent('ai', 'Moment', `"${spark.prompt}": a backdrop of ${count} under your drawing (your lines untouched)`);
    const picture = spark.result.image;
    message('drawing-status', `\ud83c\udfac Your drawing, ${spark.prompt}. The backdrop is its own bottom layer; your lines are untouched. The color picture is kept with the asset when you save.`, false, [
      { label: '\u21b6 Undo', run: () => { fn.undo?.(); message('drawing-status', 'Undone.'); } },
      { label: '\u2913 Color picture', tip: 'Color picture|The full-color moment as a PNG.', run: () => fn.downloadPicture?.(picture, `${$('title').value.trim() || 'Underdraw'} ${spark.prompt}`) },
    ]);
  }
  S.sparks.splice(S.sparks.indexOf(spark), 1);
  renderOverlay();
  renderTray();
}

export function dismissSpark() {
  const spark = activeSpark();
  if (!spark) return;
  const what = { sketch: 'AI sketch', refine: 'AI refine', moment: 'AI moment' }[spark.kind];
  logEvent('artist', 'Skipped AI', `${what}${spark.prompt ? ` "${spark.prompt}"` : ''}`);
  S.sparks.splice(S.sparks.indexOf(spark), 1);
  renderOverlay();
  renderTray();
}

function retrySpark() {
  const spark = activeSpark();
  if (!spark) return;
  S.sparks.splice(S.sparks.indexOf(spark), 1);
  if (S.layers.some(layer => layer.id === spark.layerId)) S.activeId = spark.layerId;
  startSpark(spark.kind, spark.prompt, spark.label);
}

// ---------------------------------------------------------------- Overlay rendering & animation
const REVEAL_MS = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 900;
const revealProgress = spark => (REVEAL_MS ? Math.min(1, (performance.now() - (spark.readyAt || 0)) / REVEAL_MS) : 1);
const revealing = () => S.sparks.some(spark => spark.status === 'ready' && revealProgress(spark) < 1);

function animate() {
  if (S.animating) return;
  S.animating = true;
  const tick = () => {
    renderOverlay();
    if (pendingCount() || revealing()) requestAnimationFrame(tick);
    else S.animating = false;
  };
  requestAnimationFrame(tick);
}

function revealed(strokes, progress) {
  if (progress >= 1) return strokes;
  const total = countPoints(strokes);
  let budget = Math.ceil(total * progress);
  const out = [];
  for (const stroke of strokes) {
    if (budget <= 0) break;
    out.push({ ...stroke, points: stroke.points.slice(0, budget) });
    budget -= stroke.points.length;
  }
  return out;
}

const WHOLE = { x: 0.004, y: 0.006, w: 0.992, h: 0.988 };
function outline(region, dash, offset = 0) {
  octx.setLineDash(dash);
  octx.lineDashOffset = offset;
  octx.strokeRect(region.x * W, region.y * H, region.w * W, region.h * H);
}

export function renderOverlay() {
  octx.clearRect(0, 0, W, H);
  if (S.tool === 'stamp' && S.stamp && S.stampHover && S.pointer === null) {
    octx.save();
    octx.globalAlpha = 0.35;
    stampStrokes(S.stampHover, false).forEach(stroke => drawStroke(octx, stroke));
    octx.restore();
  }
  if (S.shapeDraft) {
    const preview = shapeStroke(S.shapeDraft);
    if (preview) {
      octx.save();
      octx.globalAlpha = 0.85;
      drawStroke(octx, preview);
      octx.restore();
    }
  }
  octx.save();
  octx.strokeStyle = '#7c3aed';
  octx.lineWidth = 2.5;
  const now = performance.now();
  for (const spark of S.sparks) {
    if (spark.status !== 'pending') continue;
    octx.globalAlpha = 0.55 + 0.35 * Math.sin(now / 260);
    if (spark.kind === 'sketch') octx.strokeStyle = '#4f8fe6';
    outline(WHOLE, [4, 7], -now / 30);
    octx.strokeStyle = '#7c3aed';
  }
  octx.globalAlpha = 1;
  const ready = S.peeking ? null : activeSpark();
  if (ready?.kind === 'refine') {
    const target = S.layers.find(layer => layer.id === ready.layerId);
    const { next, changed, since } = (ready.combine || target) ? refinedStrokes(ready, target) : { next: [], changed: [], since: [] };
    const fresh = revealed(changed, revealProgress(ready));
    octx.fillStyle = '#ffffff';
    octx.fillRect(0, 0, W, H);
    if (ready.combine) {
      const hiddenSet = new Set(ready.combine.sourceIds);
      const previewStack = [
        ...S.layers.filter(l => !hiddenSet.has(l.id)),
        { name: ready.combine.name, visible: true, opacity: 1, strokes: [...next.filter(s => !changed.includes(s)), ...fresh] },
      ];
      paintStack(octx, previewStack);
    } else {
      paintStack(octx, S.layers.map(layer => (layer === target ? { ...layer, strokes: [...next.filter(stroke => !changed.includes(stroke)), ...fresh, ...since] } : layer)));
    }
    octx.save();
    octx.globalAlpha = 0.45;
    octx.shadowColor = '#a78bfa';
    octx.shadowBlur = 12;
    fresh.forEach(stroke => drawStroke(octx, stroke));
    octx.restore();
  } else if (ready?.kind === 'moment') {
    octx.globalAlpha = revealProgress(ready);
    octx.drawImage(ready.img, 0, 0, W, H);
  } else if (ready) {
    octx.globalAlpha = ready.kind === 'sketch' ? 0.6 : 0.9;
    revealed(ready.result.strokes, revealProgress(ready)).forEach(stroke => drawStroke(octx, stroke));
  }
  if (S.tool === 'move' && !S.shapeDraft) {
    const layer = activeLayer();
    const b = layer.visible ? layerBounds(layer) : null;
    if (b) {
      const hr = 16 * W / canvas.getBoundingClientRect().width;
      octx.save();
      octx.strokeStyle = '#0f766e';
      octx.lineWidth = 2;
      octx.setLineDash([7, 5]);
      octx.strokeRect(b.x, b.y, b.w, b.h);
      octx.setLineDash([]);
      octx.fillStyle = '#ffffff';
      octx.beginPath();
      octx.arc(b.x + b.w, b.y + b.h, hr * 0.6, 0, Math.PI * 2);
      octx.fill();
      octx.stroke();
      octx.restore();
    }
  }
  if (S.placeDraft) {
    const x = Math.min(S.placeDraft.x0, S.placeDraft.x1) * W, y = Math.min(S.placeDraft.y0, S.placeDraft.y1) * H;
    const w = Math.abs(S.placeDraft.x1 - S.placeDraft.x0) * W, h = Math.abs(S.placeDraft.y1 - S.placeDraft.y0) * H;
    octx.save();
    octx.strokeStyle = '#0f766e';
    octx.lineWidth = 2;
    octx.setLineDash([6, 4]);
    octx.strokeRect(x, y, w, h);
    octx.restore();
  }
  if (S.tool === 'pen' && S.chainColor && S.chainTail && S.chainTail.layerId === activeLayer().id && S.pointer === null) {
    const cx = S.chainTail.x * W, cy = S.chainTail.y * H;
    octx.save();
    octx.strokeStyle = $('ink').value;
    octx.lineWidth = 2.5;
    octx.beginPath();
    octx.arc(cx, cy, 10, 0, Math.PI * 2);
    octx.stroke();
    octx.fillStyle = $('ink').value;
    octx.beginPath();
    octx.arc(cx, cy, 4, 0, Math.PI * 2);
    octx.fill();
    octx.restore();
  }
  if (S.magicSel) {
    if (S.magicSel.isRaster && S.magicSel.highlight) {
      octx.save();
      octx.drawImage(S.magicSel.highlight, 0, 0, W, H);
      octx.restore();
    } else if (S.magicSel.strokes?.length) {
      octx.save();
      octx.strokeStyle = '#7c3aed';
      octx.shadowColor = '#7c3aed';
      octx.shadowBlur = 14;
      octx.globalAlpha = 0.72;
      S.magicSel.strokes.forEach(s => drawStroke(octx, { ...s, color: '#7c3aed', fill: null }));
      octx.restore();
    }
  }
  octx.restore();
}
fn.renderOverlay = renderOverlay;

// ---------------------------------------------------------------- Moment backdrop raster-to-vector tracing
const TRACE_SIDE = 640;

function zhangSuen(mask, w, h) {
  const at = (x, y) => mask[y * w + x];
  for (let changed = true; changed;) {
    changed = false;
    for (const pass of [0, 1]) {
      const drop = [];
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          if (!at(x, y)) continue;
          const n = [at(x, y - 1), at(x + 1, y - 1), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1), at(x - 1, y + 1), at(x - 1, y), at(x - 1, y - 1)];
          const b = n.reduce((a, v) => a + v, 0);
          if (b < 2 || b > 6) continue;
          let a = 0;
          for (let i = 0; i < 8; i++) if (!n[i] && n[(i + 1) % 8]) a++;
          if (a !== 1) continue;
          if (pass === 0 ? n[0] * n[2] * n[4] || n[2] * n[4] * n[6] : n[0] * n[2] * n[6] || n[0] * n[4] * n[6]) continue;
          drop.push(y * w + x);
        }
      }
      for (const i of drop) mask[i] = 0;
      if (drop.length) changed = true;
    }
  }
  return mask;
}

function simplifyChain(points, epsilon) {
  if (points.length < 3) return points;
  const [a, b] = [points[0], points[points.length - 1]];
  const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
  let far = 0, at = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = len > 1e-6 ? Math.abs(dy * points[i][0] - dx * points[i][1] + b[0] * a[1] - b[1] * a[0]) / len : Math.hypot(points[i][0] - a[0], points[i][1] - a[1]);
    if (d > far) { far = d; at = i; }
  }
  if (far <= epsilon) return [a, b];
  return [...simplifyChain(points.slice(0, at + 1), epsilon).slice(0, -1), ...simplifyChain(points.slice(at), epsilon)];
}

async function pictureStrokes(blob, flags, { box = null, budget = MAX_POINTS * 0.6 } = {}) {
  const bitmap = await createImageBitmap(blob);
  const k = Math.min(1, TRACE_SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(16, Math.round(bitmap.width * k)), h = Math.max(16, Math.round(bitmap.height * k));
  const sheet = document.createElement('canvas');
  sheet.width = w;
  sheet.height = h;
  const g = sheet.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, w, h);
  g.drawImage(bitmap, 0, 0, w, h);
  const px = g.getImageData(0, 0, w, h).data;
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) lum[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  let mask = new Uint8Array(w * h);
  let dark = 0;
  for (let i = 0; i < w * h; i++) if (lum[i] < 110) { mask[i] = 1; dark++; }
  if (dark < w * h * 0.003 || dark > w * h * 0.45) {
    mask = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const L = (dx, dy) => lum[(y + dy) * w + x + dx];
        const gx = -L(-1, -1) + L(1, -1) - 2 * L(-1, 0) + 2 * L(1, 0) - L(-1, 1) + L(1, 1);
        const gy = -L(-1, -1) - 2 * L(0, -1) - L(1, -1) + L(-1, 1) + 2 * L(0, 1) + L(1, 1);
        if (Math.hypot(gx, gy) > 120) mask[y * w + x] = 1;
      }
    }
  }
  for (let x = 0; x < w; x++) { mask[x] = 0; mask[(h - 1) * w + x] = 0; }
  for (let y = 0; y < h; y++) { mask[y * w] = 0; mask[y * w + w - 1] = 0; }
  const inkPixels = mask.reduce((a, v) => a + v, 0);
  const skeleton = zhangSuen(mask.slice(), w, h);
  const bonePixels = Math.max(1, skeleton.reduce((a, v) => a + v, 0));
  const thick = clampTo(inkPixels / bonePixels, 1, 14);
  const N = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
  const on = (x, y) => x >= 0 && y >= 0 && x < w && y < h && skeleton[y * w + x] === 1;
  const runs = i => {
    const x = i % w, y = (i - x) / w;
    let n = 0;
    for (let j = 0; j < 8; j++) if (!on(x + N[j][0], y + N[j][1]) && on(x + N[(j + 1) % 8][0], y + N[(j + 1) % 8][1])) n++;
    return n;
  };
  const kind = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (skeleton[i]) { const r = runs(i); kind[i] = r >= 3 ? 3 : r <= 1 ? 2 : 1; }
  const seen = new Uint8Array(w * h);
  const chains = [];
  const walk = (from, first) => {
    const start = from, sx = from % w, sy = (from - sx) / w;
    const chain = [[sx, sy]];
    let i = first;
    for (;;) {
      const x = i % w, y = (i - x) / w;
      chain.push([x, y]);
      if (kind[i] === 3) break;
      seen[i] = 1;
      let next = -1;
      for (const [dx, dy] of N) {
        const j = (y + dy) * w + x + dx;
        if (on(x + dx, y + dy) && kind[j] === 3 && j !== start && !(Math.abs(x + dx - sx) <= 1 && Math.abs(y + dy - sy) <= 1 && chain.length < 4)) { next = j; break; }
      }
      if (next >= 0) { i = next; continue; }
      for (const straight of [true, false]) {
        for (const [dx, dy] of N) {
          if ((dx && dy) === straight) continue;
          const j = (y + dy) * w + x + dx;
          if (on(x + dx, y + dy) && !seen[j] && j !== from) { next = j; break; }
        }
        if (next >= 0) break;
      }
      if (next < 0) break;
      from = -1;
      i = next;
    }
    const [a, b] = [chain[0], chain[chain.length - 1]];
    if (chain.length > 8 && Math.abs(a[0] - b[0]) <= 1 && Math.abs(a[1] - b[1]) <= 1) chain.push(a);
    return chain;
  };
  const firstSteps = i => {
    const x = i % w, y = (i - x) / w;
    return N.map(([dx, dy]) => (y + dy) * w + x + dx).filter((j, idx) => on(x + N[idx][0], y + N[idx][1]) && !seen[j] && kind[j] !== 3);
  };
  for (let i = 0; i < w * h; i++) if (kind[i] === 2 && !seen[i]) { seen[i] = 1; const [j] = firstSteps(i); chains.push(j === undefined ? [[i % w, (i - i % w) / w]] : walk(i, j)); }
  for (let i = 0; i < w * h; i++) if (kind[i] === 3) for (const j of firstSteps(i)) if (!seen[j]) chains.push(walk(i, j));
  for (let i = 0; i < w * h; i++) if (kind[i] === 1 && !seen[i]) { seen[i] = 1; const [j] = firstSteps(i); if (j !== undefined) chains.push(walk(i, j)); }
  const heading = (chain, atEnd) => {
    const c = atEnd ? chain.slice().reverse() : chain;
    const a = c[0], b = c[Math.min(c.length - 1, 6)];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [(b[0] - a[0]) / d, (b[1] - a[1]) / d];
  };
  const parts = chains.filter(chain => chain.length);
  const tip = (c, e) => (e ? parts[c][parts[c].length - 1] : parts[c][0]);
  const cells = new Map();
  parts.forEach((chain, c) => { if (chain.length >= 6) for (const e of [0, 1]) { const [x, y] = tip(c, e), key = `${x >> 2},${y >> 2}`; cells.set(key, [...(cells.get(key) || []), [c, e]]); } });
  const pairs = [];
  for (const [key, here] of cells) {
    const [cx, cy] = key.split(',').map(Number);
    for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) {
      for (const [c1, e1] of here) for (const [c2, e2] of cells.get(`${gx},${gy}`) || []) {
        if (c1 >= c2) continue;
        const [p, q] = [tip(c1, e1), tip(c2, e2)];
        if (Math.abs(p[0] - q[0]) > 2 || Math.abs(p[1] - q[1]) > 2) continue;
        const [ha, hb] = [heading(parts[c1], e1), heading(parts[c2], e2)];
        const straight = -(ha[0] * hb[0] + ha[1] * hb[1]);
        if (straight > 0.8) pairs.push([straight, c1, e1, c2, e2]);
      }
    }
  }
  const partner = new Map();
  for (const [, c1, e1, c2, e2] of pairs.sort((a, b) => b[0] - a[0])) {
    if (partner.has(`${c1},${e1}`) || partner.has(`${c2},${e2}`)) continue;
    partner.set(`${c1},${e1}`, [c2, e2]); partner.set(`${c2},${e2}`, [c1, e1]);
  }
  const used = new Uint8Array(parts.length);
  const follow = (c, e) => {
    const line = [];
    while (c !== undefined && !used[c]) {
      used[c] = 1;
      line.push(...(e ? parts[c].slice().reverse() : parts[c]));
      [c, e] = partner.get(`${c},${1 - e}`) || [];
    }
    return line;
  };
  let lines = [];
  parts.forEach((_, c) => { if (!used[c]) for (const e of [0, 1]) if (!used[c] && !partner.has(`${c},${e}`)) lines.push(follow(c, e)); });
  parts.forEach((_, c) => { if (!used[c]) lines.push(follow(c, 0)); });
  const loose = ([x, y]) => kind[y * w + x] === 2;
  lines = lines.filter(chain => chain.length >= 6 || (loose(chain[0]) && loose(chain[chain.length - 1])))
    .map(chain => (chain.length > 1 ? chain : [chain[0], chain[0]]));
  const area = box || { x: W * 0.15, y: H * 0.15, w: W * 0.7, h: H * 0.7 };
  const fit = Math.min(area.w / w, area.h / h), ox = area.x + (area.w - w * fit) / 2, oy = area.y + (area.h - h * fit) / 2;
  const hex = v => v.toString(16).padStart(2, '0');
  let epsilon = 1.2;
  let strokes = [];
  for (let tries = 0; tries < 5; tries++, epsilon *= 1.8) {
    strokes = lines.map(chain => {
      let r = 0, gg = 0, b = 0;
      for (const [x, y] of chain) { const j = (y * w + x) * 4; r += px[j]; gg += px[j + 1]; b += px[j + 2]; }
      const n = chain.length, color = `#${hex(Math.round(r / n))}${hex(Math.round(gg / n))}${hex(Math.round(b / n))}`;
      return {
        color, width: clampTo(Math.round(thick * fit * 10) / 10, 1, 24), seq: 0, ...flags,
        points: simplifyChain(chain, epsilon).map(([x, y]) => ({ x: r4((ox + x * fit) / W), y: r4((oy + y * fit) / H), pressure: 0.5 })),
      };
    }).sort((a, b) => b.points.length - a.points.length);
    if (countPoints(strokes) <= budget) break;
  }
  return strokes.slice(0, Math.min(600, MAX_STROKES - allStrokes().length));
}

// ---------------------------------------------------------------- Tray, compare button & tools sync
function trayButton(label, title, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.innerHTML = label;
  button.dataset.tip = title;
  button.addEventListener('click', handler);
  return button;
}

const KIND_TOOL = { sketch: 'spark-now', moment: 'moment-now', refine: 'refine-now' };
function syncAiTools() {
  for (const [kind, id] of Object.entries(KIND_TOOL)) {
    const mine = S.sparks.filter(spark => spark.kind === kind);
    if (kind !== 'sketch' || mine.length) $(id).classList.toggle('working', mine.some(spark => spark.status === 'pending'));
    $(id).classList.toggle('ready', mine.some(spark => spark.status === 'ready'));
  }
}

export function renderTray() {
  syncAiTools();
  renderStarters();
  const ready = activeSpark();
  if (S.trayTimer && !ready) return;
  clearTimeout(S.trayTimer);
  S.trayTimer = null;
  const tray = $('spark-tray');
  tray.replaceChildren();
  tray.classList.remove('error');
  const pending = pendingCount();
  if (!ready && !pending && S.magicBusy) {
    tray.hidden = false;
    tray.append(el('span', 'tray-note pending', '\u2726 MagicTouch is isolating that object\u2026'));
    return;
  }
  if (!ready && !pending && S.magicSel) {
    tray.hidden = false;
    const what = S.magicSel.isRaster ? 'Object selected' : `${plural(S.magicSel.strokes.length, 'stroke')} selected`;
    tray.append(
      el('span', 'tray-note', `\u2726 ${what} on \u201c${S.magicSel.layerName}\u201d`),
      trayButton('\u2726 Lift to new layer <kbd>\u23ce</kbd>', 'Lift to new layer|Extract this object onto its own layer (keeps the original untouched).', () => fn.liftMagicToLayer?.({ cutOriginal: false })),
      trayButton('\u2702 Cut &amp; lift', 'Cut & lift|Extract onto a new layer and remove it from the original layer.', () => fn.liftMagicToLayer?.({ cutOriginal: true })),
      trayButton('\u25ce Find similar', 'Find similar|Search your Voyage library using just this extracted object.', () => fn.searchMagicCutout?.()),
      trayButton('Cancel <kbd>Esc</kbd>', 'Cancel selection', () => fn.clearMagicSel?.()),
    );
    return;
  }
  if (!ready && !pending && S.tool === 'place' && S.placing) {
    tray.hidden = false;
    tray.textContent = `\u25c6 Drag a box where "${S.placing.name}" goes, or tap to drop it at full size. Esc cancels.`;
    return;
  }
  if (!ready && !pending) { tray.hidden = true; return; }
  tray.hidden = false;
  if (ready) {
    const note = document.createElement('span');
    note.className = 'tray-note';
    note.append(el('b', '', 'Preview'), ` \u00b7 ${ready.result.note || 'AI draft'} \u00b7 nothing changes until you keep it`);
    if (ready.kind === 'refine') {
      const plan = el('code', 'tray-plan', planCode(ready.result));
      plan.dataset.tip = 'The plan|What AI asked for, as code: each edit names an operation and the strokes it runs on (S = stroke number). The studio\u2019s geometry does the drawing.';
      note.append(plan);
    }
    const keep = {
      sketch: ['Use sketch', 'Use sketch \u00b7 Enter|Adds it as a faint layer under your ink.'],
      refine: ['Keep it', `Keep it \u00b7 Enter|${ready.kind === 'refine' ? editSummary(ready.result) : ''}. Code applied AI\u2019s plan to your own strokes. Undo brings the old one back.`],
      moment: ['Keep backdrop', 'Keep backdrop \u00b7 Enter|The backdrop, traced into lines on its own bottom layer. Your drawing is untouched; the color picture is kept with the asset.'],
    }[ready.kind];
    tray.append(
      note,
      trayButton(`${keep[0]} <kbd>\u23ce</kbd>`, keep[1], acceptSpark),
      ...(ready.kind === 'moment' ? [trayButton('\u2913 PNG', 'Color picture|Download the full-color moment.', () => fn.downloadPicture?.(ready.result.image, `${$('title').value.trim() || 'Underdraw'} ${ready.prompt}`))] : []),
      ...(ready.kind !== 'sketch' ? [compareButton()] : []),
      trayButton('\u21bb', 'Another try|Same request, a new attempt.', retrySpark),
      trayButton('Skip <kbd>Esc</kbd>', 'Skip \u00b7 Esc|Your drawing stays exactly as it was.', dismissSpark),
    );
    const queued = S.sparks.filter(spark => spark.status === 'ready').length - 1;
    if (queued > 0 || pending) {
      const more = document.createElement('span');
      more.className = 'tray-more';
      more.textContent = [queued > 0 ? `+${queued} ready` : '', pending ? `${pending} working` : ''].filter(Boolean).join(' \u00b7 ');
      tray.append(more);
    }
  } else {
    const note = document.createElement('span');
    note.className = 'tray-note pending';
    const working = S.sparks.find(spark => spark.status === 'pending');
    const one = pending === 1 && {
      refine: working.prompt === QUICK_REFINE ? '\u2726 Refining your lines\u2026 keep drawing' : `\u2726 Refining: \u201c${working.label}\u201d\u2026 keep drawing`,
      sketch: `\u2726 Sketching \u201c${working.prompt}\u201d in blue pencil\u2026 keep drawing`,
      moment: `\ud83c\udfac Building the moment: \u201c${working.prompt}\u201d\u2026 keep drawing`,
    }[working.kind];
    note.textContent = one || `\u2726 AI is on it${pending > 1 ? ` (${pending})` : ''}\u2026 keep drawing`;
    tray.append(note);
  }
}
fn.renderTray = renderTray;

function compareButton() {
  const button = trayButton('\ud83d\udc41 <span class="long">Hold to compare</span><span class="short">Peek</span>', 'Hold to compare|Press and hold to see your drawing without this preview.', () => {});
  const peek = on => { S.peeking = on; button.classList.toggle('held', on); renderOverlay(); };
  button.addEventListener('pointerdown', event => { event.preventDefault(); button.setPointerCapture?.(event.pointerId); peek(true); });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(type, () => peek(false));
  button.addEventListener('keydown', event => { if (event.key === ' ' && !event.repeat) { event.preventDefault(); peek(true); } });
  button.addEventListener('keyup', event => { if (event.key === ' ') peek(false); });
  return button;
}

function undoable(text) {
  message('drawing-status', text, false, [{ label: '\u21b6 Undo', tip: 'Undo \u00b7 Cmd/Ctrl+Z', run: () => { fn.undo?.(); message('drawing-status', 'Undone.'); } }]);
}

export function flashTray(text, error = false) {
  clearTimeout(S.trayTimer);
  const tray = $('spark-tray');
  tray.hidden = false;
  tray.classList.toggle('error', error);
  tray.textContent = text;
  S.trayTimer = setTimeout(() => { S.trayTimer = null; renderTray(); }, error ? 5000 : 2600);
}
fn.flashTray = flashTray;

export const startRefineFlow = () => openRefinePick();
export async function refineAsset(item) {
  await fn.openAsset?.(item.id);
  if (S.editing?.kind === 'asset' && S.editing.id === item.id) $('refine-now').click();
}
fn.startRefineFlow = startRefineFlow;
fn.refineAsset = refineAsset;

// ---------------------------------------------------------------- bind AI UI events
export function initAiFlows() {
  $('spark-now').addEventListener('click', () => ($('spark-card').hidden ? openSpark() : closeSpark()));
  $('starter-spark').addEventListener('click', () => openSpark());
  $('spark-close').addEventListener('click', closeSpark);
  $('spark-again').addEventListener('click', dealSpark);
  $('spark-card').addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); closeSpark(); $('spark-now').focus(); } });
  $('spark-go').addEventListener('click', () => {
    if (!idea) return;
    keepIdea();
    if (S.tool !== 'pen' && S.tool !== 'eraser' && S.tool !== 'stamp') setTool('pen');
    flashTray(railed() ? '\u270f\ufe0f Your turn. The brief stays beside the paper.' : '\u270f\ufe0f Your turn. The spark stays pinned above the canvas.');
  });
  $('spark-sketch').addEventListener('click', () => {
    if (!idea) return;
    startSpark('sketch', keepIdea().slice(0, 200));
    canvas.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('flow-stop').addEventListener('click', () => { $('flow-banner').hidden = true; });
  canvas.addEventListener('pointerdown', () => {
    if (!railed()) {
      if (!$('refine-pick').hidden) closeRefinePick();
      if (!$('moment-pick').hidden) closeMoment();
    }
    if (!$('spark-card').hidden) {
      if (idea) keepIdea();
      else if (!railed()) closeSpark();
    }
  });

  const railWatch = new MutationObserver(dockPanels);
  for (const id of AI_PANELS) railWatch.observe($(id), { attributes: true, attributeFilter: ['hidden'] });
  wideScreen.addEventListener('change', dockPanels);
  dockPanels();
  $('ai-rail-close').addEventListener('click', () => { closeSpark(); closeRefCard(); closeRefinePick(); closeMoment(); });

  for (const mode of Object.keys(PICK)) {
    $(PICK[mode].button).addEventListener('click', () => {
      $(PICK[mode].button).blur();
      !$('refine-pick').hidden && pickMode === mode ? closeRefinePick() : openRefinePick(mode);
    });
  }
  $('refine-cancel').addEventListener('click', closeRefinePick);
  $('refine-close').addEventListener('click', closeRefinePick);
  $('moment-close').addEventListener('click', closeMoment);
  $('refine-new-layer').addEventListener('change', () => {
    const choices = [...S.layers].reverse().filter(l => l.visible && l.strokes.some(s => !s.erase));
    syncRefineCombineUI(choices);
  });
  $('refine-all-layers').addEventListener('click', () => {
    const choices = [...S.layers].reverse().filter(l => l.visible && l.strokes.some(s => !s.erase));
    if (!choices.length) return;
    const allOn = choices.every(l => refineSelected.has(l.id));
    refineSelected.clear();
    if (allOn) refineSelected.add((refineTarget() || choices[0]).id);
    else choices.forEach(l => refineSelected.add(l.id));
    for (const opt of $('refine-options').children) {
      opt.setAttribute('aria-checked', String(refineSelected.has(Number(opt.dataset.layerId))));
    }
    syncRefineCombineUI(choices);
  });
  $('refine-pick').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeRefinePick(); } });
  $('refine-pick').addEventListener('submit', event => {
    event.preventDefault();
    const how = $('refine-how').value.trim().replace(/\s+/g, ' ').slice(0, 120);
    if (pickMode === 'reference' && how.length < 2) { $('refine-how').focus(); return; }
    closeRefinePick();
    if (pickMode === 'reference') {
      const pickedAt = S.layers.findIndex(item => item.id === refinePicked);
      const layer = [S.layers[pickedAt]].find(item => item && item.visible && inked(item));
      if (!layer) { flashTray('That layer is gone or empty. Try again.', true); return; }
      S.activeId = layer.id;
      renderLayersPanel();
      openRefCard(how, layer);
      return;
    }
    const selectedLayers = S.layers.filter(item => item.visible && refineSelected.has(item.id) && item.strokes.some(s => !s.erase));
    if (!selectedLayers.length) { flashTray('Those layers are gone or empty. Try again.', true); return; }
    const makeNewLayer = selectedLayers.length > 1 || $('refine-new-layer').checked;
    if (makeNewLayer) {
      const names = selectedLayers.map(l => l.name).join(' + ');
      const combinePrompt = selectedLayers.length > 1
        ? `Combine and harmonize these layers (${names}) into one cohesive drawing: ${how.length >= 3 ? how : 'align shapes, smooth rough lines, close gaps, keep every intentional detail'}`
        : (how.length >= 3 ? `${how}. Keep everything else exactly as drawn: details, pose, proportions, style, colors.` : QUICK_REFINE);
      flashTray(`\u2726 Combining ${selectedLayers.length > 1 ? `${selectedLayers.length} layers` : `\u201c${selectedLayers[0].name}\u201d`} onto a new layer\u2026 keep drawing.`);
      startSpark('refine', combinePrompt, how.length >= 3 ? how : (selectedLayers.length > 1 ? `combine ${selectedLayers.length} layers` : 'clean up the lines'), { sourceLayers: selectedLayers, newLayer: true });
      return;
    }
    const layer = selectedLayers[0];
    S.activeId = layer.id;
    renderLayersPanel();
    flashTray(`\u2726 Refining ${refinedLabel(layer)}${how ? `: \u201c${how}\u201d` : ''}\u2026 keep drawing.`);
    startSpark('refine', how.length >= 3 ? `${how}. Keep everything else exactly as drawn: details, pose, proportions, style, colors.` : QUICK_REFINE,
      how.length >= 3 ? how : 'clean up the lines');
  });

  // Swipe-down to dismiss mobile bottom sheets
  for (const [id, closeFn] of [['spark-card', closeSpark], ['ref-card', closeRefCard], ['refine-pick', closeRefinePick], ['moment-pick', closeMoment]]) {
    let sheetSwipe = null;
    $(id).addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse' || window.innerWidth >= 1024) return;
      if (event.target.closest('input, button, select, textarea')) return;
      sheetSwipe = { y: event.clientY, dy: 0 };
    });
    $(id).addEventListener('pointermove', event => {
      if (!sheetSwipe) return;
      sheetSwipe.dy = Math.max(0, event.clientY - sheetSwipe.y);
      if (sheetSwipe.dy > 8) $(id).style.transform = `translateY(${sheetSwipe.dy}px)`;
    });
    const endSwipe = () => {
      if (!sheetSwipe) return;
      const close = sheetSwipe.dy > 85;
      $(id).style.transform = '';
      if (close) closeFn();
      sheetSwipe = null;
    };
    $(id).addEventListener('pointerup', endSwipe);
    $(id).addEventListener('pointercancel', endSwipe);
  }

  $('moment-now').addEventListener('click', () => { $('moment-now').blur(); $('moment-pick').hidden ? openMoment() : closeMoment(); });
  $('moment-cancel').addEventListener('click', closeMoment);
  $('moment-pick').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMoment(); } });
  $('moment-pick').addEventListener('submit', event => {
    event.preventDefault();
    const prompt = $('moment-how').value.trim().replace(/\s+/g, ' ').slice(0, 200);
    if (prompt.length < 3) { $('moment-how').focus(); return; }
    closeMoment();
    $('moment-how').value = '';
    flashTray(`\ud83c\udfac Putting it ${prompt}\u2026 your lines stay exactly as drawn. Keep drawing.`);
    startSpark('moment', prompt);
  });

  $('ref-close').addEventListener('click', closeRefCard);
  $('ref-again').addEventListener('click', () => {
    if (!currentRef) return;
    const layer = S.layers.find(l => l.id === currentRef.layerId) || refineTarget(true);
    if (layer) openRefCard(currentRef.prompt, layer);
  });
  $('ref-keep').addEventListener('click', () => {
    if (!currentRef?.spark_id || currentRef.kept) return;
    currentRef.kept = true;
    S.keptSparks.push(currentRef.spark_id);
    $('ref-keep').textContent = '\u2713 Kept for asset';
    $('ref-keep').disabled = true;
    flashTray('Reference kept! It will join this asset\u2019s Sparks shelf when you save.');
  });
  $('ref-upload').addEventListener('click', () => $('ref-photo-file').click());
  $('ref-photo-file').addEventListener('change', () => {
    const file = $('ref-photo-file').files[0];
    $('ref-photo-file').value = '';
    if (!file) return;
    const url = URL.createObjectURL(file);
    currentRef = { prompt: file.name.replace(/\.\w+$/, ''), layerId: S.activeId, spark_id: null, image: url, kept: false };
    $('ref-kicker').textContent = 'Reference \u00b7 Your photo';
    $('ref-title').textContent = currentRef.prompt;
    $('ref-img').src = url;
    $('ref-img').hidden = false;
    $('ref-loading').hidden = true;
    $('ref-keep').disabled = true;
    $('ref-keep').textContent = 'Local photo';
    $('ref-card').hidden = false;
    $('reference-now').setAttribute('aria-expanded', 'true');
  });
}
