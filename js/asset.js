import {
  $, S, W, H, MAX_LAYERS, TAG_PATTERN, typeLabel, el, plural, titleCase,
  reduceMotion, message, newLayer, resyncSeq, recount, logEvent, pendingEvents,
  busy, api, postJSON, reach, failed, fn,
} from './core.js';
import {
  hasInk, docLayers, paintStack, frameImage, drawStroke, rebuildAll, madeBy,
} from './render.js';
import {
  layerCanvas,
} from './render.js';
import {
  setTool, setFocus, startPlacing, inkBounds, placedStrokes,
} from './canvas.js';
import {
  renderOverlay, renderTray, openMoment, refineAsset,
} from './ai-flows.js';
import {
  loadGallery, findSimilar, deleteSingleAsset, scoreMeter, rankBadges,
  actionButton, lensBar, lensItems, LENSES, timingNote, wuEmpty,
} from './library.js';

const OFFLINE_NOTE = 'You\u2019re offline. This needs a connection; your pencil doesn\u2019t.';
const REVEAL_MS = reduceMotion() ? 0 : 900;
const showTop = () => { setFocus(false); fn.setView?.('studio'); };
const lensOf = id => LENSES.find(lens => lens.id === id);

// ---------------------------------------------------------------- tags
export function renderTagChips() {
  $('tag-chips').replaceChildren(...S.tags.map(tag => {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = tag;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '\u00d7';
    remove.setAttribute('aria-label', `Remove tag ${tag}`);
    remove.addEventListener('click', () => { S.tags = S.tags.filter(item => item !== tag); S.revision++; renderTagChips(); });
    chip.append(remove);
    return chip;
  }));
}
fn.renderTagChips = renderTagChips;

export function addTag(raw) {
  const tag = raw.toLowerCase().split(/\s+/).filter(Boolean).join(' ');
  if (!tag || S.tags.includes(tag)) return true;
  if (!TAG_PATTERN.test(tag)) {
    message('drawing-status', 'Tags are up to 30 letters, numbers, spaces, or hyphens.', true);
    return false;
  }
  if (S.tags.length >= 12) {
    message('drawing-status', 'A drawing can have up to 12 tags.', true);
    return false;
  }
  S.tags.push(tag);
  S.revision++;
  renderTagChips();
  return true;
}

// ---------------------------------------------------------------- save & open asset
export function renderSaveKind() {
  const updating = !!S.editing;
  $('save-label').textContent = updating ? `Save as v${S.editing.version + 1}` : 'Save asset';
  $('save-new').hidden = !updating;
  $('save-heading').textContent = updating ? `Save ${$('title').value.trim() || 'it'} as v${S.editing.version + 1}` : 'Save to your library';
  const placed = S.layers.filter(layer => layer.asset);
  $('placed-note').hidden = !placed.length;
  $('placed-note').textContent = placed.length
    ? `\u25c6 Placed here: ${placed.map(layer => `${layer.name} v${layer.asset.version}`).join(', ')}. Saved as an asset, they become plain strokes in it.`
    : '';
  fn.renderCrumbs?.();
}
fn.renderSaveKind = renderSaveKind;

function savePayload(name) {
  const base = { description: $('description').value.trim(), tags: S.tags };
  const updating = !!S.editing;
  const history = pendingEvents();
  const flattened = S.layers.filter(layer => layer.asset);
  if (flattened.length) {
    history.push({
      at: new Date().toISOString(), by: 'artist', action: 'Flattened',
      detail: flattened.map(layer => `${layer.name} v${layer.asset.version}`).join(', ').slice(0, 240),
    });
  }
  return {
    path: updating ? `/api/assets/${S.editing.id}` : '/api/assets',
    method: updating ? 'PUT' : 'POST',
    history,
    body: {
      name,
      type: $('asset-type').value,
      layers: docLayers().map(({ asset, ...layer }) => layer),
      ...base,
      history,
      ...(S.keptSparks.length ? { sparks: [...new Set(S.keptSparks)].slice(-24) } : {}),
      ...(S.pendingOrigin && !updating ? { origin: S.pendingOrigin } : {}),
    },
  };
}

async function nameIt() {
  if (S.offline) { message('drawing-status', 'Give it a name to keep it on this device.', true); $('title').focus(); return ''; }
  message('drawing-status', '\u2726 AI is naming it, describing it, and tagging it\u2026');
  try {
    const data = await postJSON('/api/describe', JSON.stringify({ title: '', description: $('description').value.trim(), layers: docLayers() }));
    if (!$('description').value.trim() && data.description) $('description').value = data.description;
    if (!S.tags.length) data.tags.forEach(addTag);
    const name = (data.name || titleCase(data.tags[0] || 'Untitled')).slice(0, 80);
    $('title').value = name;
    S.autoMeta = { signature: 'fresh', description: $('description').value.trim(), tags: [...S.tags] };
    return name;
  } catch (error) {
    message('drawing-status', `${error.message} Give it a name and save again.`, true);
    $('title').focus();
    return '';
  }
}

const artSignature = body => JSON.stringify([body.layers, body.type || null]);

async function duplicateCheck() {
  if (S.skipDuplicateCheck) { S.skipDuplicateCheck = false; return false; }
  message('drawing-status', 'Checking your library for look-alikes...');
  let matches;
  try {
    matches = (await postJSON('/api/assets/similar', JSON.stringify({ layers: docLayers() }))).items;
  } catch {
    return false;
  }
  if (!matches.length) return false;
  const match = matches[0];
  message('drawing-status', `This looks like "${match.name}" (v${match.version}) already in your library. Same thing?`, false, [
    {
      label: `Yes: save as v${match.version + 1} of ${match.name}`,
      tip: `New version|Saves this drawing as v${match.version + 1} of "${match.name}". Every earlier version is kept.`,
      run: () => {
        S.editing = { kind: 'asset', id: match.id, version: match.version };
        $('title').value = match.name;
        $('asset-type').value = match.type;
        renderSaveKind();
        S.skipDuplicateCheck = true;
        $('save-form').requestSubmit();
      },
    },
    { label: 'No, it\'s new', run: () => { S.skipDuplicateCheck = true; $('save-form').requestSubmit(); } },
    { label: `\u25c6 Open ${match.name}`, run: () => openAssetPage(match) },
  ]);
  return true;
}

