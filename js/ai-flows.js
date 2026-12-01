import {
  $, S, W, H, DENSITY, octx, canvas, MAX_STROKES, MAX_POINTS, MAX_LAYERS, MAX_PENDING_SPARKS,
  el, plural, clampTo, r4, message, countPoints, allStrokes, activeLayer, recount,
  logEvent, newLayer, nextSeq, postJSON, fn,
} from './core.js';
import {
  inked, hasInk, docLayers, paintStack, paintLayer, drawStroke, rebuildAll, rasterImage,
} from './render.js';
import {
  pushUndo, renderLayersPanel, shapeStroke, layerBounds, inkBounds, isScenery,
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

// ---------------------------------------------------------------- Refine Studio & Reference: preview first, refine on your terms
const BLUE_PENCIL = '#4f8fe6';
const QUICK_REFINE = 'Clean up rough lines into smoother, more confident strokes, close tiny accidental gaps, and keep every intentional detail, expression, pose, proportions, style, and colors.';
const REFINE_IDEAS = [
  { label: 'Clean & smooth', prompt: '' },
  { label: 'More catlike', prompt: 'make it more catlike' },
  { label: 'Rounder & cuter', prompt: 'make it rounder, cuter, with expressive eyes' },
  { label: 'Fiercer look', prompt: 'give it a fierce, intense expression and sharper features' },
  { label: 'Sharper angles', prompt: 'make shapes crisper with bold geometric angles' },
  { label: 'Bolder ink', prompt: 'make main outlines bolder and taper fine details' },
];
const PICK = {
  refine: {
    button: 'refine-now', title: 'Refine studio', go: '\u2726 Preview refinement', required: false,
    placeholder: 'How? e.g. \u201cmake it more catlike\u201d, \u201crounder head\u201d, or leave blank to clean up\u2026',
    note: 'Preview first \u2014 nothing changes on your layer until you click Refine now.',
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
const refineKind = layer => (layer.raster && !layer.strokes.some(s => !s.erase) ? 'raster' : layer.asset ? 'asset' : 'drawing');

const STAGE_W = 500;
const STAGE_H = 325;
let stageCtx = null;

const refineState = {
  mode: 'strokes',     // 'strokes' | 'sculpt' | 'polish'
  view: 'split',       // 'split' | 'after' | 'diff' | 'before'
  splitX: 0.5,
  strength: 1.0,
  polishStrength: 0.75,
  polishClose: true,
  polishTaper: false,
  sculptAs: 'strokes', // 'strokes' | 'guide' | 'raster'
  disabledSteps: new Set(),
  keepOld: new Set(),  // step indexes whose auto-erased leftover lines the artist chose to keep
  hoverStep: -1,
  applying: false,
};

function ensureStageCtx() {
  if (stageCtx) return stageCtx;
  const stage = $('refine-stage');
  if (!stage) return null;
  stage.width = Math.round(STAGE_W * DENSITY);
  stage.height = Math.round(STAGE_H * DENSITY);
  stageCtx = stage.getContext('2d');
  stageCtx.setTransform(DENSITY, 0, 0, DENSITY, 0, 0);
  return stageCtx;
}

const currentRefineSpark = () => S.sparks.find(s => s.kind === 'refine' && s.status === 'ready')
  || S.sparks.find(s => s.kind === 'refine' && s.status === 'pending') || null;

function refineChoices(mode = pickMode, subMode = refineState.mode) {
  const allowRaster = mode === 'reference' || subMode === 'sculpt';
  return [...S.layers].reverse().filter(layer => layer.visible && (allowRaster ? inked(layer) : layer.strokes.some(stroke => !stroke.erase)));
}

function renderRefineLayerList(choices) {
  const label = pickMode === 'reference'
    ? {
      drawing: ['\u270f\ufe0f', 'match this layer\u2019s style'],
      asset: ['\u25c6', 'match this placed asset\u2019s style'],
      raster: ['\ud83d\uddbc\ufe0f', 'match this imported layer\u2019s style'],
    }
    : {
      drawing: ['\u270f\ufe0f', 'your hand-drawn strokes'],
      asset: ['\u25c6', 'placed asset \u00b7 library original stays untouched'],
      raster: ['\ud83d\uddbc\ufe0f', 'pixel layer \u00b7 Visual Sculpt refines it'],
    };
  $('refine-options').replaceChildren(...choices.map(layer => {
    const [icon, what] = label[refineKind(layer)];
    const option = el('button', 'refine-option');
    option.type = 'button';
    option.dataset.layerId = String(layer.id);
    option.setAttribute('role', pickMode === 'refine' ? 'checkbox' : 'radio');
    option.setAttribute('aria-checked', String(pickMode === 'refine' ? refineSelected.has(layer.id) : layer.id === refinePicked));
    const words = el('span');
    words.append(el('b', '', `${icon} ${layer.name}`), el('small', '', what));
    option.append(refineThumb(layer), words);
    option.addEventListener('click', () => {
      if (pickMode === 'refine') {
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
        renderOverlay();
      } else {
        refinePicked = layer.id;
        for (const other of $('refine-options').children) other.setAttribute('aria-checked', String(other === option));
      }
    });
    option.addEventListener('dblclick', () => $('refine-pick').requestSubmit());
    return option;
  }));
}

function syncRefineCombineUI(choices = refineChoices()) {
  const isRefine = pickMode === 'refine';
  $('refine-modes').hidden = !isRefine;
  $('refine-combine-row').hidden = !isRefine;
  $('refine-options').hidden = isRefine && choices.length <= 1;
  if (!isRefine) {
    $('refine-prompt-wrap').hidden = false;
    $('refine-chips').hidden = true;
    $('refine-preview-box').hidden = true;
    $('refine-apply').hidden = true;
    $('refine-go').hidden = false;
    return;
  }
  $('refine-pick-title').textContent = choices.length > 1
    ? 'Refine & combine studio'
    : `Refine studio${choices[0] ? ` \u00b7 ${choices[0].name}` : ''}`;
  const count = choices.filter(l => refineSelected.has(l.id)).length;
  const multi = count >= 2;
  const newCheck = $('refine-new-layer');
  if (multi) {
    newCheck.checked = true;
    newCheck.disabled = true;
  } else {
    newCheck.disabled = false;
  }
  $('refine-all-layers').hidden = choices.length < 2;
  $('refine-all-layers').textContent = count === choices.length ? 'Just active' : `Select all (${choices.length})`;
  syncRefineWorkbench();
}

function refineThumb(layer) {
  const thumb = document.createElement('canvas');
  thumb.width = 128;
  thumb.height = 84;
  const t = thumb.getContext('2d');
  t.fillStyle = '#ffffff';
  t.fillRect(0, 0, 128, 84);
  const b = layerBounds({ ...layer, strokes: layer.strokes.filter(stroke => !stroke.erase) }) || { x: 0, y: 0, w: W, h: H };
  const sheet = layerCanvas(layer.id), k = sheet.width / W, pad = 6;
  const fit = Math.min((128 - pad * 2) / Math.max(1, b.w), (84 - pad * 2) / Math.max(1, b.h));
  const w = b.w * fit, h = b.h * fit;
  t.drawImage(sheet, b.x * k, b.y * k, b.w * k, b.h * k, (128 - w) / 2, (84 - h) / 2, w, h);
  return thumb;
}

function setRefineMode(nextMode) {
  refineState.mode = nextMode;
  const choices = refineChoices('refine', nextMode);
  if (choices.length) {
    for (const id of [...refineSelected]) if (!choices.some(l => l.id === id)) refineSelected.delete(id);
    if (!refineSelected.size) {
      const first = refineTarget(nextMode === 'sculpt') || choices[0];
      refinePicked = first.id;
      refineSelected.add(first.id);
    }
    renderRefineLayerList(choices);
  }
  document.querySelectorAll('#refine-modes [data-refine-mode]').forEach(btn => {
    btn.setAttribute('aria-selected', String(btn.dataset.refineMode === nextMode));
  });
  syncRefineCombineUI(choices);
  renderOverlay();
}

function setRefineView(view) {
  refineState.view = view;
  document.querySelectorAll('#refine-views [data-refine-view]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.refineView === view));
  });
  syncRefineWorkbench();
  renderOverlay();
}

function setSplitPosition(normX) {
  refineState.splitX = clampTo(normX, 0.04, 0.96);
  $('refine-stage-split')?.style.setProperty('--split', String(refineState.splitX));
  $('refine-curtain-line')?.style.setProperty('--split', String(refineState.splitX));
  renderRefineStage();
  renderOverlay();
}

export function openRefinePick(mode = 'refine') {
  if (S.offline && mode !== 'refine') { flashTray(OFFLINE_NOTE, true); return; }
  if (mode === 'reference' && S.sparks.some(spark => spark.kind === 'reference' && spark.status === 'pending')) {
    flashTray('\u270b A reference is on its way. Keep drawing.');
    return;
  }
  let subMode = S.offline && mode === 'refine' ? 'polish' : refineState.mode;
  let choices = refineChoices(mode, subMode);
  if (mode === 'refine' && !choices.length && !S.offline) {
    const sculptChoices = refineChoices('refine', 'sculpt');
    if (sculptChoices.length) {
      subMode = 'sculpt';
      refineState.mode = 'sculpt';
      choices = sculptChoices;
    }
  }
  if (!choices.length) {
    flashTray(mode === 'refine' ? 'Draw or import something on a visible layer first, then \u2726 Refine previews edits.'
      : 'Draw something first: a reference matches your style.', true);
    return;
  }
  if (!railed()) closeSpark();
  closeMoment();
  pickMode = mode;
  const text = PICK[mode];
  $('refine-pick-title').textContent = mode === 'refine'
    ? (choices.length > 1 ? 'Refine & combine studio' : 'Refine studio')
    : text.title;
  $('refine-how').placeholder = text.placeholder;
  $('refine-how').required = text.required;
  $('refine-how').minLength = text.required ? 2 : 0;

  const existing = mode === 'refine' ? currentRefineSpark() : null;
  if (existing) {
    refineState.mode = existing.result?.mode === 'sculpt' || existing.reqMode === 'sculpt' ? 'sculpt' : 'strokes';
    refineSelected.clear();
    if (existing.combine?.sourceIds?.length) existing.combine.sourceIds.forEach(id => refineSelected.add(id));
    else if (existing.layerId) refineSelected.add(existing.layerId);
    if (!refineSelected.size) refineSelected.add(choices[0].id);
    refinePicked = [...refineSelected][0];
    $('refine-new-layer').checked = !!existing.combine?.newLayer;
    if (existing.rawHow !== undefined) $('refine-how').value = existing.rawHow;
  } else {
    refineState.mode = subMode;
    const first = refineTarget(subMode === 'sculpt') || choices[0];
    refinePicked = first.id;
    refineSelected.clear();
    refineSelected.add(first.id);
    $('refine-new-layer').checked = false;
    $('refine-new-layer').disabled = false;
    $('refine-how').value = '';
  }

  document.querySelectorAll('#refine-modes [data-refine-mode]').forEach(btn => {
    btn.setAttribute('aria-selected', String(btn.dataset.refineMode === refineState.mode));
    if (btn.dataset.refineMode !== 'polish') btn.disabled = S.offline;
  });
  $('refine-chips').replaceChildren(...REFINE_IDEAS.map(item => {
    const chip = el('button', 'refine-chip', item.label);
    chip.type = 'button';
    chip.addEventListener('click', () => {
      $('refine-how').value = item.prompt;
      syncRefineWorkbench();
      if (!S.offline) $('refine-pick').requestSubmit();
    });
    return chip;
  }));

  renderRefineLayerList(choices);
  syncRefineCombineUI(choices);
  $('refine-pick').hidden = false;
  for (const m of Object.keys(PICK)) $(PICK[m].button).setAttribute('aria-expanded', String(m === mode));
  fn.syncDrawerScrim?.();
  renderOverlay();
  if (mode === 'reference' || refineState.mode !== 'polish') $('refine-how').focus({ preventScroll: true });
}

export function closeRefinePick({ discard = false } = {}) {
  if (discard) {
    const existing = currentRefineSpark();
    if (existing) {
      S.sparks.splice(S.sparks.indexOf(existing), 1);
    }
  }
  refineState.hoverStep = -1;
  $('refine-pick').hidden = true;
  for (const mode of Object.keys(PICK)) $(PICK[mode].button).setAttribute('aria-expanded', 'false');
  fn.syncDrawerScrim?.();
  renderOverlay();
  renderTray();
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

function normalizeRefineSteps(result) {
  if (Array.isArray(result.steps) && result.steps.length) {
    return result.steps.map((step, idx) => ({
      label: (step.label || `Step ${idx + 1}`).trim(),
      edits: Array.isArray(step.edits) ? step.edits : [],
      add: Array.isArray(step.add) ? step.add : [],
    })).filter(step => step.edits.length || step.add.length);
  }
  const steps = [];
  const editLabels = {
    smooth: 'Smooth rough lines', taper: 'Taper stroke tips', line: 'Straighten lines',
    curve: 'Curve arcs', circle: 'Round into circles', ellipse: 'Shape ovals',
    close: 'Close gaps', delete: 'Remove old strokes', transform: 'Reshape proportions',
    restyle: 'Adjust ink & fills', trim: 'Trim line parts',
  };
  const byOp = new Map();
  for (const edit of result.edits || []) {
    byOp.set(edit.op, [...(byOp.get(edit.op) || []), edit]);
  }
  for (const [op, edits] of byOp) {
    const count = new Set(edits.flatMap(e => e.strokes || [])).size;
    steps.push({ label: `${editLabels[op] || op} (${count})`, edits, add: [] });
  }
  if (result.add?.length) {
    steps.push({ label: `Add ${plural(result.add.length, 'new stroke')}`, edits: [], add: result.add });
  }
  return steps;
}

export async function startSpark(kind, prompt, label = prompt, combineOpts = null) {
  const layered = kind === 'refine';
  if (layered) {
    for (let i = S.sparks.length - 1; i >= 0; i--) {
      if (S.sparks[i].kind === 'refine') S.sparks.splice(i, 1);
    }
    refineState.disabledSteps.clear();
    refineState.keepOld.clear();
    refineState.hoverStep = -1;
  }
  if (pendingCount() >= MAX_PENDING_SPARKS) {
    flashTray('Three AI requests are already running. Keep drawing; they\'ll land soon.', true);
    return;
  }
  const title = $('title').value.trim().slice(0, 120);
  const reqMode = layered && combineOpts?.reqMode === 'sculpt' ? 'sculpt' : 'strokes';
  let target = null;
  let requestLayers = docLayers();
  let targetIndex = 0;
  let sourceStrokes = [];
  let combineMeta = null;

  if (layered) {
    if (combineOpts?.sourceLayers?.length) {
      const selected = combineOpts.sourceLayers;
      const mergedStrokes = selected.flatMap(l => l.strokes.filter(s => !s.erase));
      const singleRaster = selected.length === 1 ? selected[0].raster : null;
      if (!mergedStrokes.length && !(reqMode === 'sculpt' && selected.some(l => inked(l)))) {
        flashTray('Selected layers have no strokes to refine.', true);
        return;
      }
      const selectedSet = new Set(selected);
      const contextLayers = S.layers.filter(l => !selectedSet.has(l)).slice(0, MAX_LAYERS - 1);
      const combinedName = selected.length > 1
        ? `Combined (${selected.map(l => l.name).join(' + ')})`.slice(0, 40)
        : `${selected[0].name} refined`.slice(0, 40);
      if (selected.length > 1 && reqMode === 'sculpt' && selected.some(l => l.raster)) {
        // Composite selected layers for multi-layer sculpt
        const sheet = document.createElement('canvas');
        sheet.width = W;
        sheet.height = H;
        const g = sheet.getContext('2d');
        paintStack(g, selected);
        const dataUrl = sheet.toDataURL('image/png');
        const rasterId = S.offline ? dataUrl : (await postJSON('/api/rasters', JSON.stringify({ image: dataUrl }))).id;
        rasterImage(rasterId);
        const virtualLayer = { name: combinedName, visible: true, opacity: 1, strokes: [], raster: { id: rasterId, x: 0, y: 0, w: 1, h: 1 } };
        const contextDocs = contextLayers.map(({ name, visible, opacity, strokes, asset, raster }) => ({
          name, visible, opacity, strokes, ...(asset ? { asset } : {}), ...(raster ? { raster } : {}),
        }));
        requestLayers = [...contextDocs, virtualLayer];
      } else {
        const virtualLayer = {
          name: combinedName, visible: true, opacity: 1, strokes: mergedStrokes,
          ...(singleRaster ? { raster: singleRaster } : {}),
        };
        const contextDocs = contextLayers.map(({ name, visible, opacity, strokes, asset, raster }) => ({
          name, visible, opacity, strokes, ...(asset ? { asset } : {}), ...(raster ? { raster } : {}),
        }));
        requestLayers = [...contextDocs, virtualLayer];
      }
      targetIndex = requestLayers.length - 1;
      sourceStrokes = mergedStrokes;
      target = selected[selected.length - 1];
      combineMeta = {
        newLayer: true,
        name: combinedName,
        sourceIds: selected.map(l => l.id),
      };
    } else {
      target = refineTarget(reqMode === 'sculpt');
      if (!target) {
        flashTray('Nothing to work from yet: draw something, or select a layer with ink.', true);
        return;
      }
      targetIndex = S.layers.indexOf(target);
      sourceStrokes = target.strokes.slice();
    }
  }
  const body = JSON.stringify(layered ? { prompt, title, mode: reqMode, target: targetIndex, layers: requestLayers }
    : { prompt, title, layers: requestLayers });
  if (new Blob([body]).size > 2 * 1024 * 1024) {
    flashTray('This drawing is too big to send to AI (2 MiB limit).', true);
    return;
  }
  const spark = {
    kind, prompt, label, reqMode, rawHow: combineOpts?.rawHow ?? '',
    status: 'pending', layerId: target?.id, source: sourceStrokes, combine: combineMeta,
  };
  S.sparks.push(spark);
  clearTimeout(S.trayTimer);
  S.trayTimer = null;
  animate();
  renderTray();
  syncRefineWorkbench();
  try {
    const result = await postJSON(`/api/sparks/${kind}`, body);
    if (kind === 'moment') {
      spark.img = await loadImage(result.image);
      result.strokes = await pictureStrokes(dataBlob(result.backdrop), { ai: true },
        { box: { x: 0, y: 0, w: W, h: H }, budget: Math.min(MAX_POINTS * 0.5, MAX_POINTS - S.pointCount - 200) });
      if (!result.strokes.length) throw new Error('there were no lines to trace in what came back. Try other words.');
    } else if (kind === 'refine' && result.mode === 'sculpt') {
      const rasterId = S.offline ? result.image : (await postJSON('/api/rasters', JSON.stringify({ image: result.image }))).id;
      spark.sculptRasterId = rasterId;
      rasterImage(rasterId);
      spark.sculptImg = await loadImage(result.image);
      spark.sculptTraced = await pictureStrokes(dataBlob(result.image), { ai: true },
        { box: { x: 0, y: 0, w: W, h: H }, budget: Math.min(MAX_POINTS * 0.55, MAX_POINTS - S.pointCount - 120) });
      if (!spark.sculptTraced.length && refineState.sculptAs !== 'raster') {
        refineState.sculptAs = 'raster';
      }
    } else if (kind === 'refine') {
      result.steps = normalizeRefineSteps(result);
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
  syncRefineWorkbench();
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

function smoothOpenSegment(seg) {
  if (seg.length < 3) return seg;
  const even = resample(seg, 4), n = even.length;
  const k = clampTo(Math.round(pathLength(seg) / 95), 1, 5);
  let out = even.map((p, i) => {
    const reach = Math.min(k, i, n - 1 - i);
    let x = 0, y = 0, c = 0;
    for (let j = -reach; j <= reach; j++) { const q = even[i + j]; x += q[0]; y += q[1]; c++; }
    return [x / c, y / c, p[2]];
  });
  for (let round = 0; round < 2; round++) {
    const next = [out[0]];
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i], b = out[i + 1];
      next.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25, a[2]], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75, b[2]]);
    }
    next.push(out[out.length - 1]);
    out = next;
  }
  return simplifyChain(out, 0.55);
}

const REFINE_SHAPES = {
  smooth(pts) {
    if (pts.length < 3) return pts;
    const closed = looksClosed(pts);
    // Preserve intentional sharp corners (e.g. pointed cat ears, zigzags, triangle noses)
    const clean = simplifyChain(pts, 1.5);
    if (!closed && clean.length >= 3) {
      const corners = [0];
      for (let i = 1; i < clean.length - 1; i++) {
        const ax = clean[i][0] - clean[i - 1][0], ay = clean[i][1] - clean[i - 1][1];
        const bx = clean[i + 1][0] - clean[i][0], by = clean[i + 1][1] - clean[i][1];
        const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
        if (la > 4 && lb > 4 && (ax * bx + ay * by) / (la * lb) < 0.45) {
          let best = 0, bestD = Infinity;
          for (let j = 0; j < pts.length; j++) {
            const d = Math.hypot(pts[j][0] - clean[i][0], pts[j][1] - clean[i][1]);
            if (d < bestD) { bestD = d; best = j; }
          }
          if (best > corners[corners.length - 1] + 1 && best < pts.length - 2) corners.push(best);
        }
      }
      if (corners.length > 1) {
        corners.push(pts.length - 1);
        const joined = [];
        for (let s = 0; s < corners.length - 1; s++) {
          const piece = smoothOpenSegment(pts.slice(corners[s], corners[s + 1] + 1));
          joined.push(...(s ? piece.slice(1) : piece));
        }
        return joined;
      }
    }
    const even = resample(pts, 4), n = even.length;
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
  taper(pts) {
    if (pts.length < 2) return pts;
    const dense = pts.length < 9 ? resample(pts, Math.max(2, pathLength(pts) / 14)) : pts;
    const n = dense.length;
    return dense.map(([x, y, pr], i) => {
      const t = i / Math.max(1, n - 1);
      const edge = Math.min(t, 1 - t);
      const u = clampTo(edge / 0.24, 0, 1);
      const ramp = 0.26 + 0.74 * (u * u * (3 - 2 * u));
      return [x, y, clampTo(pr * ramp, 0.14, 1)];
    });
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

function sampleChainAt(pts, u) {
  if (pts.length <= 1) return pts[0] || [0, 0, 0.5];
  const pos = clampTo(u, 0, 1) * (pts.length - 1);
  const idx = Math.min(pts.length - 2, Math.floor(pos));
  const f = pos - idx;
  const a = pts[idx], b = pts[idx + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

function blendPxChains(orig, shaped, strength) {
  if (Math.abs(strength - 1) < 0.01 || orig.length < 2 || shaped.length < 2) return shaped;
  const n = Math.max(orig.length, shaped.length);
  return Array.from({ length: n }, (_, i) => {
    const u = i / Math.max(1, n - 1);
    const a = sampleChainAt(orig, u), b = sampleChainAt(shaped, u);
    return [a[0] + (b[0] - a[0]) * strength, a[1] + (b[1] - a[1]) * strength, clampTo(a[2] + (b[2] - a[2]) * strength, 0.05, 1)];
  });
}

const VALID_HEX_RE = /^#[0-9a-fA-F]{6}$/;

// Erase the [start, end] share of a stroke's length; a closed loop reopens as one path around the gap.
function trimStroke(stroke, start, end) {
  const px = toPx(stroke.points);
  const cum = [0];
  for (let i = 1; i < px.length; i++) cum.push(cum[i - 1] + Math.hypot(px[i][0] - px[i - 1][0], px[i][1] - px[i - 1][1]));
  const total = cum[cum.length - 1];
  if (px.length < 2 || total < 2) return { keep: [stroke], cut: null };
  const a = clampTo(start, 0, 1) * total, b = clampTo(end, 0, 1) * total;
  const at = d => {
    const i = Math.max(1, cum.findIndex(c => c >= d));
    const span = cum[i] - cum[i - 1] || 1, f = clampTo((d - cum[i - 1]) / span, 0, 1);
    const p = px[i - 1], q = px[i];
    return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f, p[2] + (q[2] - p[2]) * f];
  };
  const head = [...px.filter((_, i) => cum[i] < a), at(a)];
  const tail = [at(b), ...px.filter((_, i) => cum[i] > b)];
  const cut = [at(a), ...px.filter((_, i) => cum[i] > a && cum[i] < b), at(b)];
  const pieces = looksClosed(px) ? [[...tail, ...head.slice(1)]] : [head, tail];
  const keep = pieces.filter(p => p.length >= 2 && pathLength(p) >= 2)
    .map(p => ({ ...stroke, points: fromPx(p), fill: looksClosed(px) ? null : stroke.fill, ai: true }));
  return { keep, cut: { ...stroke, points: fromPx(cut), fill: null } };
}

function applyEdits(strokes, edits, strength = 1) {
  const out = strokes.slice(), gone = new Set(), trims = [];
  for (const edit of edits || []) {
    const at = (edit.strokes || []).filter(i => out[i] && !out[i].erase && !gone.has(i));
    if (!at.length) continue;
    if (edit.op === 'delete') { at.forEach(i => gone.add(i)); continue; }
    if (edit.op === 'trim') { trims.push(edit); continue; }
    if (edit.op === 'restyle') {
      for (const i of at) {
        const next = { ...out[i], ai: true };
        if (edit.color && VALID_HEX_RE.test(edit.color)) next.color = edit.color.toLowerCase();
        if (edit.fill) {
          if (edit.fill.toLowerCase() === 'none') next.fill = null;
          else if (VALID_HEX_RE.test(edit.fill)) next.fill = edit.fill.toLowerCase();
        }
        if (edit.width && edit.width > 0) {
          const w = out[i].width + (edit.width - out[i].width) * clampTo(strength, 0, 1.25);
          next.width = clampTo(Math.round(w * 10) / 10, 1, 40);
        }
        out[i] = next;
      }
      continue;
    }
    if (edit.op === 'transform') {
      const all = at.flatMap(i => toPx(out[i].points));
      const xs = all.map(p => p[0]), ys = all.map(p => p[1]);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      const baseK = edit.scale || 1;
      const rawKx = baseK * (edit.sx || 1), rawKy = baseK * (edit.sy || 1);
      const kx = Math.max(0.15, 1 + (rawKx - 1) * strength);
      const ky = Math.max(0.15, 1 + (rawKy - 1) * strength);
      const a = ((edit.rotate || 0) * strength) * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
      const tx = (edit.dx || 0) * strength, ty = (edit.dy || 0) * strength;
      for (const i of at) {
        const moved = toPx(out[i].points).map(([x, y, pr]) => {
          const dx = (x - cx) * kx, dy = (y - cy) * ky;
          return [cx + dx * cos - dy * sin + tx, cy + dx * sin + dy * cos + ty, pr];
        });
        out[i] = { ...out[i], points: fromPx(moved), width: clampTo(Math.round(out[i].width * Math.sqrt(kx * ky) * 10) / 10, 1, 40), ai: true };
      }
      continue;
    }
    const shape = REFINE_SHAPES[edit.op];
    if (!shape) continue;
    for (const i of at) {
      const origPx = toPx(out[i].points);
      const shapedPx = shape(origPx);
      const finalPx = edit.op === 'close' ? shapedPx : blendPxChains(origPx, shapedPx, strength);
      const next = { ...out[i], points: fromPx(finalPx), ai: true };
      if (edit.op === 'close' && edit.fill && VALID_HEX_RE.test(edit.fill)) next.fill = edit.fill.toLowerCase();
      out[i] = next;
    }
  }
  const removed = [...gone].map(i => strokes[i]).filter(Boolean);
  // Trims run last, on each stroke's final shape, so later reshapes never re-index a split stroke.
  const pieces = new Map();
  for (const edit of trims) {
    for (const i of edit.strokes || []) {
      if (!out[i] || out[i].erase || gone.has(i) || pieces.has(i)) continue;
      const { keep, cut } = trimStroke(out[i], edit.start ?? 0, edit.end ?? 1);
      pieces.set(i, keep);
      if (cut) removed.push(cut);
    }
  }
  const kept = [], origin = [];
  out.forEach((stroke, i) => {
    if (gone.has(i)) return;
    for (const piece of pieces.get(i) || [stroke]) { kept.push(piece); origin.push(i); }
  });
  return { strokes: kept, removed, gone, origin };
}

function computeLocalPolish(strokes) {
  const edits = [];
  strokes.forEach((s, i) => {
    if (s.erase || s.points.length < 2) return;
    const px = toPx(s.points);
    if (px.length >= 3) edits.push({ op: 'smooth', strokes: [i] });
    if (refineState.polishClose && px.length >= 5) {
      const d = Math.hypot(px[0][0] - px[px.length - 1][0], px[0][1] - px[px.length - 1][1]);
      const len = pathLength(px);
      if (d >= 1.5 && d <= Math.min(34, len * 0.16)) edits.push({ op: 'close', strokes: [i] });
    }
    if (refineState.polishTaper && !looksClosed(px) && !s.fill && px.length >= 3) {
      edits.push({ op: 'taper', strokes: [i] });
    }
  });
  return applyEdits(strokes, edits, refineState.polishStrength);
}

function activePlanForSpark(spark) {
  const result = spark.result || {};
  const steps = result.steps?.length ? result.steps : normalizeRefineSteps(result);
  if (!steps.length) {
    return { steps: [], edits: result.edits || [], add: result.add || [], hoverStrokes: [] };
  }
  const edits = [];
  const add = [];
  steps.forEach((step, idx) => {
    if (refineState.disabledSteps.has(idx)) return;
    const keepOld = refineState.keepOld.has(idx);
    if (step.edits?.length) edits.push(...step.edits.filter(e => !(keepOld && e.auto)));
    if (step.add?.length) add.push(...step.add);
  });
  return { steps, edits, add };
}

function refinedStrokes(spark, layer) {
  if (spark.result?.mode === 'sculpt') {
    const traced = spark.sculptTraced || [];
    const since = !spark.combine && layer ? layer.strokes.filter(stroke => !spark.source.includes(stroke)) : [];
    return { next: traced, changed: traced, removed: spark.source.filter(s => !s.erase), since };
  }
  const { edits, add, steps } = activePlanForSpark(spark);
  const applied = applyEdits(spark.source, edits, refineState.strength);
  const next = [...applied.strokes, ...add];
  const changed = next.filter(stroke => !spark.source.includes(stroke));
  const since = !spark.combine && layer ? layer.strokes.filter(stroke => !spark.source.includes(stroke)) : [];
  let hoverStrokes = [];
  const h = refineState.hoverStep;
  if (h >= 0 && steps[h] && !refineState.disabledSteps.has(h)) {
    const step = steps[h];
    const touchedIds = new Set((step.edits || []).flatMap(e => e.strokes || []));
    const touchedStrokes = applied.strokes.filter((_, outIdx) => touchedIds.has(applied.origin[outIdx]));
    hoverStrokes = [...touchedStrokes, ...(step.add || [])];
  }
  return { next, changed, removed: applied.removed, hoverStrokes, since };
}

function planCode(result) {
  if (result?.mode === 'sculpt') return 'sculpt(visual redraw)';
  const list = ids => ids.map(i => `S${i}`).join(', ');
  return [...(result.edits || []).map(edit => {
    if (edit.op !== 'transform') return `${edit.op}(${list(edit.strokes)})`;
    const args = [list(edit.strokes)];
    if (Math.abs((edit.scale || 1) - 1) > 0.009) args.push(`\u00d7${Math.round(edit.scale * 100) / 100}`);
    if (Math.abs((edit.sx || 1) - 1) > 0.009 || Math.abs((edit.sy || 1) - 1) > 0.009) {
      args.push(`${Math.round((edit.sx || 1) * 100) / 100}:${Math.round((edit.sy || 1) * 100) / 100}`);
    }
    if (edit.rotate) args.push(`${Math.round(edit.rotate)}\u00b0`);
    if (edit.dx || edit.dy) args.push(`\u2192${Math.round(edit.dx || 0)},${Math.round(edit.dy || 0)}`);
    return `transform(${args.join(', ')})`;
  }), ...(result.add?.length ? [`add(${result.add.length} new)`] : [])].join(' \u00b7 ');
}

function editSummary(result, activeEdits = null, activeAdds = null) {
  if (result?.mode === 'sculpt') return 'visual sculpt ready';
  const words = {
    smooth: 'smoothed', taper: 'tapered', line: 'straightened', curve: 'curved',
    circle: 'rounded', ellipse: 'made oval', close: 'closed', delete: 'removed', restyle: 'restyled', trim: 'trimmed',
  };
  const count = {};
  for (const edit of activeEdits || result?.edits || []) {
    const word = edit.op === 'transform'
      ? ((edit.scale || 1) > 1.01 ? 'scaled up' : (edit.scale || 1) < 0.99 ? 'scaled down' : edit.rotate ? 'turned' : 'reshaped')
      : words[edit.op];
    if (word) count[word] = (count[word] || 0) + (edit.strokes?.length || 0);
  }
  const addList = activeAdds ?? result?.add;
  if (addList?.length) count.added = addList.length;
  return Object.entries(count).map(([word, n]) => `${word} ${n}`).join(' \u00b7 ') || 'no changes';
}

function computeRefinePreviewState() {
  const spark = S.peeking ? null : currentRefineSpark();
  const panelOpen = !$('refine-pick')?.hidden && pickMode === 'refine';
  if (!spark && !panelOpen) return null;

  // 1. Active ready AI spark (Smart Strokes or Visual Sculpt)
  if (spark?.status === 'ready' && (!panelOpen || refineState.mode !== 'polish')) {
    const target = S.layers.find(l => l.id === spark.layerId);
    if (!spark.combine && !target) return null;
    if (spark.result?.mode === 'sculpt') {
      const traced = spark.sculptTraced || [];
      const guideStrokes = traced.map(s => ({ ...s, color: BLUE_PENCIL }));
      const rasterSpec = spark.sculptRasterId ? { id: spark.sculptRasterId, x: 0, y: 0, w: 1, h: 1 } : null;
      let afterLayers;
      if (spark.combine) {
        const hiddenSet = new Set(spark.combine.sourceIds);
        const kept = S.layers.filter(l => !hiddenSet.has(l.id));
        const newL = refineState.sculptAs === 'raster' && rasterSpec
          ? { name: spark.combine.name, visible: true, opacity: 1, strokes: [], raster: rasterSpec }
          : refineState.sculptAs === 'guide'
            ? { name: spark.combine.name, visible: true, opacity: 0.58, strokes: guideStrokes }
            : { name: spark.combine.name, visible: true, opacity: 1, strokes: traced };
        afterLayers = refineState.sculptAs === 'guide' ? [...S.layers, newL] : [...kept, newL];
      } else if (refineState.sculptAs === 'guide') {
        const idx = S.layers.indexOf(target);
        afterLayers = [
          ...S.layers.slice(0, idx),
          { name: `\u2726 ${spark.label} guide`, visible: true, opacity: 0.58, strokes: guideStrokes },
          ...S.layers.slice(idx),
        ];
      } else if (refineState.sculptAs === 'raster' && rasterSpec) {
        afterLayers = S.layers.map(l => (l === target ? { ...l, strokes: [], raster: rasterSpec } : l));
      } else {
        const since = target.strokes.filter(s => !spark.source.includes(s));
        afterLayers = S.layers.map(l => (l === target ? { ...l, raster: null, strokes: [...traced, ...since] } : l));
      }
      const focusSource = spark.combine
        ? S.layers.filter(l => spark.combine.sourceIds.includes(l.id))
        : [target];
      const boxes = focusSource.map(layerBounds).filter(Boolean);
      const tBox = inkBounds(traced);
      if (tBox) boxes.push(tBox);
      return {
        hasChanges: true,
        spark,
        mode: 'sculpt',
        afterLayers,
        changed: refineState.sculptAs === 'guide' ? guideStrokes : traced,
        removed: refineState.sculptAs === 'guide' ? [] : spark.source.filter(s => !s.erase),
        hoverStrokes: [],
        focusBounds: unionBoxes(boxes),
      };
    }

    const { next, changed, removed, hoverStrokes, since } = refinedStrokes(spark, target);
    const prog = revealProgress(spark);
    const fresh = revealed(changed, prog);
    let afterLayers;
    if (spark.combine) {
      const hiddenSet = new Set(spark.combine.sourceIds);
      afterLayers = [
        ...S.layers.filter(l => !hiddenSet.has(l.id)),
        { name: spark.combine.name, visible: true, opacity: 1, strokes: [...next.filter(s => !changed.includes(s)), ...fresh] },
      ];
    } else {
      afterLayers = S.layers.map(l => (l === target ? { ...l, strokes: [...next.filter(s => !changed.includes(s)), ...fresh, ...since] } : l));
    }
    const boxes = [inkBounds(spark.source), inkBounds(next)].filter(Boolean);
    return {
      hasChanges: changed.length > 0 || removed.length > 0,
      spark,
      mode: 'strokes',
      afterLayers,
      changed: fresh,
      removed,
      hoverStrokes,
      focusBounds: unionBoxes(boxes),
    };
  }

  // 2. Panel is open: Instant Polish live preview OR zoomed stage inspection before running AI
  if (!panelOpen) return null;
  const selectedLayers = S.layers.filter(l => l.visible && refineSelected.has(l.id));
  if (!selectedLayers.length) return null;
  const boxes = selectedLayers.map(layerBounds).filter(Boolean);
  const focusBounds = unionBoxes(boxes);

  const howText = $('refine-how')?.value.trim() || '';
  if (refineState.mode === 'polish' || (refineState.mode === 'strokes' && !spark && !howText)) {
    const merged = selectedLayers.flatMap(l => l.strokes.filter(s => !s.erase));
    if (!merged.length) return { hasChanges: false, mode: refineState.mode, afterLayers: S.layers, changed: [], removed: [], hoverStrokes: [], focusBounds };
    const makeNew = selectedLayers.length > 1 || $('refine-new-layer')?.checked;
    let afterLayers;
    let changed = [];
    if (makeNew) {
      const polished = computeLocalPolish(merged);
      changed = polished.strokes.filter(s => !merged.includes(s));
      const hiddenSet = new Set(selectedLayers.map(l => l.id));
      afterLayers = [
        ...S.layers.filter(l => !hiddenSet.has(l.id)),
        { name: 'Polished', visible: true, opacity: 1, strokes: polished.strokes },
      ];
    } else {
      const target = selectedLayers[0];
      const polished = computeLocalPolish(target.strokes);
      changed = polished.strokes.filter(s => !target.strokes.includes(s));
      afterLayers = S.layers.map(l => (l === target ? { ...l, strokes: polished.strokes } : l));
    }
    return {
      hasChanges: changed.length > 0,
      mode: refineState.mode === 'polish' ? 'polish' : 'quick-preview',
      afterLayers,
      changed,
      removed: [],
      hoverStrokes: [],
      focusBounds,
    };
  }

  return {
    hasChanges: false,
    spark,
    mode: refineState.mode,
    afterLayers: S.layers,
    changed: [],
    removed: [],
    hoverStrokes: [],
    focusBounds,
  };
}

function unionBoxes(boxes) {
  if (!boxes.length) return { x: W * 0.1, y: H * 0.1, w: W * 0.8, h: H * 0.8 };
  const x0 = Math.min(...boxes.map(b => b.x));
  const y0 = Math.min(...boxes.map(b => b.y));
  const x1 = Math.max(...boxes.map(b => b.x + b.w));
  const y1 = Math.max(...boxes.map(b => b.y + b.h));
  return { x: x0, y: y0, w: Math.max(40, x1 - x0), h: Math.max(40, y1 - y0) };
}

function paintSceneView(ctx, width, height, state, view, txFn) {
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  const drawWorld = fnPaint => {
    ctx.save();
    txFn(ctx);
    fnPaint(ctx);
    ctx.restore();
  };

  if (!state.hasChanges || view === 'before') {
    drawWorld(c => paintStack(c, S.layers));
    ctx.restore();
    return;
  }

  if (view === 'after') {
    drawWorld(c => {
      paintStack(c, state.afterLayers);
      if (state.changed.length && state.mode !== 'sculpt') {
        c.save();
        c.globalAlpha = 0.35;
        c.shadowColor = '#a78bfa';
        c.shadowBlur = 10;
        state.changed.forEach(s => drawStroke(c, s));
        c.restore();
      }
    });
  } else if (view === 'diff') {
    drawWorld(c => {
      c.save();
      c.globalAlpha = 0.22;
      paintStack(c, S.layers);
      c.restore();
      if (state.removed.length) {
        c.save();
        c.globalAlpha = 0.5;
        state.removed.forEach(s => drawStroke(c, { ...s, color: '#ef4444', fill: null }));
        c.restore();
      }
      if (state.mode === 'sculpt') {
        paintStack(c, state.afterLayers);
      } else {
        c.save();
        c.shadowColor = '#7c3aed';
        c.shadowBlur = 9;
        state.changed.forEach(s => drawStroke(c, s));
        c.restore();
      }
    });
  } else {
    // 'split' Before | After curtain
    const splitPx = width * refineState.splitX;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, splitPx, height);
    ctx.clip();
    drawWorld(c => paintStack(c, S.layers));
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(splitPx, 0, width - splitPx, height);
    ctx.clip();
    drawWorld(c => {
      paintStack(c, state.afterLayers);
      if (state.changed.length && state.mode !== 'sculpt') {
        c.save();
        c.globalAlpha = 0.3;
        c.shadowColor = '#a78bfa';
        c.shadowBlur = 9;
        state.changed.forEach(s => drawStroke(c, s));
        c.restore();
      }
    });
    ctx.restore();
  }

  if (state.hoverStrokes?.length) {
    drawWorld(c => {
      c.save();
      c.shadowColor = '#f59e0b';
      c.shadowBlur = 14;
      c.globalAlpha = 0.92;
      state.hoverStrokes.forEach(s => drawStroke(c, { ...s, color: '#d97706' }));
      c.restore();
    });
  }
  ctx.restore();
}

function renderRefineStage(state = computeRefinePreviewState()) {
  if ($('refine-pick')?.hidden || pickMode !== 'refine') return;
  const ctx = ensureStageCtx();
  if (!ctx) return;
  if (!state) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, STAGE_W, STAGE_H);
    return;
  }
  const b = state.focusBounds || { x: 0, y: 0, w: W, h: H };
  const pad = Math.max(46, Math.max(b.w, b.h) * 0.22);
  const rx = Math.max(0, b.x - pad), ry = Math.max(0, b.y - pad);
  const rw = Math.min(W - rx, b.w + pad * 2), rh = Math.min(H - ry, b.h + pad * 2);
  const scale = Math.min(STAGE_W / Math.max(1, rw), STAGE_H / Math.max(1, rh));
  const ox = (STAGE_W - rw * scale) / 2 - rx * scale;
  const oy = (STAGE_H - rh * scale) / 2 - ry * scale;

  paintSceneView(ctx, STAGE_W, STAGE_H, state, refineState.view, c => {
    c.translate(ox, oy);
    c.scale(scale, scale);
  });

  const showSplit = state.hasChanges && refineState.view === 'split';
  $('refine-stage-wrap')?.classList.toggle('is-split', showSplit);
  $('refine-stage-split').hidden = !showSplit;
  $('refine-stage-labels').hidden = !showSplit;
  $('refine-stage-split').style.setProperty('--split', String(refineState.splitX));
}

function syncRefineWorkbench() {
  if ($('refine-pick')?.hidden || pickMode !== 'refine') return;
  const spark = currentRefineSpark();
  const isPending = spark?.status === 'pending';
  const isReady = spark?.status === 'ready' && refineState.mode !== 'polish';
  const mode = refineState.mode;
  const how = $('refine-how')?.value.trim() || '';

  $('refine-preview-box').hidden = false;
  $('refine-summary-row').hidden = false;
  $('refine-prompt-wrap').hidden = mode === 'polish';
  $('refine-chips').hidden = mode === 'polish';
  $('refine-polish-opts').hidden = mode !== 'polish';
  $('refine-sculpt-opts').hidden = !(isReady && spark.result?.mode === 'sculpt');
  document.querySelectorAll('#refine-sculpt-opts [data-sculpt-as]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.sculptAs === refineState.sculptAs));
  });

  const badgeEl = $('refine-preview-badge');
  badgeEl.classList.toggle('ready', isReady);
  badgeEl.classList.toggle('working', !!isPending);

  // Wait overlay
  $('refine-stage-wait').hidden = !isPending;
  if (isPending) {
    $('refine-wait-text').textContent = spark.reqMode === 'sculpt'
      ? `\u2726 Sculpting \u201c${spark.label}\u201d in your style\u2026`
      : `\u2726 Planning stroke edits for \u201c${spark.label}\u201d\u2026`;
  }

  // Badge & summary & step toggles
  const stepsEl = $('refine-steps');
  const altBtn = $('refine-alt-mode');
  altBtn.hidden = true;
  $('refine-intent').hidden = true;

  if (mode === 'polish') {
    badgeEl.textContent = 'Instant local polish \u00b7 0ms';
    $('refine-strength-row').hidden = false;
    $('refine-strength').min = '15';
    $('refine-strength').max = '100';
    $('refine-strength').value = String(Math.round(refineState.polishStrength * 100));
    $('refine-strength-val').textContent = `${Math.round(refineState.polishStrength * 100)}%`;
    stepsEl.hidden = true;
    $('refine-summary').textContent = 'Smooths hand jitter while keeping sharp corners crisp. Drag the split handle to compare.';
    $('refine-apply').hidden = false;
    $('refine-apply').textContent = $('refine-new-layer').checked ? '\u2713 Polish onto new layer' : '\u2713 Apply polish now';
    $('refine-go').hidden = true;
    $('refine-note').textContent = 'Runs 100% locally in your browser \u2014 undoable in one click.';
  } else if (isReady) {
    const isSculpt = spark.result?.mode === 'sculpt';
    badgeEl.textContent = isSculpt ? '\u2726 Visual Sculpt preview' : '\u2726 Smart Strokes preview';
    if (isSculpt) {
      stepsEl.hidden = true;
      $('refine-strength-row').hidden = true;
      const tracedCount = spark.sculptTraced?.length || 0;
      $('refine-summary').textContent = `${spark.result.note || 'Sculpted in your style'} \u00b7 ${tracedCount ? `${plural(tracedCount, 'traced stroke')}` : 'crisp pixel layer'}`;
      altBtn.hidden = !spark.source?.some(s => !s.erase);
      altBtn.textContent = 'Try Smart Strokes \u2192';
    } else {
      const { steps, edits, add } = activePlanForSpark(spark);
      $('refine-strength-row').hidden = false;
      $('refine-strength').min = '15';
      $('refine-strength').max = '125';
      $('refine-strength').value = String(Math.round(refineState.strength * 100));
      $('refine-strength-val').textContent = `${Math.round(refineState.strength * 100)}%`;
      const summaryWords = editSummary(spark.result, edits, add);
      $('refine-summary').textContent = `${spark.result.note || 'Refinement ready'} (${summaryWords})`;
      $('refine-intent').hidden = !spark.result.intent;
      $('refine-intent').textContent = spark.result.intent ? `\u2728 I read that as: ${spark.result.intent}` : '';
      altBtn.hidden = S.offline;
      altBtn.textContent = 'Try Visual Sculpt \u2192';

      if (steps.length > 0) {
        stepsEl.hidden = false;
        stepsEl.replaceChildren(...steps.map((step, idx) => {
          const row = el('button', 'refine-step-item');
          row.type = 'button';
          const on = !refineState.disabledSteps.has(idx);
          row.setAttribute('role', 'checkbox');
          row.setAttribute('aria-checked', String(on));
          row.addEventListener('click', () => {
            if (refineState.disabledSteps.has(idx)) refineState.disabledSteps.delete(idx);
            else refineState.disabledSteps.add(idx);
            syncRefineWorkbench();
            renderOverlay();
            renderTray();
          });
          const badgeParts = [];
          const editCount = new Set((step.edits || []).filter(e => e.op !== 'delete').flatMap(e => e.strokes || [])).size;
          const delCount = new Set((step.edits || []).filter(e => e.op === 'delete' && !(e.auto && refineState.keepOld.has(idx)))
            .flatMap(e => e.strokes || [])).size;
          if (editCount) badgeParts.push(`~${editCount}`);
          if (delCount) badgeParts.push(`-${delCount}`);
          if (step.add?.length) badgeParts.push(`+${step.add.length}`);
          row.append(
            el('span', 'refine-step-check', '\u2713'),
            el('span', 'step-name', step.label),
            el('span', 'step-meta', badgeParts.join(' ')),
          );
          row.addEventListener('pointerenter', () => { refineState.hoverStep = idx; renderRefineStage(); renderOverlay(); });
          row.addEventListener('pointerleave', () => { if (refineState.hoverStep === idx) { refineState.hoverStep = -1; renderRefineStage(); renderOverlay(); } });
          const ghosts = new Set((step.edits || []).filter(e => e.auto).flatMap(e => e.strokes || [])).size;
          if (!ghosts || !on) return row;
          const kept = refineState.keepOld.has(idx);
          const fix = el('button', 'refine-step-ghost', kept
            ? `Kept ${plural(ghosts, 'old line')} under the new ones \u00b7 Erase ${ghosts > 1 ? 'them' : 'it'}`
            : `\u2728 Erased ${plural(ghosts, 'leftover old line')} so nothing doubles \u00b7 Keep ${ghosts > 1 ? 'them' : 'it'}`);
          fix.type = 'button';
          fix.setAttribute('aria-pressed', String(!kept));
          fix.addEventListener('click', () => {
            if (kept) refineState.keepOld.delete(idx);
            else refineState.keepOld.add(idx);
            syncRefineWorkbench();
            renderOverlay();
            renderTray();
          });
          const wrap = el('div', 'refine-step');
          wrap.append(row, fix);
          return wrap;
        }));
      } else {
        stepsEl.hidden = true;
      }
    }
    $('refine-apply').hidden = false;
    $('refine-apply').textContent = spark.combine || $('refine-new-layer').checked
      ? '\u2713 Refine onto new layer'
      : (isSculpt && refineState.sculptAs === 'guide' ? '\u2713 Add blue-pencil guide' : '\u2713 Refine now');
    $('refine-go').hidden = false;
    $('refine-go').textContent = '\u21bb Re-preview';
    $('refine-note').textContent = 'Toggle steps, drag the Before/After curtain, or tweak your prompt & Re-preview before refining.';
  } else {
    $('refine-preview-badge').textContent = mode === 'sculpt' ? 'Visual Sculpt \u00b7 ready to preview' : 'Smart Strokes \u00b7 ready to preview';
    stepsEl.hidden = true;
    $('refine-strength-row').hidden = true;
    $('refine-summary').textContent = mode === 'sculpt'
      ? 'Redraws expressive shapes & anatomy in your exact line style, then traces back to strokes or a layer.'
      : 'Plans surgical stroke edits, reshaping & new strokes. Click Preview refinement to inspect before applying.';
    $('refine-apply').hidden = true;
    $('refine-go').hidden = false;
    const count = S.layers.filter(l => l.visible && refineSelected.has(l.id)).length;
    $('refine-go').textContent = isPending ? 'Generating preview\u2026'
      : count > 1 ? `\u2726 Preview combine (${count})`
      : how ? '\u2726 Preview refinement' : '\u2726 Preview cleanup';
    $('refine-go').disabled = isPending;
    $('refine-note').textContent = count > 1
      ? `Previews ${count} layers combined onto a new merged layer \u2014 originals stay untouched.`
      : 'Nothing changes on your layer until you preview and click Refine now.';
  }
  if (!isPending && $('refine-go')) $('refine-go').disabled = false;

  document.querySelectorAll('#refine-views [data-refine-view]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.refineView === refineState.view));
  });
  renderRefineStage();
}