async function saveCanvas(event) {
  event.preventDefault();
  if (!hasInk() || busy()) {
    message('drawing-status', 'Draw something on a visible layer before saving.', true);
    return;
  }
  if ($('tag-input').value.trim() && addTag($('tag-input').value)) $('tag-input').value = '';
  let name = $('title').value.trim();
  if (!name) {
    name = await nameIt();
    if (!name) return;
    $('title').value = name;
  }
  const request = savePayload(name);
  const signature = artSignature(request.body);
  if (S.autoMeta && S.autoMeta.signature !== 'fresh' && signature !== S.autoMeta.signature && request.body.description === S.autoMeta.description
    && request.body.tags.join('|') === S.autoMeta.tags.join('|')) {
    request.body.description = '';
    request.body.tags = [];
  }
  const payload = JSON.stringify(request.body);
  if (new Blob([payload]).size > 2 * 1024 * 1024) {
    message('drawing-status', 'This is over 2 MiB. Undo a few strokes, or export it instead.', true);
    return;
  }
  $('save').disabled = true;
  if (request.method === 'POST' && await duplicateCheck()) {
    $('save').disabled = false;
    return;
  }
  S.skipDuplicateCheck = false;
  const savingRevision = S.revision;
  const auto = !request.body.tags.length || !request.body.description;
  message('drawing-status', `Saving.${auto ? ' AI describes and tags it;' : ''} Voyage embeds it four ways (whole, look, meaning, tags) into Atlas...`);
  try {
    const saved = await api(request.path, { method: request.method, headers: { 'Content-Type': 'application/json' }, body: payload });
    S.savedRevision = savingRevision;
    if (saved.sparks_linked || request.body.sparks) S.keptSparks = [];
    if (request.history) {
      S.savedHistory = [...(request.method === 'PUT' ? S.savedHistory : []), ...request.history,
        { at: new Date().toISOString(), by: 'studio', action: 'Saved', detail: `v${saved.version}` }];
      S.journal = [];
      S.handStrokes = 0;
      S.pendingOrigin = null;
    }
    $('save').classList.remove('saved');
    void $('save').offsetWidth;
    $('save').classList.add('saved');
    if (saved.tags_status === 'auto' && S.revision === savingRevision) {
      S.tags = [...saved.tags];
      renderTagChips();
      if (saved.description && (!$('description').value.trim() || $('description').value.trim() === S.autoMeta?.description)) $('description').value = saved.description;
    }
    S.autoMeta = saved.tags_status === 'auto' ? { signature, description: $('description').value.trim(), tags: [...S.tags] }
      : saved.tags_status === 'provided' && S.autoMeta && $('description').value.trim() === S.autoMeta.description ? { ...S.autoMeta, signature } : null;
    const note = saved.tags_status === 'auto' ? ` AI described it${saved.description ? `: \u201c${saved.description}\u201d` : ''} \u00b7 #${(saved.tags || []).slice(0, 5).join(' #')}.`
      : saved.tags_status === 'unavailable' ? ' AI couldn\u2019t describe it this time; add words in Description & tags.' : '';
    S.editing = { kind: 'asset', id: saved.id, version: saved.version };
    const savedItem = { ...saved, type: saved.type || $('asset-type').value };
    message('drawing-status', `\u2713 Saved ${savedItem.type === 'environment' ? '\u25a3' : '\u25c6'} ${saved.name} v${saved.version}, searchable four ways.${note} Next:`, false, [
      { label: '\u2913 Export', tip: 'Export|SVG, PSD, OpenRaster, PNG, or all of them in a ZIP: named layers for your animation software.', run: () => openExport() },
      { label: '\u25ce Find similar', tip: 'Find similar|Its own vectors are the query: what looks like it, what means the same, what\u2019s tagged alike. No new embedding.', run: () => findSimilar(savedItem) },
      { label: '\u25c6 Its page', tip: 'Its page|Versions, sparks, variations, and its look-alikes from four perspectives.', run: () => openAssetPage(savedItem) },
      { label: '+ New asset', run: () => fn.newCanvas?.('asset') },
    ]);
    renderSaveKind();
    await loadGallery(S.currentQuery);
  } catch (error) {
    message('drawing-status', `${error.message} Your work is still on the canvas.`, true);
  } finally {
    $('save').disabled = false;
  }
}

async function openRecord(path, apply) {
  if (S.revision !== S.savedRevision && !confirm('Replace your current canvas? Unsaved changes will be lost.')) return;
  const loadingRevision = S.revision;
  try {
    const record = await api(path);
    if (S.revision !== loadingRevision) {
      message('drawing-status', 'You changed the canvas while loading. Open it again to replace it.', true);
      return;
    }
    S.layers = record.layers.map(layer => newLayer(layer.name, {
      visible: layer.visible, opacity: layer.opacity, strokes: layer.strokes, asset: layer.asset || null, raster: layer.raster || null,
    }));
    resyncSeq();
    S.journal = [];
    S.handStrokes = 0;
    S.savedHistory = record.history || [];
    S.pendingOrigin = null;
    S.activeId = ([...S.layers].reverse().find(layer => layer.visible) || S.layers[S.layers.length - 1]).id;
    S.undoStack.length = 0;
    S.redoStack.length = 0;
    S.opacityBefore = null;
    S.sparks.length = 0;
    S.keptSparks = [];
    $('flow-banner').hidden = true;
    setTool(S.drawTool);
    $('description').value = record.description || '';
    S.tags = [...(record.tags || [])];
    renderTagChips();
    const note = apply(record);
    S.revision++;
    S.savedRevision = S.revision;
    recount();
    rebuildAll();
    renderOverlay();
    renderTray();
    S.autoMeta = null;
    fn.setView?.('studio');
    renderSaveKind();
    message('drawing-status', note);
  } catch (error) {
    message('drawing-status', error.message, true);
  }
}

export const openAsset = id => openRecord(`/api/assets/${encodeURIComponent(id)}`, record => {
  S.editing = { kind: 'asset', id: record.id, version: record.version };
  $('title').value = record.name;
  $('asset-type').value = record.type;
  return `Editing asset "${record.name}" v${record.version}. Saving makes v${record.version + 1}; every version is kept (and exportable).`;
});
fn.openAsset = openAsset;

// ---------------------------------------------------------------- Asset Page
let pageAsset = null;
let pageRequest = null;
let pageFound = null;
const closeAssetPage = run => () => { $('asset-page').close(); run(pageAsset); };

function renderAssetHead(item) {
  $('ap-title').textContent = item.name;
  $('ap-sub').textContent = item.type ? `${typeLabel(item.type)} \u00b7 v${item.version}` : '';
  $('ap-about').textContent = item.description || '';
  $('ap-about').hidden = !item.description;
  $('ap-tags').replaceChildren(...(item.tags || []).map(tag => el('span', 'asset-page-tag', `#${tag}`)));
  $('ap-tags').hidden = !item.tags?.length;
}

export function openAssetPage(item) {
  pageAsset = item;
  $('ap-meta-form').hidden = true;
  renderAssetHead(item);
  $('ap-thumb').src = item.image_url || `/api/assets/${encodeURIComponent(item.id)}/image`;
  if (!$('asset-page').open) $('asset-page').showModal();
  loadAssetPage();
}
fn.openAssetPage = openAssetPage;

function pageCard(item, index, note = '') {
  const card = el('article', 'wu-card asset-twin');
  card.style.setProperty('--i', index);
  const go = () => openAssetPage(item);
  const figure = el('button', 'wu-figure');
  figure.type = 'button';
  figure.setAttribute('aria-label', `Open ${item.name}`);
  const image = el('img');
  image.src = item.image_url;
  image.alt = '';
  figure.append(image);
  figure.addEventListener('click', go);
  const text = el('div', 'card-text');
  text.append(el('strong', '', item.name), el('small', '', `${typeLabel(item.type)} \u00b7 v${item.version}`));
  if (note) text.append(el('p', 'why', note));
  const badges = rankBadges(item);
  if (badges) text.append(badges);
  else if (item.score != null) text.append(scoreMeter(item.score));
  const actions = el('div', 'wu-actions');
  actions.append(
    actionButton('Open', 'where-mini', `Open ${item.name}|Its page.`, go),
    actionButton('Edit', '', null, () => { $('asset-page').close(); openAsset(item.id); }),
  );
  card.append(figure, text, actions);
  return card;
}

function renderPageFound() {
  const { data, lens } = pageFound;
  $('ap-lenses').replaceChildren(...lensBar(data, lens, next => { pageFound.lens = next; renderPageFound(); }));
  const items = lensItems(data, lens);
  $('ap-similar').replaceChildren(...(items.length ? items.map((item, i) => pageCard(item, i))
    : [wuEmpty('Nothing close in this view.', 'Try another perspective: what looks alike may not mean the same.')]));
  $('ap-similar-count').textContent = `(${items.length})`;
  message('ap-status', `${lensOf(lens).icon} ${lensOf(lens).name}.${timingNote(data.timing)}`);
}

async function loadAssetPage() {
  if (!pageAsset) return;
  pageRequest?.abort();
  const controller = new AbortController();
  pageRequest = controller;
  const id = encodeURIComponent(pageAsset.id);
  message('ap-status', 'Looking at it four ways\u2026');
  for (const box of ['ap-similar', 'ap-family', 'ap-versions', 'ap-sparks']) $(box).replaceChildren();
  try {
    const [asset, similar, versions] = await Promise.all([
      api(`/api/assets/${id}`, { signal: controller.signal }),
      api(`/api/assets/${id}/similar`, { signal: controller.signal }).catch(error => ({ error })),
      api(`/api/assets/${id}/versions`, { signal: controller.signal }),
    ]);
    if (controller.signal.aborted) return;
    pageAsset = { ...pageAsset, ...asset, image_url: `/api/assets/${id}/image?v=${asset.version}` };
    $('ap-thumb').src = pageAsset.image_url;
    renderAssetHead(pageAsset);
    if (similar.error) message('ap-status', similar.error.message, true);
    else { pageFound = { data: similar, lens: 'blend' }; renderPageFound(); }
    const family = asset.family || { parent: null, variants: [], siblings: [] };
    const kin = [
      ...(family.parent ? [[family.parent, `Original \u00b7 varied from v${family.parent.from_version}`]] : []),
      ...family.variants.map(v => [v, `Variant: ${v.origin?.brief || ''}`]),
      ...(family.siblings || []).map(v => [v, `Sibling: ${v.origin?.brief || ''}`]),
    ];
    $('ap-family').replaceChildren(...(kin.length ? kin.map(([item, why], i) => pageCard({ ...item, score: null }, i, why))
      : [wuEmpty('No variations yet.', 'Tap \u2726 Variations to plan lookalikes from it: AI edits its strokes, you keep the ones you like.')]));
    $('ap-family-count').textContent = `(${kin.length})`;
    renderShelf(asset.sparks || []);
    $('ap-versions').replaceChildren(...versions.items.slice().reverse().map(row => {
      const tile = el('figure', 'evo-step');
      const image = el('img');
      image.src = row.image_url;
      image.alt = `Version ${row.version}`;
      image.loading = 'lazy';
      const caption = el('figcaption');
      caption.append(el('b', '', `v${row.version}`), ` ${row.stats ? `${plural(row.stats.strokes, 'stroke')} \u00b7 ${Math.round(row.stats.hand_share * 100)}% hand` : ''}`);
      const out = actionButton('\u2913', '', `Export v${row.version}|Any saved version exports, exactly as it was.`, () => { $('asset-page').close(); openExport(pageAsset, row.version); });
      tile.append(image, caption, out);
      return tile;
    }));
    $('ap-versions-count').textContent = `(${versions.items.length})`;
  } catch (error) {
    if (error.name !== 'AbortError') message('ap-status', error.message, true);
  }
}

const SPARK_KINDS = { idea: ['\u2726', 'Spark'], reference: ['\u25c7', 'Reference'], moment: ['\u25a3', 'Moment'] };
function renderShelf(shelf) {
  $('ap-sparks-count').textContent = `(${shelf.length})`;
  $('ap-sparks').replaceChildren(...(shelf.length ? shelf.map((spark, i) => sparkCard(spark, i))
    : [wuEmpty('No sparks kept yet.', 'Open an asset on the canvas and tap Spark, Reference, or Moment. What you keep and save shows up here.')]));
}

function sparkCard(spark, index) {
  const [icon, kind] = SPARK_KINDS[spark.kind] || ['\u2726', spark.kind];
  const card = el('article', `ap-spark ${spark.kind}`);
  card.style.setProperty('--i', index);
  if (spark.image_url) {
    const link = el('a', 'ap-spark-figure');
    link.href = spark.image_url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.setAttribute('aria-label', `Open the ${kind.toLowerCase()} picture`);
    const image = el('img');
    image.src = spark.image_url;
    image.alt = '';
    image.loading = 'lazy';
    link.append(image);
    card.append(link);
  }
  const text = el('div', 'card-text');
  text.append(el('small', 'ap-spark-kind', `${icon} ${kind}${spark.version ? ` \u00b7 kept in v${spark.version}` : ''}`), el('strong', '', spark.prompt));
  if (spark.why) text.append(el('p', 'why', spark.why));
  if (spark.kind === 'idea' && spark.rule) text.append(el('p', 'why', `Rule: ${spark.rule}`));
  const remove = actionButton('\u00d7', 'ap-spark-remove', 'Take it off the shelf|The asset itself doesn\u2019t change.', async () => {
    try {
      await api(`/api/sparks/${encodeURIComponent(spark.id)}`, { method: 'DELETE' });
      card.remove();
      $('ap-sparks-count').textContent = `(${$('ap-sparks').querySelectorAll('.ap-spark').length})`;
    } catch (error) {
      message('ap-status', error.message, true);
    }
  });
  remove.setAttribute('aria-label', `Remove this ${kind.toLowerCase()} from the shelf`);
  card.append(text, remove);
  return card;
}

// ---------------------------------------------------------------- Export
const EXPORTS = [
  { id: 'zip', name: 'Everything', ext: 'ZIP', for: 'SVG + PSD + ORA + PNG, one PNG per layer, strokes.json, metadata.json' },
  { id: 'svg', name: 'Vector layers', ext: 'SVG', for: 'Adobe Animate, Toon Boom Harmony, OpenToonz, Illustrator, Inkscape' },
  { id: 'psd', name: 'Layered raster', ext: 'PSD', for: 'Photoshop, Harmony, Animate, TVPaint, Clip Studio Paint, Krita' },
  { id: 'ora', name: 'OpenRaster', ext: 'ORA', for: 'Krita, GIMP, MyPaint' },
  { id: 'png', name: 'Transparent', ext: 'PNG', for: 'Compositing, game engines, After Effects, anything' },
];
let exportFormat = 'zip';
let exportTarget = null;

function renderExportFormats() {
  $('ex-formats').replaceChildren(...EXPORTS.map(format => {
    const card = el('button', 'ex-format');
    card.type = 'button';
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(format.id === exportFormat));
    card.append(el('b', '', format.ext), el('span', '', format.name), el('small', '', format.for));
    card.addEventListener('click', () => { exportFormat = format.id; renderExportFormats(); });
    return card;
  }));
  $('ex-trim-row').hidden = !['svg', 'png'].includes(exportFormat);
}

export async function openExport(item = null, version = null) {
  if (!item && S.editing?.kind === 'asset' && S.revision === S.savedRevision) item = { id: S.editing.id, name: $('title').value.trim(), version: S.editing.version };
  if (!item && !hasInk()) { fn.flashTray?.('Draw something first, then export it.', true); return; }
  exportTarget = item ? { item, version } : null;
  $('ex-sub').textContent = item ? `${item.name}${version ? ` \u00b7 v${version}` : item.version ? ` \u00b7 v${item.version}` : ''}`
    : `${$('title').value.trim() || 'This canvas'} \u00b7 as it is now (not saved)`;
  $('ex-version-row').hidden = true;
  renderExportFormats();
  message('ex-status', S.offline ? 'Offline: PNG exports right here; the layered formats come back with the connection.' : '');
  $('export').showModal();
  if (item && !S.offline) {
    try {
      const versions = (await api(`/api/assets/${encodeURIComponent(item.id)}/versions`)).items;
      if (versions.length > 1) {
        $('ex-version').replaceChildren(...versions.slice().reverse().map(row => pickOption(String(row.version), `v${row.version}${row.version === versions.length ? ' (latest)' : ''}`)));
        $('ex-version').value = String(version || versions[versions.length - 1].version);
        $('ex-version-row').hidden = false;
      }
    } catch { /* latest version exports without picker */ }
  }
}
fn.openExport = openExport;