function applyLocalPolishNow() {
  const selected = S.layers.filter(l => l.visible && refineSelected.has(l.id) && l.strokes.some(s => !s.erase));
  if (!selected.length) { flashTray('Select a layer with strokes to polish first.', true); return false; }
  const makeNew = selected.length > 1 || $('refine-new-layer')?.checked;
  if (makeNew) {
    if (S.layers.length >= MAX_LAYERS) { flashTray('Canvas already has 12 layers.', true); return false; }
    const merged = selected.flatMap(l => l.strokes.filter(s => !s.erase));
    const { strokes } = computeLocalPolish(merged);
    const next = strokes.map(s => ({ ...s, seq: nextSeq() }));
    if (allStrokes().length + next.length > MAX_STROKES || S.pointCount + countPoints(next) > MAX_POINTS) {
      flashTray('Polishing onto a new layer would exceed canvas limits.', true);
      return false;
    }
    pushUndo();
    const topIdx = Math.max(...selected.map(l => S.layers.indexOf(l))) + 1;
    const name = (selected.length > 1 ? `Polished (${selected.map(l => l.name).join(' + ')})` : `${selected[0].name} polished`).slice(0, 40);
    const created = newLayer(name, { strokes: next });
    S.layers.splice(topIdx, 0, created);
    S.activeId = created.id;
    recount();
    rebuildAll();
    renderLayersPanel();
    closeRefinePick({ discard: true });
    undoable(`\u2726 Polished onto new layer \u201c${created.name}\u201d.`);
    return true;
  }
  const layer = selected[0];
  const { strokes: next } = computeLocalPolish(layer.strokes);
  const others = allStrokes().filter(s => !layer.strokes.includes(s));
  if (others.length + next.length > MAX_STROKES || countPoints(others) + countPoints(next) > MAX_POINTS) {
    flashTray('That would exceed canvas point limits.', true);
    return false;
  }
  pushUndo();
  layer.strokes = next;
  recount();
  rebuildAll();
  renderLayersPanel();
  closeRefinePick({ discard: true });
  undoable(`\u2726 Polished ${refinedLabel(layer)} (${Math.round(refineState.polishStrength * 100)}% strength).`);
  return true;
}