const pickOption = (value, label) => {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = label;
  return node;
};

function saveBlob(blob, filename) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function downloadPicture(url, name) {
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name.replace(/[^\w -]+/g, '').trim().slice(0, 60) || 'moment'}.png`;
  link.click();
}
fn.downloadPicture = downloadPicture;

function canvasPng() {
  const scale = Number($('ex-scale').value);
  const out = document.createElement('canvas');
  out.width = W * scale;
  out.height = H * scale;
  const c = out.getContext('2d');
  c.scale(scale, scale);
  for (const layer of S.layers) {
    if (!layer.visible) continue;
    c.globalAlpha = layer.opacity;
    c.drawImage(layerCanvas(layer.id), 0, 0, W, H);
  }
  out.toBlob(blob => saveBlob(blob, `${($('title').value.trim() || 'underdraw').replace(/[^\w-]+/g, '-').toLowerCase()}.png`), 'image/png');
}

// ---------------------------------------------------------------- Variations
const VAR_CONCURRENCY = 3;
let varAsset = null;
let varPlan = [];
let varResults = [];
let varToken = null;

export function openVariations(item, goal = '') {
  varAsset = item;
  varPlan = [];
  varResults = [];
  varToken = {};
  $('var-title').textContent = item.name;
  $('var-thumb').src = item.image_url || `/api/assets/${encodeURIComponent(item.id)}/image`;
  $('var-plan-step').hidden = true;
  $('var-results-step').hidden = true;
  message('var-status', '');
  if (!$('variations').open) $('variations').showModal();
  $('var-goal').value = goal;
  if (goal) planVariations();
  else $('var-goal').focus();
}
fn.openVariations = openVariations;

async function planVariations() {
  const goal = $('var-goal').value.trim();
  if (goal.length < 3) { $('var-goal').focus(); return; }
  const token = varToken;
  $('var-plan').disabled = true;
  message('var-status', 'Planning... you can edit every line next.');
  try {
    const data = await postJSON(`/api/assets/${encodeURIComponent(varAsset.id)}/variations/plan`,
      JSON.stringify({ goal, count: Number($('var-count').value) }));
    if (token !== varToken) return;
    varPlan = data.items;
    renderPlan();
    $('var-plan-step').hidden = false;
    message('var-status', `${varPlan.length} ideas for "${goal}". Rewrite, remove, or add any, then draw them.`);
    $('var-plan-step').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (error) {
    message('var-status', error.message, true);
  } finally {
    $('var-plan').disabled = false;
  }
}

function renderPlan() {
  $('var-plan-list').replaceChildren(...varPlan.map((item, i) => {
    const row = el('li', 'var-plan-row');
    row.style.setProperty('--i', i);
    const name = el('input', 'var-name');
    name.value = item.name;
    name.maxLength = 40;
    name.setAttribute('aria-label', `Name of variation ${i + 1}`);
    name.addEventListener('input', () => { item.name = name.value; });
    const brief = el('textarea', 'var-brief');
    brief.rows = 2;
    brief.value = item.brief;
    brief.maxLength = 200;
    brief.placeholder = 'What changes? e.g. holds a round shield';
    brief.setAttribute('aria-label', `What changes in variation ${i + 1}`);
    brief.addEventListener('input', () => { item.brief = brief.value; });
    const remove = actionButton('\u00d7', 'var-remove', 'Remove this one', () => { varPlan.splice(i, 1); renderPlan(); });
    remove.setAttribute('aria-label', `Remove variation ${i + 1}`);
    row.append(name, brief, remove);
    return row;
  }));
  $('var-plan-add').disabled = varPlan.length >= 9;
  $('var-draw').textContent = `\u2726 Draw ${varPlan.length} variation${varPlan.length === 1 ? '' : 's'}`;
  $('var-draw').disabled = !varPlan.length;
}

function drawVariations() {
  const plan = varPlan.map(item => ({ name: item.name.trim() || 'Variation', brief: item.brief.trim() })).filter(item => item.brief.length >= 3);
  if (!plan.length) { message('var-status', 'Give each variation a few words about what changes.', true); return; }
  varToken = {};
  const token = varToken;
  varResults = plan.map(item => ({ ...item, status: 'pending' }));
  $('var-results-step').hidden = false;
  renderVarResults();
  $('var-results-step').scrollIntoView({ behavior: 'smooth', block: 'start' });
  message('var-status', `Drawing ${plan.length}, ${VAR_CONCURRENCY} at a time. Each one edits ${varAsset.name}'s strokes.`);
  let next = 0;
  const worker = async () => { while (token === varToken && next < varResults.length) await drawOne(varResults[next++], token); };
  for (let i = 0; i < Math.min(VAR_CONCURRENCY, varResults.length); i++) worker();
}

async function drawOne(item, token = varToken) {
  item.status = 'pending';
  item.error = null;
  renderVarResults();
  try {
    const result = await postJSON(`/api/assets/${encodeURIComponent(varAsset.id)}/variations`, JSON.stringify({ brief: item.brief }));
    if (token !== varToken) return;
    Object.assign(item, { status: 'ready', result });
  } catch (error) {
    if (token !== varToken) return;
    Object.assign(item, { status: 'error', error: error.message });
  }
  renderVarResults();
}

function variationImage(strokes, diff) {
  const stack = diff
    ? [{ visible: true, opacity: 0.22, strokes: strokes.filter(s => !s.ai) }, { visible: true, opacity: 1, strokes: strokes.filter(s => s.ai) }]
    : [{ visible: true, opacity: 1, strokes }];
  return frameImage(stack, 360);
}

function renderVarResults() {
  const ready = varResults.filter(item => item.status === 'ready').length;
  const kept = varResults.filter(item => item.status === 'kept');
  $('var-keep-all').hidden = ready < 2;
  $('var-keep-all').textContent = `Keep all ${ready} ready`;
  $('var-lineup').hidden = !kept.length;
  $('var-lineup').textContent = `\u25a3 Line up all ${kept.length + 1}`;
  $('var-lineup').dataset.tip = `Line-up sheet|Places ${varAsset?.name} and the ${kept.length} you kept side by side, like a model sheet. Export it, or save it as an idea.`;
  $('var-results').replaceChildren(...varResults.map((item, i) => {
    const card = el('article', `var-card ${item.status}`);
    card.style.setProperty('--i', i);
    const figure = el('div', 'var-figure');
    if (item.result) figure.append(variationImage(item.result.strokes, item.diff));
    else figure.append(el('span', 'var-wait', item.status === 'error' ? '\u26a0' : '\u2726 Drawing\u2026'));
    const text = el('div', 'card-text');
    text.append(el('strong', '', item.name), el('small', '', item.brief));
    if (item.result) {
      const stats = el('p', 'var-stats');
      stats.append(el('b', 'hand', `\u270d ${item.result.kept} of your ${item.result.source_strokes} strokes kept`), el('b', 'ai', `\u2726 ${item.result.added} added`));
      stats.dataset.tip = `What AI did|${item.result.note}. Your kept strokes are exactly yours, untouched. New strokes stay marked as AI, even after you edit around them.`;
      text.append(stats);
    }
    if (item.error) text.append(el('p', 'why outdated', item.error));
    const actions = el('div', 'wu-actions');
    if (item.status === 'ready') {
      actions.append(
        actionButton('Keep', 'primary-mini', 'Keep|Saves it as a new asset, linked to the original, with its brief in the history.', () => keepVariation(item)),
        actionButton('Finish by hand', '', 'Finish by hand|Opens it on the canvas. Fix anything, then save it as an asset (it stays linked to the original).', () => editVariation(item)),
        actionButton(item.diff ? 'Show all' : '\u2726 Changes', '', 'Changes|Fades your strokes so only what AI added stands out.', () => { item.diff = !item.diff; renderVarResults(); }),
        actionButton('\u21bb', '', 'Try again|Same brief, a new attempt.', () => drawOne(item)),
      );
    } else if (item.status === 'error') {
      actions.append(actionButton('\u21bb Try again', '', null, () => drawOne(item)));
    } else if (item.status === 'kept') {
      actions.append(
        el('span', 'kept-note', '\u2714 Kept'),
        actionButton('\u25c6 Place', 'primary-mini', null, () => { $('variations').close(); startPlacing(item.saved); }),
      );
    } else if (item.status === 'saving') {
      actions.append(el('span', 'kept-note', 'Saving\u2026'));
    }
    card.append(figure, text, actions);
    return card;
  }));
}

function variationOrigin(item) {
  const { result } = item;
  return { asset_id: result.source.asset_id, version: result.source.version, brief: item.brief, kept: result.kept, added: result.added };
}

async function keepVariation(item) {
  item.status = 'saving';
  renderVarResults();
  try {
    item.saved = await postJSON('/api/assets', JSON.stringify({
      name: item.name.slice(0, 80), type: varAsset.type || 'prop', description: item.brief, tags: varAsset.tags || [],
      layers: [{ name: item.name.slice(0, 40), strokes: item.result.strokes }], origin: variationOrigin(item), history: [],
    }));
    item.status = 'kept';
    message('var-status', `Kept "${item.saved.name}". It's in your library, linked to ${varAsset.name}.`);
    loadGallery(S.currentQuery);
  } catch (error) {
    item.status = 'ready';
    message('var-status', error.message, true);
  }
  renderVarResults();
}

async function keepAllVariations() {
  for (const item of varResults.filter(entry => entry.status === 'ready')) await keepVariation(item);
}

export function loadCanvas(stack, { title = '', note }) {
  S.layers = stack;
  resyncSeq();
  S.activeId = S.layers[S.layers.length - 1].id;
  S.undoStack.length = 0;
  S.redoStack.length = 0;
  S.sparks.length = 0;
  S.keptSparks = [];
  S.journal = [];
  S.handStrokes = 0;
  S.savedHistory = [];
  S.pendingOrigin = null;
  S.editing = null;
  $('title').value = title;
  setTool(S.drawTool);
  recount();
  rebuildAll();
  renderOverlay();
  renderTray();
  renderSaveKind();
  S.revision++;
  S.autoMeta = null;
  fn.setView?.('studio');
  message('drawing-status', note);
}
fn.loadCanvas = loadCanvas;

function editVariation(item) {
  if (S.revision !== S.savedRevision && !confirm('Replace your current canvas? Unsaved changes will be lost.')) return;
  $('variations').close();
  loadCanvas([newLayer(item.name.slice(0, 40), { strokes: item.result.strokes.slice() })], {
    title: item.name,
    note: `"${item.name}" is on the canvas: ${item.result.kept} of your strokes, ${item.result.added} new \u2726. Finish it by hand, then Save asset. It stays linked to ${varAsset.name}.`,
  });
  $('asset-type').value = varAsset.type || 'prop';
  $('description').value = item.brief;
  S.tags = [...(varAsset.tags || [])];
  renderTagChips();
  S.pendingOrigin = variationOrigin(item);
}

function formation(n) {
  const rows = n <= 4 ? [n] : [Math.ceil(n / 2), Math.floor(n / 2)];
  const specs = rows.length === 1 ? [{ x: 0.05, y: 0.3, w: 0.9, h: 0.6 }] : [{ x: 0.12, y: 0.08, w: 0.76, h: 0.42 }, { x: 0.03, y: 0.42, w: 0.94, h: 0.56 }];
  return rows.flatMap((count, r) => Array.from({ length: count }, (_, i) => {
    const spec = specs[r];
    const cell = spec.w / count;
    return { x: (spec.x + cell * i + cell * 0.06) * W, y: spec.y * H, w: cell * 0.88 * W, h: spec.h * H };
  }));
}

async function lineUpVariations() {
  const kept = varResults.filter(item => item.status === 'kept');
  if (!kept.length) return;
  if (S.revision !== S.savedRevision && !confirm('Replace your current canvas? Unsaved changes will be lost.')) return;
  try {
    const original = await api(`/api/assets/${encodeURIComponent(varAsset.id)}`);
    const cast = [
      { id: original.id, version: original.version, name: original.name, strokes: original.layers.filter(l => l.visible).flatMap(l => l.strokes) },
      ...kept.map(item => ({ id: item.saved.id, version: item.saved.version, name: item.saved.name, strokes: item.result.strokes })),
    ].slice(0, MAX_LAYERS - 1);
    const boxes = formation(cast.length);
    const placed = cast.map((member, i) => newLayer(member.name.slice(0, 40), {
      strokes: placedStrokes({ strokes: member.strokes, bbox: inkBounds(member.strokes) }, boxes[i]).map(stroke => ({ ...stroke, seq: i + 1, ms: undefined })),
      asset: { asset_id: member.id, version: member.version },
    }));
    $('variations').close();
    loadCanvas([...placed, newLayer('Draw here')], {
      title: `${original.name} line-up`,
      note: `A line-up of ${cast.length}: ${original.name} and its variations, each a layer that remembers its asset. \u2913 Export it as a model sheet, or save it as one.`,
    });
    $('asset-type').value = 'other';
    cast.forEach((member, i) => logEvent('artist', 'Placed', `${member.name} v${member.version}${i ? ` (a variation of ${varAsset.name})` : ' (the original)'}`));
  } catch (error) {
    message('var-status', error.message, true);
  }
}

// ---------------------------------------------------------------- Breakdown & replay
let bd = null;
const BY = { artist: ['\u270d', 'You'], ai: ['\u2726', 'AI'], studio: ['\u2699', 'Studio'] };