function acceptRefine(spark) {
  const isSculpt = spark.result?.mode === 'sculpt';
  const forceNewLayer = !spark.combine && !$('refine-pick')?.hidden && pickMode === 'refine' && $('refine-new-layer')?.checked;

  // Visual Sculpt commit: Vector strokes | Blue-pencil guide | Crisp ink layer
  if (isSculpt) {
    const traced = (spark.sculptTraced || []).map(s => ({ ...s, seq: nextSeq() }));
    const target = S.layers.find(l => l.id === spark.layerId);
    if (refineState.sculptAs === 'guide') {
      if (!traced.length) { flashTray('No lines could be traced for a guide; switch to Crisp ink layer.', true); return false; }
      const guideStrokes = traced.map(s => ({ ...s, color: BLUE_PENCIL }));
      if (S.layers.length >= MAX_LAYERS || allStrokes().length + guideStrokes.length > MAX_STROKES || S.pointCount + countPoints(guideStrokes) > MAX_POINTS) {
        flashTray('No room for another layer. Delete or merge one first.', true);
        return false;
      }
      pushUndo();
      const guide = newLayer(`\u2726 ${spark.label} guide`.slice(0, 40), { strokes: guideStrokes, opacity: 0.58 });
      const idx = target ? Math.max(0, S.layers.indexOf(target)) : Math.max(0, S.layers.indexOf(activeLayer()));
      S.layers.splice(idx, 0, guide);
      recount();
      rebuildAll();
      renderLayersPanel();
      logEvent('ai', 'Sculpt guide', `"${spark.label}" added as blue-pencil guide`);
      undoable(`\u2726 Added sculpted blue-pencil guide under ${target ? refinedLabel(target) : 'your layer'}. Ink over it in your own hand!`);
      return true;
    }

    const asRaster = refineState.sculptAs === 'raster' || !traced.length;
    const rasterSpec = spark.sculptRasterId ? { id: spark.sculptRasterId, x: 0, y: 0, w: 1, h: 1 } : null;
    if (spark.combine || forceNewLayer) {
      if (S.layers.length >= MAX_LAYERS) { flashTray('Canvas already has 12 layers.', true); return false; }
      if (!asRaster && (allStrokes().length + traced.length > MAX_STROKES || S.pointCount + countPoints(traced) > MAX_POINTS)) {
        flashTray('Adding sculpted strokes would exceed canvas limits.', true);
        return false;
      }
      pushUndo();
      const sources = spark.combine ? S.layers.filter(l => spark.combine.sourceIds.includes(l.id)) : (target ? [target] : []);
      const topIdx = sources.length ? Math.max(...sources.map(l => S.layers.indexOf(l))) + 1 : S.layers.length;
      const layerName = (spark.combine?.name || `${target?.name || 'Layer'} sculpted`).slice(0, 40);
      const created = newLayer(layerName, asRaster ? { strokes: [], raster: rasterSpec } : { strokes: traced });
      S.layers.splice(topIdx, 0, created);
      S.activeId = created.id;
      recount();
      rebuildAll();
      renderLayersPanel();
      logEvent('ai', 'Visual Sculpt', `"${spark.label}" onto "${created.name}" (${spark.result.note})`);
      message('drawing-status', `\u2726 Sculpted onto new layer \u201c${created.name}\u201d. Originals kept untouched.`, false, [
        ...(sources.length ? [{
          label: 'Hide original',
          run: () => { pushUndo(); sources.forEach(l => { l.visible = false; }); rebuildAll(); },
        }] : []),
        { label: '\u21b6 Undo', run: () => { fn.undo?.(); message('drawing-status', 'Undone.'); } },
      ]);
      return true;
    }

    if (!target) { flashTray('That layer is gone. Try the refinement again.', true); return false; }
    const since = target.strokes.filter(s => !spark.source.includes(s));
    const nextStrokes = asRaster ? since : [...traced, ...since];
    const others = allStrokes().filter(s => !target.strokes.includes(s));
    if (others.length + nextStrokes.length > MAX_STROKES || countPoints(others) + countPoints(nextStrokes) > MAX_POINTS) {
      flashTray('That would exceed canvas limits.', true);
      return false;
    }
    pushUndo();
    target.strokes = nextStrokes;
    target.raster = asRaster ? rasterSpec : null;
    recount();
    rebuildAll();
    renderLayersPanel();
    logEvent('ai', 'Visual Sculpt', `"${spark.label}" on "${target.name}" (${spark.result.note})`);
    undoable(`\u2726 Sculpted ${refinedLabel(target)}: ${spark.result.note || 'updated'}.`);
    return true;
  }

  // Smart Strokes commit (respecting per-step toggles & strength slider!)
  const { edits: activeEdits, add: activeAdds } = activePlanForSpark(spark);
  const what = editSummary(spark.result, activeEdits, activeAdds);
  if (spark.combine || forceNewLayer) {
    if (S.layers.length >= MAX_LAYERS) {
      flashTray('Canvas already has 12 layers. Delete or merge one before creating a new layer.', true);
      return false;
    }
    const { next: plan } = refinedStrokes(spark, null);
    const next = plan.map(stroke => ({ ...stroke, seq: stroke.seq ?? nextSeq() }));
    if (allStrokes().length + next.length > MAX_STROKES || S.pointCount + countPoints(next) > MAX_POINTS) {
      flashTray('Creating that refined layer would exceed canvas point/stroke limits.', true);
      return false;
    }
    pushUndo();
    const target = S.layers.find(l => l.id === spark.layerId);
    const sources = spark.combine ? S.layers.filter(l => spark.combine.sourceIds.includes(l.id)) : (target ? [target] : []);
    const topIdx = sources.length ? Math.max(...sources.map(l => S.layers.indexOf(l))) + 1 : S.layers.length;
    const layerName = (spark.combine?.name || `${target?.name || 'Layer'} refined`).slice(0, 40);
    const mergedLayer = newLayer(layerName, { strokes: next });
    S.layers.splice(topIdx, 0, mergedLayer);
    S.activeId = mergedLayer.id;
    recount();
    rebuildAll();
    renderLayersPanel();
    const r = spark.result;
    logEvent('ai', spark.combine ? 'Combine & Refine' : 'Refine (new layer)', `"${spark.label}" into "${mergedLayer.name}": ${what} (${r.note})`);
    message('drawing-status', `\u2726 Created refined layer \u201c${mergedLayer.name}\u201d (${what}). Original kept untouched.`, false, [
      ...(sources.length ? [{
        label: sources.length > 1 ? 'Hide originals' : 'Hide original',
        tip: 'Hide original layers|Keep originals safely in Layers, just hidden while you work on the refined layer.',
        run: () => {
          pushUndo();
          sources.forEach(l => { l.visible = false; });
          rebuildAll();
          message('drawing-status', `Original hidden; working on \u201c${mergedLayer.name}\u201d.`);
        },
      }] : []),
      { label: '\u21b6 Undo', tip: 'Undo \u00b7 Cmd/Ctrl+Z', run: () => { fn.undo?.(); message('drawing-status', 'Undone.'); } },
    ]);
    return true;
  }
  const layer = S.layers.find(l => l.id === spark.layerId);
  if (!layer) { flashTray('That layer is gone. Try the refinement again.', true); return false; }
  const { next: plan, since } = refinedStrokes(spark, layer);
  const next = [...plan.map(stroke => (activeAdds.includes(stroke) ? { ...stroke, seq: nextSeq() } : stroke)), ...since];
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
  const r = spark.result;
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
    if (!$('refine-pick').hidden && pickMode === 'refine') {
      S.sparks.splice(S.sparks.indexOf(spark), 1);
      closeRefinePick();
      return;
    }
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
  const idx = S.sparks.indexOf(spark);
  if (idx !== -1) S.sparks.splice(idx, 1);
  renderOverlay();
  renderTray();
}