function ago(iso) {
  const seconds = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function bdShow() {
  if (!bd) return;
  stopReplay();
  const c = $('bd-canvas').getContext('2d');
  c.fillStyle = '#ffffff';
  c.fillRect(0, 0, W, H);
  paintStack(c, bd.stack);
}

const strokeLength = stroke => stroke.points.reduce((sum, p, i) => (i ? sum + Math.hypot((p.x - stroke.points[i - 1].x) * W, (p.y - stroke.points[i - 1].y) * H) : 0), 0);

function artMath(stack) {
  const weight = new Map();
  let strokes = 0, erasers = 0, ink = 0, ms = 0;
  for (const layer of stack) {
    for (const stroke of layer.strokes) {
      ms += stroke.ms || 0;
      if (stroke.erase) { erasers++; continue; }
      if (!layer.visible) continue;
      strokes++;
      const length = strokeLength(stroke);
      ink += length;
      weight.set(stroke.color, (weight.get(stroke.color) || 0) + length * stroke.width + stroke.width ** 2);
      if (stroke.fill) weight.set(stroke.fill, (weight.get(stroke.fill) || 0) + 2000);
    }
  }
  const palette = [...weight.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([color]) => color);
  return { strokes, erasers, ink: Math.round(ink), ms, palette };
}

const shortNumber = n => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const duration = ms => (ms < 1000 ? (ms ? '<1s' : '\u2014') : ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60000)}m ${Math.round(ms % 60000 / 1000)}s`);

function renderArtMath(stack) {
  const math = artMath(stack);
  const tile = (value, label, tip) => {
    const box = el('div', 'math-tile');
    box.dataset.tip = tip;
    box.append(el('b', '', value), el('span', '', label));
    return box;
  };
  const swatches = el('div', 'math-palette');
  swatches.dataset.tip = 'Palette|The colors that carry the most ink, in order.';
  for (const color of math.palette) {
    const swatch = el('span', 'swatch-dot');
    swatch.style.background = color;
    swatch.title = color;
    swatches.append(swatch);
  }
  $('bd-math').replaceChildren(
    tile(String(math.strokes), 'strokes', 'Strokes|Lines and shapes you can see (erasers and hidden layers excluded).'),
    tile(`${shortNumber(math.ink)} px`, 'of line', 'Ink|Total length of every visible line, in canvas pixels.'),
    tile(duration(math.ms), 'pencil down', 'Time drawing|How long the pencil was actually on the paper, summed over strokes.'),
    tile(String(math.erasers), math.erasers === 1 ? 'eraser pass' : 'eraser passes', 'Erasing|Every correction counts. This is how drawings get good.'),
    swatches,
  );
}

function stopReplay() {
  if (!bd) return;
  if (bd.replay) cancelAnimationFrame(bd.replay);
  bd.replay = null;
  if (bd.recorder) { bd.recorder.cancelled = true; bd.recorder.stop(); bd.recorder = null; }
  $('bd-replay').textContent = '\u270e Watch it being made';
  $('bd-export').disabled = false;
}

function processPlayer(stack) {
  const items = [];
  let order = 0;
  stack.forEach((layer, index) => {
    if (!layer.visible) return;
    for (const stroke of layer.strokes) items.push({ stroke, index, key: stroke.seq ?? 1e9 + order, order: order++ });
  });
  items.sort((a, b) => a.key - b.key || a.order - b.order);
  const sheets = stack.map(() => {
    const sheet = document.createElement('canvas');
    sheet.width = W;
    sheet.height = H;
    return sheet;
  });
  let drawn = 0;
  let ai = 0;
  return {
    total: items.length,
    length: Math.min(9000, Math.max(2500, items.length * 70)),
    get drawn() { return drawn; },
    advance(target) {
      while (drawn < Math.min(target, items.length)) {
        const { stroke, index } = items[drawn++];
        if (stroke.ai) ai++;
        drawStroke(sheets[index].getContext('2d'), stroke);
      }
    },
    paint(ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, H);
      stack.forEach((layer, index) => {
        if (!layer.visible) return;
        ctx.globalAlpha = layer.opacity;
        ctx.drawImage(sheets[index], 0, 0);
      });
      ctx.globalAlpha = 1;
    },
    caption() {
      if (!drawn) return '';
      const { stroke, index } = items[drawn - 1];
      const who = stroke.ai ? '\u2726 AI, accepted' : stroke.kit ? '\u2728 starter kit' : stack[index].asset ? '\u25c6 placed asset' : '\u270d your hand';
      return drawn < items.length ? `Stroke ${drawn} of ${items.length} \u00b7 ${who}`
        : `${items.length} strokes, in the order they were made${ai ? ` (${ai} by AI, all accepted by you)` : ''}.`;
    },
  };
}

function replayProcess() {
  if (!bd) return;
  if (bd.replay || bd.recorder) { stopReplay(); bdShow(); return; }
  const player = processPlayer(bd.stack);
  if (!player.total) return;
  const out = $('bd-canvas').getContext('2d');
  const start = performance.now();
  $('bd-replay').textContent = '\u25a0 Stop';
  const tick = now => {
    player.advance(REVEAL_MS ? Math.ceil(player.total * (now - start) / player.length) : player.total);
    player.paint(out);
    $('bd-caption').textContent = player.caption();
    if (player.drawn < player.total) bd.replay = requestAnimationFrame(tick);
    else { bd.replay = null; $('bd-replay').textContent = '\u21bb Watch again'; }
  };
  bd.replay = requestAnimationFrame(tick);
}

const VIDEO_TYPE = (() => {
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) return '';
  return ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4']
    .find(type => MediaRecorder.isTypeSupported(type)) || '';
})();

function exportReplay() {
  if (!bd || !VIDEO_TYPE) return;
  stopReplay();
  const stack = bd.stack;
  const player = processPlayer(stack);
  if (!player.total) return;
  const title = $('bd-title').textContent.trim() || 'Untitled';
  const counts = madeBy(stack);
  const ink = counts.hand + counts.ai + counts.kit + counts.placed;
  const hand = ink ? Math.round(counts.hand / ink * 100) : 100;
  const math = artMath(stack);
  const film = document.createElement('canvas');
  film.width = W;
  film.height = H;
  const ctx = film.getContext('2d');
  const recorder = new MediaRecorder(film.captureStream(30), { mimeType: VIDEO_TYPE, videoBitsPerSecond: 5e6 });
  const chunks = [];
  recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
  recorder.onstop = () => {
    $('bd-export').disabled = false;
    $('bd-replay').textContent = '\u270e Watch it being made';
    if (recorder.cancelled || !chunks.length) { $('bd-caption').textContent = recorder.cancelled ? 'Recording stopped.' : 'Recording failed. Please try again.'; return; }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(chunks, { type: VIDEO_TYPE.split(';')[0] }));
    link.download = `${title.replace(/[^\w-]+/g, '-').toLowerCase()}-process.${VIDEO_TYPE.includes('mp4') ? 'mp4' : 'webm'}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    $('bd-caption').textContent = `Saved ${link.download}: ${player.total} strokes, ${hand}% your hand.`;
  };
  const band = (text, sub) => {
    ctx.fillStyle = 'rgba(255,255,255,.9)';
    ctx.fillRect(0, H - 64, W, 64);
    ctx.fillStyle = '#123b38';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = '600 24px system-ui, sans-serif';
    ctx.fillText(text, 28, H - 32);
    ctx.textAlign = 'right';
    ctx.font = '18px system-ui, sans-serif';
    ctx.fillStyle = '#5d706b';
    ctx.fillText(sub, W - 28, H - 32);
  };
  const TITLE_MS = 1400;
  const HOLD_MS = 2600;
  const start = performance.now();
  const out = $('bd-canvas').getContext('2d');
  bd.recorder = recorder;
  recorder.start(250);
  $('bd-export').disabled = true;
  $('bd-replay').textContent = '\u25a0 Stop';
  const tick = now => {
    const t = now - start;
    if (t < TITLE_MS) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, H);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#123b38';
      ctx.font = '700 64px Georgia, serif';
      ctx.fillText(title, W / 2, H / 2 - 24);
      ctx.fillStyle = '#5d706b';
      ctx.font = '24px system-ui, sans-serif';
      ctx.fillText('watch it being made, stroke by stroke', W / 2, H / 2 + 36);
      $('bd-caption').textContent = '\u25cf Recording\u2026';
    } else if (t < TITLE_MS + player.length) {
      player.advance(Math.ceil(player.total * (t - TITLE_MS) / player.length));
      player.paint(ctx);
      band(player.caption(), title);
    } else {
      player.advance(player.total);
      player.paint(ctx);
      band(`${plural(player.total, 'stroke')} \u00b7 ${hand}% your hand \u00b7 ${duration(math.ms)} pencil down`, 'made with \u2726 Underdraw');
    }
    out.drawImage(film, 0, 0);
    if (t < TITLE_MS + player.length + HOLD_MS) bd.replay = requestAnimationFrame(tick);
    else { bd.replay = null; bd.recorder = null; recorder.stop(); }
  };
  bd.replay = requestAnimationFrame(tick);
}

function renderEvolution(versions) {
  $('bd-evolution-group').hidden = !versions?.length;
  if (!versions?.length) return;
  $('bd-evolution').replaceChildren(...versions.map((version, i) => {
    const card = el('button', 'evo-card');
    card.type = 'button';
    card.style.setProperty('--i', i);
    const image = el('img');
    image.src = version.image_url;
    image.alt = `Version ${version.version}`;
    image.loading = 'lazy';
    const stats = version.stats || {};
    const previous = versions[i - 1]?.stats;
    const delta = previous ? stats.strokes - previous.strokes : null;
    card.append(image, el('b', '', `v${version.version}`),
      el('small', '', `${plural(stats.strokes || 0, 'stroke')}${delta ? ` (${delta > 0 ? '+' : ''}${delta})` : ''} \u00b7 ${Math.round((stats.hand_share ?? 1) * 100)}% hand`));
    card.addEventListener('click', () => {
      stopReplay();
      const picture = new Image();
      picture.onload = () => $('bd-canvas').getContext('2d').drawImage(picture, 0, 0, W, H);
      picture.src = version.image_url;
      $('bd-caption').textContent = `v${version.version}, saved ${ago(version.saved_at)}. \u270e Watch it being made shows the latest.`;
    });
    return card;
  }));
}

function openBreakdown(doc) {
  stopReplay();
  const stack = doc.stack;
  bd = { stack, replay: null, recorder: null };
  $('bd-title').textContent = doc.title;
  $('bd-sub').textContent = [doc.sub, plural(stack.length, 'layer')].filter(Boolean).join(' \u00b7 ');
  const counts = madeBy(stack);
  const total = counts.hand + counts.ai + counts.placed + counts.kit || 1;
  const parts = [['hand', 'Your hand', counts.hand], ['ai', 'AI, accepted by you', counts.ai],
    ['placed', 'Placed assets (reused)', counts.placed], ...(counts.kit ? [['kit', 'Starter kit', counts.kit]] : [])];
  $('bd-bar').replaceChildren(...parts.filter(([, , n]) => n).map(([key, , n]) => {
    const segment = el('span', `made-${key}`);
    segment.style.setProperty('--share', `${(n / total) * 100}%`);
    return segment;
  }));
  $('bd-bar').setAttribute('aria-label', parts.map(([, label, n]) => `${label}: ${Math.round((n / total) * 100)}%`).join(', '));
  $('bd-legend').replaceChildren(...parts.filter(([key, , n]) => n || key === 'hand').map(([key, label, n]) => {
    const item = el('li', `made-${key}`);
    const note = key === 'placed' && counts.placedAi ? `, ${counts.placedAi} of them AI-added in variations` : '';
    item.append(el('b', '', `${Math.round((n / total) * 100)}%`), el('span', '', `${label} \u00b7 ${n} stroke${n === 1 ? '' : 's'}${note}`));
    return item;
  }));
  renderArtMath(stack);
  renderEvolution(doc.versions);
  $('bd-caption').textContent = '';
  $('bd-replay').textContent = '\u270e Watch it being made';
  $('bd-origin').hidden = !doc.origin;
  if (doc.origin) {
    const o = doc.origin;
    $('bd-origin').replaceChildren(el('span', '', `\u2726 A variation of ${o.name || 'another asset'} v${o.version}: "${(o.brief || '').replace(/[.!\s]+$/, '')}." AI kept ${o.kept} of the artist's strokes and added ${o.added}.`));
    $('bd-origin').append(actionButton('See the original', '', null, () => { $('breakdown').close(); openAssetPage({ id: o.asset_id, name: o.name || 'Original' }); }));
  }
  $('bd-layers').replaceChildren(...[...stack].reverse().map(layer => {
    const row = el('div', 'bd-layer');
    const ink = layer.strokes.filter(stroke => !stroke.erase);
    const ai = ink.filter(stroke => stroke.ai).length;
    row.append(frameImage([{ ...layer, visible: true, opacity: layer.visible ? layer.opacity : 0.35 }], 96));
    const text = el('div', 'card-text');
    text.append(el('strong', '', `${layer.asset ? '\u25c6 ' : ''}${layer.name}`), el('small', '', [
      plural(ink.length, 'stroke'), ai ? `\u2726 ${ai} by AI` : '', layer.asset ? `placed v${layer.asset.version}` : '',
      layer.visible ? (layer.opacity < 1 ? `${Math.round(layer.opacity * 100)}% opacity` : '') : 'hidden'].filter(Boolean).join(' \u00b7 ')));
    row.append(text);
    if (layer.asset) row.append(actionButton('Open', 'where-mini', null, () => { $('breakdown').close(); openAssetPage({ id: layer.asset.asset_id, name: layer.name }); }));
    return row;
  }));
  const events = [...(doc.pending || []).map(e => ({ ...e, pending: true })).reverse(), ...[...(doc.history || [])].reverse()];
  $('bd-history').replaceChildren(...(events.length ? events.map((e, i) => {
    const item = el('li', `event by-${e.by}${e.pending ? ' pending' : ''}`);
    item.style.setProperty('--i', Math.min(i, 12));
    const [icon, who] = BY[e.by] || ['\u2022', e.by];
    item.append(el('span', 'event-icon', icon));
    const body = el('div', 'event-body');
    const line = el('p', '');
    line.append(el('b', '', `${who}: ${e.action}`), document.createTextNode(e.detail ? ` \u2014 ${e.detail}` : ''));
    body.append(line, el('small', '', e.pending ? 'not saved yet' : ago(e.at)));
    item.append(body);
    return item;
  }) : [el('li', 'wu-empty', 'No history yet. It starts with the next save.')]));
  if (!$('breakdown').open) $('breakdown').showModal();
  bdShow();
}

function breakdownOfCanvas() {
  openBreakdown({
    title: $('title').value.trim() || 'This canvas',
    sub: S.editing ? `${typeLabel($('asset-type').value)} v${S.editing.version}` : 'unsaved',
    stack: S.layers, history: S.savedHistory, pending: pendingEvents(),
    origin: S.pendingOrigin ? { ...S.pendingOrigin, name: varAsset?.name } : null,
  });
}

async function breakdownOfAsset(id) {
  try {
    const [record, versions] = await Promise.all([
      api(`/api/assets/${encodeURIComponent(id)}`),
      api(`/api/assets/${encodeURIComponent(id)}/versions`).catch(() => ({ items: [] })),
    ]);
    openBreakdown({
      title: record.name, sub: `${typeLabel(record.type)} v${record.version}`,
      stack: record.layers, history: record.history, origin: record.origin, versions: versions.items,
    });
  } catch (error) {
    message('drawing-status', error.message, true);
  }
}