export function dismissSpark() {
  const spark = activeSpark();
  if (!spark) return;
  const what = { sketch: 'AI sketch', refine: 'AI refine', moment: 'AI moment' }[spark.kind];
  logEvent('artist', 'Skipped AI', `${what}${spark.prompt ? ` "${spark.prompt}"` : ''}`);
  S.sparks.splice(S.sparks.indexOf(spark), 1);
  if (spark.kind === 'refine' && !$('refine-pick').hidden && pickMode === 'refine') {
    syncRefineWorkbench();
  }
  renderOverlay();
  renderTray();
}

function retrySpark() {
  const spark = activeSpark();
  if (!spark) return;
  S.sparks.splice(S.sparks.indexOf(spark), 1);
  if (S.layers.some(layer => layer.id === spark.layerId)) S.activeId = spark.layerId;
  const sourceLayers = spark.combine?.sourceIds?.length
    ? S.layers.filter(l => spark.combine.sourceIds.includes(l.id))
    : null;
  startSpark(spark.kind, spark.prompt, spark.label, {
    ...(sourceLayers ? { sourceLayers, newLayer: true } : {}),
    reqMode: spark.reqMode || 'strokes',
    rawHow: spark.rawHow || '',
  });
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
  const refinePreview = computeRefinePreviewState();
  const panelOpen = !$('refine-pick')?.hidden && pickMode === 'refine';
  let showCanvasCurtain = false;

  if (refinePreview && refinePreview.hasChanges && (ready?.kind === 'refine' || (panelOpen && refineState.mode === 'polish'))) {
    const canvasView = panelOpen ? refineState.view : 'after';
    paintSceneView(octx, W, H, refinePreview, canvasView, () => {});
    showCanvasCurtain = panelOpen && canvasView === 'split';
  } else if (ready?.kind === 'moment') {
    octx.globalAlpha = revealProgress(ready);
    octx.drawImage(ready.img, 0, 0, W, H);
  } else if (ready && ready.kind !== 'refine') {
    octx.globalAlpha = ready.kind === 'sketch' ? 0.6 : 0.9;
    revealed(ready.result.strokes, revealProgress(ready)).forEach(stroke => drawStroke(octx, stroke));
  }

  const curtain = $('refine-curtain');
  if (curtain) {
    curtain.hidden = !showCanvasCurtain;
    if (showCanvasCurtain) $('refine-curtain-line')?.style.setProperty('--split', String(refineState.splitX));
  }
  if (panelOpen && refinePreview) renderRefineStage(refinePreview);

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
  const rawSheet = document.createElement('canvas');
  rawSheet.width = w;
  rawSheet.height = h;
  const rg = rawSheet.getContext('2d', { willReadFrequently: true });
  rg.drawImage(bitmap, 0, 0, w, h);
  const rawPx = rg.getImageData(0, 0, w, h).data;
  let transparentCount = 0;
  for (let i = 0; i < w * h; i++) if (rawPx[i * 4 + 3] < 32) transparentCount++;
  const isCutout = transparentCount > w * h * 0.08;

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
  if (isCutout) {
    for (let i = 0; i < w * h; i++) {
      const a = rawPx[i * 4 + 3];
      const r = px[i * 4], gg = px[i * 4 + 1], b = px[i * 4 + 2];
      const sat = Math.max(r, gg, b) - Math.min(r, gg, b);
      if (a > 48 && (lum[i] < 224 || sat > 28)) { mask[i] = 1; dark++; }
    }
  } else {
    for (let i = 0; i < w * h; i++) if (lum[i] < 110) { mask[i] = 1; dark++; }
  }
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
      ...(ready.kind === 'refine' && $('refine-pick')?.hidden ? [trayButton('\u2726 Studio', 'Refine studio|Open the Before/After preview studio, toggle steps, or adjust strength.', () => openRefinePick('refine'))] : []),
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
  $('refine-cancel').addEventListener('click', () => closeRefinePick({ discard: true }));
  $('refine-close').addEventListener('click', () => closeRefinePick());
  $('moment-close').addEventListener('click', closeMoment);

  // Refine studio mode tabs (Smart Strokes | Visual Sculpt | Instant Polish)
  document.querySelectorAll('#refine-modes [data-refine-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      setRefineMode(btn.dataset.refineMode);
    });
  });

  // View mode buttons (Split | After | Diff | Before)
  document.querySelectorAll('#refine-views [data-refine-view]').forEach(btn => {
    btn.addEventListener('click', () => setRefineView(btn.dataset.refineView));
  });

  // Interactive Before/After split dragging inside zoomed Refine Stage
  const stageWrap = $('refine-stage-wrap');
  if (stageWrap) {
    let draggingStage = false;
    const moveStageSplit = event => {
      const rect = stageWrap.getBoundingClientRect();
      if (!rect.width) return;
      setSplitPosition((event.clientX - rect.left) / rect.width);
    };
    stageWrap.addEventListener('pointerdown', event => {
      if (refineState.view !== 'split' || $('refine-stage-split')?.hidden) return;
      event.preventDefault();
      draggingStage = true;
      stageWrap.setPointerCapture?.(event.pointerId);
      moveStageSplit(event);
    });
    stageWrap.addEventListener('pointermove', event => { if (draggingStage) moveStageSplit(event); });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      stageWrap.addEventListener(t, () => { draggingStage = false; });
    }
  }

  // Interactive Before/After split curtain on main canvas
  const curtainKnob = $('refine-curtain-knob');
  if (curtainKnob) {
    let draggingCurtain = false;
    const moveCurtain = event => {
      const rect = $('canvas-frame').getBoundingClientRect();
      if (!rect.width) return;
      setSplitPosition((event.clientX - rect.left) / rect.width);
    };
    curtainKnob.addEventListener('pointerdown', event => {
      event.preventDefault();
      event.stopPropagation();
      draggingCurtain = true;
      curtainKnob.setPointerCapture?.(event.pointerId);
      moveCurtain(event);
    });
    curtainKnob.addEventListener('pointermove', event => { if (draggingCurtain) moveCurtain(event); });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      curtainKnob.addEventListener(t, () => { draggingCurtain = false; });
    }
  }

  // Strength slider & Instant Polish options & Sculpt apply options
  $('refine-strength').addEventListener('input', () => {
    const val = Number($('refine-strength').value) / 100;
    if (refineState.mode === 'polish') refineState.polishStrength = val;
    else refineState.strength = val;
    $('refine-strength-val').textContent = `${Math.round(val * 100)}%`;
    renderRefineStage();
    renderOverlay();
  });
  $('refine-polish-close').addEventListener('change', () => {
    refineState.polishClose = $('refine-polish-close').checked;
    renderRefineStage();
    renderOverlay();
  });
  $('refine-polish-taper').addEventListener('change', () => {
    refineState.polishTaper = $('refine-polish-taper').checked;
    renderRefineStage();
    renderOverlay();
  });
  document.querySelectorAll('#refine-sculpt-opts [data-sculpt-as]').forEach(btn => {
    btn.addEventListener('click', () => {
      refineState.sculptAs = btn.dataset.sculptAs;
      syncRefineWorkbench();
      renderOverlay();
    });
  });

  // Quick switch between Smart Strokes <-> Visual Sculpt on the same prompt
  $('refine-alt-mode').addEventListener('click', () => {
    const nextMode = refineState.mode === 'sculpt' ? 'strokes' : 'sculpt';
    setRefineMode(nextMode);
    if (!S.offline) $('refine-pick').requestSubmit();
  });

  // Commit button ("✓ Refine now" / "✓ Apply polish now")
  $('refine-apply').addEventListener('click', () => {
    $('refine-apply').blur();
    if (refineState.mode === 'polish') {
      applyLocalPolishNow();
      return;
    }
    if (currentRefineSpark()?.status === 'ready') acceptSpark();
  });

  $('refine-how').addEventListener('input', () => {
    if (pickMode === 'refine') syncRefineWorkbench();
  });

  $('refine-new-layer').addEventListener('change', () => {
    const choices = refineChoices();
    syncRefineCombineUI(choices);
    renderOverlay();
  });
  $('refine-all-layers').addEventListener('click', () => {
    const choices = refineChoices();
    if (!choices.length) return;
    const allOn = choices.every(l => refineSelected.has(l.id));
    refineSelected.clear();
    if (allOn) refineSelected.add((refineTarget(refineState.mode === 'sculpt') || choices[0]).id);
    else choices.forEach(l => refineSelected.add(l.id));
    for (const opt of $('refine-options').children) {
      opt.setAttribute('aria-checked', String(refineSelected.has(Number(opt.dataset.layerId))));
    }
    syncRefineCombineUI(choices);
    renderOverlay();
  });
  $('refine-pick').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeRefinePick(); }
  });
  $('refine-pick').addEventListener('submit', event => {
    event.preventDefault();
    const how = $('refine-how').value.trim().replace(/\s+/g, ' ').slice(0, 240);
    if (pickMode === 'reference' && how.length < 2) { $('refine-how').focus(); return; }
    if (pickMode === 'reference') {
      closeRefinePick();
      const pickedAt = S.layers.findIndex(item => item.id === refinePicked);
      const layer = [S.layers[pickedAt]].find(item => item && item.visible && inked(item));
      if (!layer) { flashTray('That layer is gone or empty. Try again.', true); return; }
      S.activeId = layer.id;
      renderLayersPanel();
      openRefCard(how, layer);
      return;
    }

    if (refineState.mode === 'polish') {
      applyLocalPolishNow();
      return;
    }

    document.activeElement?.blur?.();
    const allowRaster = refineState.mode === 'sculpt';
    const selectedLayers = S.layers.filter(item => item.visible && refineSelected.has(item.id)
      && (allowRaster ? inked(item) : item.strokes.some(s => !s.erase)));
    if (!selectedLayers.length) {
      flashTray(allowRaster ? 'Select a visible layer with ink first.' : 'This layer has no vector strokes \u2014 try Visual Sculpt.', true);
      return;
    }

    const reqMode = refineState.mode === 'sculpt' ? 'sculpt' : 'strokes';
    const makeNewLayer = selectedLayers.length > 1 || $('refine-new-layer').checked;
    if (makeNewLayer) {
      const names = selectedLayers.map(l => l.name).join(' + ');
      const combinePrompt = selectedLayers.length > 1
        ? `Combine and harmonize these layers (${names}) into one cohesive drawing: ${how.length >= 2 ? how : 'align shapes, smooth rough lines, close tiny gaps, and keep intentional details'}`
        : (how.length >= 2 ? how : QUICK_REFINE);
      const label = how.length >= 2 ? how : (selectedLayers.length > 1 ? `combine ${selectedLayers.length} layers` : 'clean up the lines');
      startSpark('refine', combinePrompt, label, { sourceLayers: selectedLayers, newLayer: true, reqMode, rawHow: how });
      return;
    }

    const layer = selectedLayers[0];
    S.activeId = layer.id;
    renderLayersPanel();
    const prompt = how.length >= 2 ? how : QUICK_REFINE;
    const label = how.length >= 2 ? how : 'clean up the lines';
    startSpark('refine', prompt, label, { reqMode, rawHow: how });
  });

  // Swipe-down to dismiss mobile bottom sheets
  for (const [id, closeFn] of [['spark-card', closeSpark], ['ref-card', closeRefCard], ['refine-pick', closeRefinePick], ['moment-pick', closeMoment]]) {
    let sheetSwipe = null;
    $(id).addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse' || window.innerWidth >= 1024) return;
      if (event.target.closest('input, button, select, textarea, .refine-stage-wrap')) return;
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