// ---------------------------------------------------------------- bind Asset, Save, Export, Variations & Breakdown events
export function initAsset() {
  $('tag-input').addEventListener('keydown', event => {
    const input = event.target;
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      if (addTag(input.value)) input.value = '';
    } else if (event.key === 'Backspace' && !input.value && S.tags.length) {
      S.tags.pop();
      S.revision++;
      renderTagChips();
    }
  });
  $('tag-input').addEventListener('blur', event => { if (event.target.value.trim() && addTag(event.target.value)) event.target.value = ''; });
  $('suggest-tags').addEventListener('click', async () => {
    if (!hasInk()) { message('drawing-status', 'Draw something on a visible layer first, then AI can describe it.', true); return; }
    const button = $('suggest-tags');
    button.disabled = true;
    button.textContent = '\u2726 Writing\u2026';
    try {
      const body = JSON.stringify({ title: $('title').value.trim().slice(0, 120), description: $('description').value.trim(), layers: docLayers() });
      const data = await postJSON('/api/describe', body);
      if (!$('description').value.trim() && data.description) { $('description').value = data.description; S.revision++; }
      data.tags.forEach(addTag);
      message('drawing-status', 'AI wrote a description and tags from your drawing. Change anything; it\u2019s how you\u2019ll find it.');
    } catch (error) {
      message('drawing-status', error.message, true);
    } finally {
      button.disabled = false;
      button.textContent = '\u2726 Write them';
    }
  });

  $('asset-type').addEventListener('change', () => fn.renderCrumbs?.());
  $('save-form').addEventListener('invalid', () => { $('save-card').open = true; }, true);
  $('save-new').addEventListener('click', () => { S.editing = null; renderSaveKind(); $('save-form').requestSubmit(); });
  $('save-form').addEventListener('submit', saveCanvas);

  $('ap-organize').addEventListener('click', () => {
    if (!pageAsset) return;
    const form = $('ap-meta-form');
    form.hidden = !form.hidden;
    if (!form.hidden) {
      $('ap-meta-name').value = pageAsset.name || '';
      $('ap-meta-type').value = pageAsset.type || 'prop';
      $('ap-meta-desc').value = pageAsset.description || '';
      $('ap-meta-tags').value = (pageAsset.tags || []).join(', ');
      $('ap-meta-name').focus();
    }
  });
  $('ap-meta-cancel').addEventListener('click', () => { $('ap-meta-form').hidden = true; });
  $('ap-meta-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!pageAsset) return;
    const name = $('ap-meta-name').value.trim();
    if (!name) { $('ap-meta-name').focus(); return; }
    const parsedTags = $('ap-meta-tags').value.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
    for (const t of parsedTags) {
      if (!TAG_PATTERN.test(t)) { message('ap-status', `Invalid tag "${t}": use up to 30 letters, numbers, spaces, or hyphens.`, true); return; }
    }
    $('ap-meta-save').disabled = true;
    message('ap-status', 'Saving details & updating Voyage search vectors\u2026');
    try {
      const updated = await api(`/api/assets/${encodeURIComponent(pageAsset.id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, type: $('ap-meta-type').value, description: $('ap-meta-desc').value.trim(), tags: parsedTags }),
      });
      pageAsset = { ...pageAsset, ...updated };
      renderAssetHead(pageAsset);
      $('ap-meta-form').hidden = true;
      message('ap-status', 'Details saved.');
      loadGallery(S.currentQuery);
    } catch (error) {
      message('ap-status', error.message, true);
    } finally {
      $('ap-meta-save').disabled = false;
    }
  });
  $('ap-delete').addEventListener('click', async () => {
    if (!pageAsset) return;
    const target = pageAsset;
    $('asset-page').close();
    await deleteSingleAsset(target);
  });
  $('ap-export').addEventListener('click', closeAssetPage(item => openExport(item)));
  $('ap-edit').addEventListener('click', closeAssetPage(item => openAsset(item.id)));
  $('ap-refine').addEventListener('click', closeAssetPage(item => refineAsset(item)));
  $('ap-moment').addEventListener('click', closeAssetPage(async item => {
    await openAsset(item.id);
    if (S.editing?.id === item.id) openMoment();
  }));
  $('ap-place').addEventListener('click', closeAssetPage(item => { showTop(); startPlacing(item); }));
  $('ap-vary').addEventListener('click', closeAssetPage(item => openVariations(item)));
  $('ap-breakdown').addEventListener('click', closeAssetPage(item => breakdownOfAsset(item.id)));
  $('ap-close').addEventListener('click', () => $('asset-page').close());

  $('ex-go').addEventListener('click', async () => {
    const scale = $('ex-scale').value, trim = $('ex-trim').checked && ['svg', 'png'].includes(exportFormat);
    if (S.offline) {
      if (exportFormat === 'png' && !exportTarget) { canvasPng(); return; }
      message('ex-status', OFFLINE_NOTE, true);
      return;
    }
    const params = new URLSearchParams({ scale, ...(trim ? { trim: 'true' } : {}) });
    const item = exportTarget?.item;
    if (item && !$('ex-version-row').hidden) params.set('version', $('ex-version').value);
    else if (item && exportTarget.version) params.set('version', String(exportTarget.version));
    $('ex-go').disabled = true;
    message('ex-status', `Writing ${EXPORTS.find(format => format.id === exportFormat).ext}\u2026`);
    try {
      const response = item
        ? await reach(`/api/assets/${encodeURIComponent(item.id)}/export.${exportFormat}?${params}`)
        : await reach(`/api/export/${exportFormat}?${params}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: ($('title').value.trim() || 'Untitled').slice(0, 80), layers: docLayers() }),
        });
      if (!response.ok) throw await failed(response, '/api/export');
      const filename = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') || '')?.[1] || `underdraw.${exportFormat}`;
      const blob = await response.blob();
      saveBlob(blob, filename);
      message('ex-status', `\u2713 ${filename} (${Math.max(1, Math.round(blob.size / 1024)).toLocaleString()} KB). Layers keep their names, order, visibility, and opacity.`);
      logEvent('artist', 'Exported', `${filename}`);
    } catch (error) {
      message('ex-status', error.message, true);
    } finally {
      $('ex-go').disabled = false;
    }
  });
  $('ex-close').addEventListener('click', () => $('export').close());
  $('download').addEventListener('click', () => openExport());

  $('var-goal-form').addEventListener('submit', event => { event.preventDefault(); planVariations(); });
  document.querySelectorAll('#var-examples .example').forEach(button => button.addEventListener('click', () => {
    $('var-goal').value = button.textContent;
    planVariations();
  }));
  $('var-plan-add').addEventListener('click', () => {
    if (varPlan.length >= 9) return;
    varPlan.push({ name: `Variation ${varPlan.length + 1}`, brief: '' });
    renderPlan();
    $('var-plan-list').lastElementChild?.querySelector('.var-brief')?.focus();
  });
  $('var-draw').addEventListener('click', drawVariations);
  $('var-keep-all').addEventListener('click', keepAllVariations);
  $('var-lineup').addEventListener('click', lineUpVariations);
  $('var-close').addEventListener('click', () => $('variations').close());

  $('bd-replay').addEventListener('click', replayProcess);
  $('bd-export').hidden = !VIDEO_TYPE;
  $('bd-export').addEventListener('click', exportReplay);
  $('breakdown-open').addEventListener('click', breakdownOfCanvas);
  $('bd-close').addEventListener('click', () => $('breakdown').close());
  $('breakdown').addEventListener('close', stopReplay);
  for (const id of ['variations', 'breakdown']) {
    $(id).addEventListener('click', event => { if (event.target === $(id)) $(id).close(); });
  }
}
