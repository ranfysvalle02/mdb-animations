import {
  $, S, TAG_PATTERN, typeLabel, el, plural, message, isTyping, newLayer,
  api, postJSON, confirmAction, fn,
} from './core.js';
import { hasInk, docLayers, canvasIsBlank } from './render.js';
import {
  STARTERS, previewCache, starterPreview, useStarter, startPlacing, setFocus,
} from './canvas.js';

const OFFLINE_NOTE = 'You\u2019re offline. This needs a connection; your pencil doesn\u2019t.';

export const LENSES = [
  { id: 'blend', icon: '\u2726', short: 'Blend', name: 'Blended', tip: 'Blended|The four views fused by rank (reciprocal rank fusion): what several perspectives agree on rises to the top.' },
  { id: 'whole', icon: '\u25d0', short: 'Whole', name: 'Whole', tip: 'Whole|Picture and words embedded together by Voyage, as one interleaved input: the asset as a whole.' },
  { id: 'look', icon: '\u25cb', short: 'Look', name: 'Looks like', tip: 'Looks like|The picture alone: shape, line, color, composition. A sketch finds look-alikes here.' },
  { id: 'meaning', icon: '\u2261', short: 'Meaning', name: 'Means', tip: 'Means|The words alone: its name, type, and description. Find a fox by \u201ca sly woodland animal\u201d, or by a doodle of one.' },
  { id: 'tags', icon: '#', short: 'Tags', name: 'Tagged', tip: 'Tagged|Its tags alone: the shortest summary of what it is.' },
];
const lensOf = id => LENSES.find(lens => lens.id === id);

export function resetLibrarySearch(load = true) {
  $('query').value = '';
  S.currentQuery = '';
  S.found = null;
  renderLenses();
  if (load) loadGallery();
}

const SEARCH_HINTS = ['a spaceship', 'a cute animal', 'somewhere sunny', 'something that flies'];
export function renderSearchHints() {
  $('search-hints').replaceChildren(el('small', '', 'Try'), ...SEARCH_HINTS.map(hint => {
    const chip = el('button', 'example', hint);
    chip.type = 'button';
    chip.addEventListener('click', () => {
      $('query').value = hint;
      loadGallery(hint);
    });
    return chip;
  }));
}

export function thumbButton(item, label, onOpen) {
  const button = el('button', 'thumb-button');
  button.type = 'button';
  button.setAttribute('aria-label', label);
  const image = el('img');
  image.src = item.image_url;
  image.alt = '';
  image.loading = 'lazy';
  button.append(image);
  button.addEventListener('click', onOpen);
  return button;
}

export function actionButton(label, className, tip, run) {
  const button = el('button', `mini ${className}`, label);
  button.type = 'button';
  if (tip) button.dataset.tip = tip;
  button.addEventListener('click', run);
  return button;
}

export function scoreMeter(score, label = 'similarity', rrf = null) {
  const pct = Math.round(score * 100);
  const strong = score >= 0.8;
  const wrap = el('span', `score-meter ${strong ? 'strong' : ''}`);
  wrap.dataset.tip = rrf != null
    ? `Top similarity ${score.toFixed(3)} (${pct}%) \u00b7 RRF ${rrf.toFixed(4)}|Highest cosine similarity across the four Voyage views, fused by reciprocal rank.`
    : `Similarity ${score.toFixed(3)} (${pct}%)|Cosine similarity in this Voyage view (0 to 1).`;
  const track = el('span', 'score-meter-track');
  const fill = el('span', 'score-meter-fill');
  fill.style.width = `${Math.max(8, Math.min(100, (score - 0.35) / 0.65 * 100))}%`;
  track.append(fill);
  const val = el('span', 'score-meter-val', `${score.toFixed(2)} ${label}`);
  wrap.append(track, val);
  return wrap;
}

export function rankBadges(item) {
  if (!item.ranks) return null;
  const wrap = el('div', 'rank-summary');
  const scores = Object.values(item.scores || {});
  if (scores.length) wrap.append(scoreMeter(Math.max(...scores), 'top match', item.rrf ?? null));
  const row = el('span', 'rank-badges');
  for (const lens of LENSES.slice(1)) {
    const rank = item.ranks[lens.id];
    const sc = item.scores?.[lens.id];
    const text = rank ? `${lens.short} #${rank} \u00b7 ${sc != null ? sc.toFixed(2) : ''}`.replace(/ \u00b7 $/, '') : `${lens.short} \u2013`;
    const badge = el('span', `rank-badge${rank ? '' : ' miss'}`, text);
    badge.dataset.tip = rank ? `${lens.name}: #${rank} (score ${sc.toFixed(3)})|Cosine similarity in the ${lens.name.toLowerCase()} view.`
      : `${lens.name}|Not near the top in this view.`;
    row.append(badge);
  }
  wrap.append(row);
  return wrap;
}

export const wuEmpty = (text, hint) => {
  const box = el('div', 'wu-empty');
  box.append(el('b', '', text), el('span', '', hint));
  return box;
};

// ---------------------------------------------------------------- Multi-select & bulk organize
function syncBulkBar() {
  $('select-toggle').setAttribute('aria-pressed', String(S.selecting));
  $('select-toggle').innerHTML = S.selecting
    ? 'Done'
    : '<svg class="btn-svg" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="M8.5 12l2.5 2.5L16 9.5"/></svg> Select';
  $('bulk-bar').hidden = !S.selecting;
  $('results').classList.toggle('selecting', S.selecting);
  if (!S.selecting) return;
  const count = S.selectedIds.size;
  $('bulk-count').textContent = `${count} selected`;
  $('bulk-delete').disabled = count === 0;
  $('bulk-delete').textContent = count ? `Delete (${count})` : 'Delete selected';
  $('bulk-all').textContent = S.visibleItems.length && S.visibleItems.every(i => S.selectedIds.has(i.id)) ? 'Deselect all' : 'Select all';
}

function toggleSelectItem(id, shiftKey = false) {
  if (!S.selecting) S.selecting = true;
  const idx = S.visibleItems.findIndex(i => i.id === id);
  if (shiftKey && S.lastSelectedIndex >= 0 && idx >= 0) {
    const lo = Math.min(S.lastSelectedIndex, idx);
    const hi = Math.max(S.lastSelectedIndex, idx);
    for (let i = lo; i <= hi; i++) S.selectedIds.add(S.visibleItems[i].id);
  } else {
    if (S.selectedIds.has(id)) S.selectedIds.delete(id);
    else S.selectedIds.add(id);
  }
  if (idx >= 0) S.lastSelectedIndex = idx;
  document.querySelectorAll('.asset-card').forEach(card => {
    const on = S.selectedIds.has(card.dataset.id);
    card.classList.toggle('is-selected', on);
    const box = card.querySelector('.card-check');
    if (box) box.setAttribute('aria-checked', String(on));
  });
  syncBulkBar();
}

export async function deleteSingleAsset(item) {
  const ok = await confirmAction({
    title: `Delete "${item.name}"?`,
    body: `This permanently removes "${item.name}" and all ${plural(item.version || 1, 'saved version')} from your library.`,
    okLabel: 'Delete asset',
  });
  if (!ok) return false;
  try {
    await api(`/api/assets/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    S.selectedIds.delete(item.id);
    if (S.editing?.id === item.id) { S.editing = null; fn.renderSaveKind?.(); }
    if (S.account?.library) { S.account.library.assets = Math.max(0, (S.account.library.assets || 1) - 1); fn.renderAccount?.(); }
    await loadGallery(S.currentQuery);
    message('library-status', `Deleted "${item.name}".`);
    return true;
  } catch (error) {
    message('library-status', error.message, true);
    return false;
  }
}

function assetCard(item) {
  const card = el('div', `card asset-card${S.selectedIds.has(item.id) ? ' is-selected' : ''}`);
  card.dataset.id = item.id;
  const check = el('button', 'card-check');
  check.type = 'button';
  check.setAttribute('role', 'checkbox');
  check.setAttribute('aria-checked', String(S.selectedIds.has(item.id)));
  check.setAttribute('aria-label', `Select ${item.name}`);
  check.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>';
  check.addEventListener('click', event => { event.stopPropagation(); toggleSelectItem(item.id, event.shiftKey); });

  const text = el('span', 'card-text');
  const titleRow = el('strong', '');
  titleRow.append(el('span', 'card-title', item.name), el('span', 'card-meta-pill', `${typeLabel(item.type)} \u00b7 v${item.version}`));
  text.append(titleRow);
  if (item.description) text.append(el('small', 'asset-card-about', item.description));
  if (item.tags?.length) {
    const tagRow = el('span', 'asset-card-tags');
    item.tags.slice(0, 4).forEach(tag => tagRow.append(el('span', 'asset-card-tag', tag)));
    text.append(tagRow);
  }
  const badges = rankBadges(item);
  if (badges) text.append(badges);
  else if (item.score != null) text.append(scoreMeter(item.score));
  const actions = el('div', 'card-actions');
  const delBtn = actionButton('', 'icon-mini danger-mini', `Delete|Remove "${item.name}" from your library.`, () => deleteSingleAsset(item));
  delBtn.setAttribute('aria-label', `Delete ${item.name}`);
  delBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/></svg>';
  actions.append(
    actionButton('Export', 'primary-mini', 'Export|SVG, PSD, OpenRaster, PNG, or a ZIP of all of them.', () => fn.openExport?.(item)),
    actionButton('Similar', '', 'Similar|Its own four vectors are the query: no new embedding.', () => findSimilar(item)),
    actionButton('Open', '', 'Open|Its page: description, tags, organize, look-alikes, family, and versions.', () => fn.openAssetPage?.(item)),
    delBtn,
  );
  const thumb = thumbButton(item, `Open ${item.name}`, event => (S.selecting ? toggleSelectItem(item.id, event.shiftKey) : fn.openAssetPage?.(item)));
  thumb.append(check);
  thumb.draggable = true;
  thumb.addEventListener('dragstart', event => {
    event.dataTransfer.setData('application/x-underdraw-asset', JSON.stringify({ id: item.id, name: item.name }));
    event.dataTransfer.effectAllowed = 'copy';
  });
  card.append(thumb, text, actions);
  return card;
}

function sortItems(items) {
  if (S.found || S.librarySort === 'recent') return items;
  const copy = items.slice();
  if (S.librarySort === 'name') copy.sort((a, b) => a.name.localeCompare(b.name));
  else if (S.librarySort === 'hand') copy.sort((a, b) => (b.stats?.hand_share ?? 1) - (a.stats?.hand_share ?? 1));
  else if (S.librarySort === 'versions') copy.sort((a, b) => (b.version || 1) - (a.version || 1));
  return copy;
}

export function renderResults(items, { query = '', filterText = '', status = null } = {}) {
  const ordered = sortItems(items);
  S.visibleItems = ordered;
  const cards = ordered.map(assetCard);
  cards.forEach((card, i) => card.style.setProperty('--i', Math.min(i, 12)));
  if (!cards.length) {
    const box = el('div', 'empty');
    box.append(el('p', '', query || filterText
      ? 'No matches. Try other words, another filter, another sketch, or another view.'
      : 'Your library is empty. Import pre-baked starter assets to hit the ground running, or draw something new.'));
    if (!query && !filterText) {
      const row = el('div', 'empty-actions');
      const browseCat = el('button', 'pill primary', 'Browse pre-baked assets');
      browseCat.type = 'button';
      browseCat.id = 'empty-catalog-btn';
      browseCat.addEventListener('click', openCatalog);
      const startNew = el('button', 'pill', '+ Draw new asset');
      startNew.type = 'button';
      startNew.addEventListener('click', () => fn.newCanvas?.('asset'));
      row.append(browseCat, startNew);
      box.append(row);
    }
    cards.push(box);
  }
  $('results').replaceChildren(...cards);
  syncBulkBar();
  message('library-status', status ?? `${ordered.length} asset${ordered.length === 1 ? '' : 's'}${filterText}. Search by words, a sketch, or a picture.`);
}
fn.renderResults = renderResults;

export function timingNote(timing) {
  if (!timing) return '';
  if ('searches' in timing) {
    return timing.embeddings ? ` 1 Voyage embedding (${timing.embed_ms} ms) \u00b7 ${timing.searches} Atlas vector searches (${timing.search_ms} ms).`
      : ` No new embedding: its own vectors \u00b7 ${timing.searches} Atlas vector searches (${timing.search_ms} ms).`;
  }
  return ` ${timing.embeddings} Voyage embedding${timing.embeddings === 1 ? '' : 's'} + Atlas, ${timing.ms} ms.`;
}

export const lensItems = (data, lens) => (lens === 'blend' ? data.blend : data.views[lens] || []);

export function lensBar(data, current, pick) {
  return LENSES.map(lens => {
    const count = lensItems(data, lens.id).length;
    const button = el('button', 'lens', `${lens.icon} ${lens.name}`);
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(lens.id === current));
    button.disabled = lens.id !== 'blend' && !data.views[lens.id];
    button.append(el('span', 'lens-count', String(count)));
    button.dataset.tip = lens.tip;
    button.addEventListener('click', () => pick(lens.id));
    return button;
  });
}

const COLOR_CHIPS = { red: '#dc2626', orange: '#f97316', yellow: '#eab308', green: '#16a34a', blue: '#2563eb', purple: '#7c3aed', pink: '#ec4899', brown: '#92400e' };

export function renderAssetFilters() {
  const hand = el('button', 'filter-chip', 'Mostly by hand');
  hand.type = 'button';
  hand.setAttribute('aria-pressed', String(S.handOnly));
  hand.dataset.tip = 'Mostly by hand|At least 80% of the visible strokes were drawn by a person (not AI, not a starter kit).';
  hand.addEventListener('click', () => { S.handOnly = !S.handOnly; renderAssetFilters(); rerunSearch(); });
  const dots = Object.entries(COLOR_CHIPS).map(([name, color]) => {
    const dot = el('button', 'color-chip');
    dot.type = 'button';
    dot.style.setProperty('--c', color);
    dot.setAttribute('aria-label', `Has ${name}`);
    dot.setAttribute('aria-pressed', String(S.assetColor === name));
    dot.dataset.tip = `Has ${name}|Assets whose palette includes ${name}.`;
    dot.addEventListener('click', () => { S.assetColor = S.assetColor === name ? '' : name; renderAssetFilters(); rerunSearch(); });
    return dot;
  });
  $('asset-filters').replaceChildren(hand, ...dots);
}

const filterText = () => (S.assetTypeFilter ? `, ${typeLabel(S.assetTypeFilter).toLowerCase()}s` : '') + (S.handOnly ? ', mostly by hand' : '') + (S.assetColor ? `, with ${S.assetColor}` : '');
const searchFilters = () => ({ ...(S.assetTypeFilter ? { type: S.assetTypeFilter } : {}), ...(S.handOnly ? { hand_min: 0.8 } : {}), ...(S.assetColor ? { color: S.assetColor } : {}) });
const TYPE_FILTERS = [['', 'All'], ['character', 'Characters'], ['prop', 'Props'], ['environment', 'Backdrops'], ['fx', 'Effects'], ['other', 'Other']];

export function renderTypeFilters() {
  $('type-filters').replaceChildren(...TYPE_FILTERS.map(([val, label]) => {
    const btn = el('button', 'filter-chip', label);
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(S.assetTypeFilter === val));
    btn.addEventListener('click', () => { S.assetTypeFilter = val; renderTypeFilters(); rerunSearch(); });
    return btn;
  }));
}

export function renderLenses() {
  $('lenses').hidden = !S.found;
  if (!S.found) { $('lenses').replaceChildren(); return; }
  $('lenses').replaceChildren(...lensBar(S.found.data, S.found.lens, lens => { S.found.lens = lens; showFound(); }));
}

function showFound() {
  const { data, label, lens } = S.found;
  renderLenses();
  const items = lensItems(data, lens);
  const view = lensOf(lens);
  renderResults(items, { query: label, filterText: filterText(), status: `${items.length} for ${label}${filterText()} \u00b7 ${view.icon} ${view.name}.${timingNote(data.timing)}` });
}

export async function loadGallery(query = '') {
  S.currentQuery = query;
  if (query) { await searchPerspectives({ text: query.slice(0, 500) }, `\u201c${query}\u201d`); return; }
  S.found = null;
  renderLenses();
  S.galleryRequest?.abort();
  const controller = new AbortController();
  S.galleryRequest = controller;
  const params = new URLSearchParams();
  if (S.assetTypeFilter) params.set('type', S.assetTypeFilter);
  if (S.handOnly) params.set('hand_min', '0.8');
  if (S.assetColor) params.set('color', S.assetColor);
  message('library-status', 'Opening your assets...');
  try {
    const data = await api(`/api/assets?${params}`, { signal: controller.signal });
    if (controller.signal.aborted) return;
    renderResults(data.items, { filterText: filterText() });
  } catch (error) {
    if (error.name !== 'AbortError') {
      $('results').replaceChildren();
      message('library-status', error.message, true);
    }
  }
}
fn.loadGallery = loadGallery;

function rerunSearch() {
  if (!S.lastSearch || !S.found) { loadGallery(S.currentQuery); return; }
  searchPerspectives(S.lastSearch.body, S.lastSearch.label, S.lastSearch.path, { keepLens: true });
}

export async function searchPerspectives(body, label, path = null, { keepLens = false } = {}) {
  S.lastSearch = { body, label, path };
  S.galleryRequest?.abort();
  const controller = new AbortController();
  S.galleryRequest = controller;
  message('library-status', path ? `Ranking your assets against ${label}\u2019s four stored vectors\u2026` : `Voyage AI is embedding ${label}\u2026`);
  try {
    const data = path ? await api(path, { signal: controller.signal })
      : await api('/api/assets/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, ...searchFilters() }), signal: controller.signal,
      });
    if (controller.signal.aborted) return;
    S.found = { data, label, lens: keepLens && S.found ? S.found.lens : 'blend' };
    showFound();
  } catch (error) {
    if (error.name !== 'AbortError') message('library-status', error.message, true);
  }
}

const words = () => $('query').value.trim().slice(0, 500);
async function searchBySketch() {
  if (!hasInk()) { message('library-status', 'Draw something first (a quick doodle is enough): it becomes the search.', true); return; }
  const text = words();
  S.currentQuery = '';
  await searchPerspectives({ layers: docLayers(), ...(text ? { text } : {}) }, text ? `your drawing + \u201c${text}\u201d` : 'your drawing');
}

function pictureQuery(file) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const k = Math.min(1, 768 / Math.max(image.width, image.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(image.width * k));
      c.height = Math.max(1, Math.round(image.height * k));
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(image, 0, 0, c.width, c.height);
      URL.revokeObjectURL(image.src);
      resolve(c.toDataURL('image/jpeg', 0.85));
    };
    image.onerror = () => reject(new Error('That file couldn\u2019t be read as a picture.'));
    image.src = URL.createObjectURL(file);
  });
}

// ---------------------------------------------------------------- Bring in & Find similar
export async function bringIn(fileList) {
  const files = [...fileList].filter(file => file.size);
  if (!files.length) return;
  if (S.offline) { fn.flashTray?.(OFFLINE_NOTE, true); return; }
  const where = document.body.classList.contains('view-studio') ? 'drawing-status' : 'library-status';
  const blankStudio = where === 'drawing-status' && canvasIsBlank();
  const done = [];
  for (const [i, file] of files.entries()) {
    message(where, `\u2912 Bringing in ${file.name}${files.length > 1 ? ` (${i + 1} of ${files.length})` : ''}: every layer, exactly as painted. AI names and tags it; Voyage embeds it four ways\u2026`);
    try {
      const result = await api('/api/import', {
        method: 'POST', body: file,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
      });
      done.push({ file, ...result });
    } catch (error) {
      message(where, `${file.name}: ${error.message}`, true);
      if (files.length === 1) return;
    }
  }
  if (!done.length) return;
  await loadGallery(S.currentQuery).catch(() => {});
  const { file, status, asset, imported } = done[done.length - 1];
  const what = status === 'unchanged' ? `\u2713 ${asset.name} already matches ${file.name}: nothing changed, so no new version.`
    : status === 'version' ? `\u2713 ${file.name} \u2192 ${asset.name} v${asset.version}: ${plural(imported.layers, 'layer')} updated${imported.kept ? `, your ${plural(imported.kept, 'layer')} drawn here kept on top` : ''}. Every version is kept.`
      : `\u2713 ${file.name} \u2192 \u25c6 ${asset.name}: ${plural(imported.layers, 'layer')} exactly as painted${imported.file_layers > imported.layers ? ` (from ${imported.file_layers})` : ''}, named, tagged, and searchable four ways.`;
  const more = done.length > 1 ? ` Brought in ${plural(done.length, 'file')}.` : '';
  message(where, what + more, false, [
    { label: '\u270f\ufe0f Draw over it', tip: 'Open it on the canvas|Draw over it, ask for a spark, a reference, or a moment. Saving makes a new version.', run: () => fn.openAsset?.(asset.id) },
    { label: '\u25c6 Its page', run: () => fn.openAssetPage?.(asset) },
    { label: '\u2913 Export', run: () => fn.openExport?.(asset) },
  ]);
  if (blankStudio && done.length === 1 && status !== 'unchanged') await fn.openAsset?.(asset.id);
}

export function showLibrary() {
  fn.setView?.('home');
  document.querySelector('.library').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
fn.showLibrary = showLibrary;
fn.searchPerspectives = searchPerspectives;

export async function findSimilar(item = null) {
  const asset = item || (S.editing?.kind === 'asset' && S.revision === S.savedRevision ? { id: S.editing.id, name: $('title').value.trim() } : null);
  if (!asset && !hasInk()) {
    fn.flashTray?.('Draw something first: your drawing becomes the search.', true);
    return;
  }
  showLibrary();
  $('query').value = '';
  S.currentQuery = '';
  if (asset) await searchPerspectives(null, asset.name, `/api/assets/${encodeURIComponent(asset.id)}/similar`);
  else await searchPerspectives({ layers: docLayers() }, 'your drawing');
}
fn.findSimilar = findSimilar;

// ---------------------------------------------------------------- Patterns
function patternFace(item) {
  const face = el('button', 'pt-face');
  face.type = 'button';
  face.setAttribute('aria-label', `Open ${item.name}`);
  const image = el('img');
  image.src = item.image_url;
  image.alt = '';
  image.loading = 'lazy';
  face.append(image, el('span', '', item.name));
  face.addEventListener('click', () => { $('patterns').close(); fn.openAssetPage?.(item); });
  return face;
}

function lonerCard({ asset, nearest }) {
  const card = el('article', 'pt-pair');
  const faces = el('div', 'pt-faces');
  faces.append(patternFace(asset));
  const vary = actionButton('Variations', 'ai-mini', 'Variations|Plan lookalikes from it: AI edits its strokes, you keep and finish them.', () => { $('patterns').close(); fn.openVariations?.(asset); });
  card.append(faces, el('p', 'why', `Its nearest neighbor scores only ${nearest.toFixed(2)} as a whole.`), vary);
  return card;
}

function patternPair(pair, why) {
  const card = el('article', 'pt-pair');
  const faces = el('div', 'pt-faces');
  faces.append(patternFace(pair.a), patternFace(pair.b));
  const scores = el('p', 'pt-scores');
  scores.dataset.tip = 'Similarity per view|Cosine similarity of the two assets\u2019 stored Voyage vectors, view by view (0 to 1).';
  scores.textContent = `Looks ${pair.scores.look.toFixed(2)} \u00b7 Means ${pair.scores.meaning.toFixed(2)} \u00b7 Whole ${pair.scores.whole.toFixed(2)}`;
  card.append(faces, el('p', 'why', why), scores);
  return card;
}

function patternSection(title, explain, nodes) {
  const section = el('section', 'wu-group pt-group');
  const head = el('div', 'wu-group-head');
  head.append(el('h3', '', `${title} (${nodes.length})`));
  section.append(
    head,
    el('p', 'wu-explain', explain),
    ...(nodes.length ? [(() => { const grid = el('div', 'pt-grid'); grid.append(...nodes); return grid; })()]
      : [wuEmpty('Nothing stands out here yet.', 'Patterns sharpen as your library grows.')]),
  );
  return section;
}

function themeCard(theme) {
  const card = el('article', 'pt-theme');
  const strip = el('div', 'pt-strip');
  for (const item of theme.members) {
    const face = el('button', 'pt-mini');
    face.type = 'button';
    face.dataset.tip = item.name;
    const image = el('img');
    image.src = item.image_url;
    image.alt = item.name;
    image.loading = 'lazy';
    face.append(image);
    face.addEventListener('click', () => { $('patterns').close(); fn.openAssetPage?.(item); });
    strip.append(face);
  }
  const counts = Object.entries(theme.types).map(([type, n]) => `${n} ${typeLabel(type).toLowerCase()}${n === 1 ? '' : 's'}`).join(' \u00b7 ');
  const gap = theme.missing.length ? `No ${theme.missing.map(type => typeLabel(type).toLowerCase()).join(' or ')} yet.` : 'Every kind is here.';
  const spark = actionButton(`Spark ${theme.missing.length ? `a ${typeLabel(theme.missing[0]).toLowerCase()}` : 'something new'}`, 'primary-mini',
    'Spark from this pattern|AI suggests one thing to draw that fills the gap. You draw it.', () => { $('patterns').close(); fn.openSpark?.(theme.seed); });
  card.append(el('strong', '', theme.label), el('small', '', `${plural(theme.size, 'asset')} \u00b7 ${counts}`), strip, el('p', 'why', gap), spark);
  return card;
}

export async function openPatterns() {
  if (S.offline) { fn.flashTray?.(OFFLINE_NOTE, true); return; }
  if (!$('patterns').open) $('patterns').showModal();
  $('pt-body').replaceChildren();
  message('pt-status', 'Comparing every asset\u2019s vectors, view against view\u2026');
  try {
    const found = await api('/api/patterns');
    if (!found.enough) {
      message('pt-status', `Patterns need at least ${found.need} assets; you have ${found.count}. Save a few more (or tap Starter pack on the home page).`);
      return;
    }
    $('pt-body').replaceChildren(
      patternSection('Sets and their gaps', 'Grouped by what they mean. A set missing a character, a prop, or a backdrop is an opportunity: Spark one.',
        found.themes.map(themeCard)),
      patternSection('Look alike, mean different things', 'Shaped alike but about different things: a silhouette worth reusing, or two designs too easy to confuse.',
        found.rhymes.map(pair => patternPair(pair, 'Same shape language, different meaning.'))),
      patternSection('One idea, drawn two ways', 'They mean the same but look different: pick a model sheet, or keep both as styles on purpose.',
        found.drift.map(pair => patternPair(pair, 'Same meaning, different look.'))),
      patternSection('Near-twins', 'Almost the same asset twice: merge them, or keep one as a version of the other.',
        found.twins.map(pair => patternPair(pair, 'As good as the same drawing.'))),
      patternSection('One of a kind', 'Nothing in your library is close to these: grow variations, or give them company.',
        found.loners.map(lonerCard)),
    );
    message('pt-status', `${plural(found.count, 'asset')} compared four ways: ${found.timing.comparisons.toLocaleString()} similarities in ${found.timing.ms} ms, 0 new embeddings.`);
  } catch (error) {
    message('pt-status', error.message, true);
  }
}

// ---------------------------------------------------------------- Finder (Cmd/Ctrl+K)
const SEARCH_IDEAS = ['a cute animal', 'something that flies', 'a rocket', 'a sunny day', 'something cozy'];
let finderRequest = null;
let finderTimer = null;
let finderAt = -1;
const finderCache = new Map();

const showTop = () => { setFocus(false); fn.setView?.('studio'); };
function finderItems() { return [...$('finder-body').querySelectorAll('.finder-item')]; }
function finderFocus(index) {
  const items = finderItems();
  if (!items.length) { finderAt = -1; return; }
  finderAt = (index + items.length) % items.length;
  items.forEach((item, i) => item.classList.toggle('active', i === finderAt));
  items[finderAt].scrollIntoView({ block: 'nearest' });
}
const finderAct = run => () => { $('finder').close(); run(); };

function finderCard({ image, title, meta, badge = '', actions, extra = null }) {
  const card = el('div', 'finder-item');
  const thumb = el('span', 'finder-thumb');
  if (image instanceof HTMLElement) thumb.append(image);
  else if (image) { const img = el('img'); img.src = image; img.alt = ''; img.loading = 'lazy'; img.onerror = () => img.remove(); thumb.append(img); }
  if (badge) thumb.append(el('span', 'finder-badge', badge));
  const text = el('span', 'finder-text');
  text.append(el('strong', '', title), el('small', '', meta));
  if (extra) text.append(extra);
  const row = el('span', 'finder-actions');
  actions.forEach(([label, run, primary], i) => {
    const button = el('button', primary || i === 0 ? 'finder-go primary' : 'finder-go', label);
    button.type = 'button';
    button.addEventListener('click', event => { event.stopPropagation(); run(); });
    row.append(button);
  });
  card.append(thumb, text, row);
  card.addEventListener('click', () => actions[0][1]());
  return card;
}

function assetResult(item) {
  const scores = item.scores ? Object.values(item.scores) : [];
  const top = scores.length ? Math.max(...scores) : item.score;
  const badge = top != null ? `${Math.round(top * 100)}%` : '';
  return finderCard({
    image: item.image_url, title: item.name, meta: item.description || typeLabel(item.type), badge, extra: rankBadges(item),
    actions: [
      ['Open', finderAct(() => fn.openAssetPage?.(item))],
      ['Place', finderAct(() => { showTop(); startPlacing(item); })],
      ['Similar', () => finderSimilar(item)],
      ['Export', finderAct(() => fn.openExport?.(item))],
    ],
  });
}

function finderSection(title, cards) {
  if (!cards.length) return [];
  const head = el('h3', 'finder-head', title);
  head.append(el('span', 'results-count', String(cards.length)));
  const grid = el('div', 'finder-grid');
  grid.append(...cards);
  return [head, grid];
}

function renderFinderResults(items, note) {
  const parts = finderSection('Assets', items.map(assetResult));
  $('finder-body').replaceChildren(...(parts.length ? parts : [el('p', 'finder-empty', 'No assets match yet. Try other words, or search with your drawing.')]));
  $('finder-status').textContent = note;
  finderAt = -1;
}

function renderFinderHome() {
  const ideas = el('div', 'finder-ideas');
  ideas.append(el('small', '', 'Try'), ...SEARCH_IDEAS.map(idea => {
    const chip = el('button', 'example', idea);
    chip.type = 'button';
    chip.addEventListener('click', () => { $('finder-q').value = idea; runFinder(idea); });
    return chip;
  }));
  const scenes = STARTERS.filter(item => item.kind === 'scene').map(item => {
    if (!previewCache.has(item.id)) previewCache.set(item.id, starterPreview(item).toDataURL());
    return finderCard({
      image: previewCache.get(item.id), title: `${item.icon} ${item.name}`, meta: 'Draw on it',
      actions: [['Draw on it', finderAct(() => { showTop(); useStarter(item); })]],
    });
  });
  const parts = [ideas, ...finderSection('Starter scenes', scenes)];
  if (!S.account?.library?.assets) {
    const pack = el('button', 'finder-pack', 'Add the starter pack: Little Fox, Red Rocket & friends');
    pack.type = 'button';
    pack.addEventListener('click', () => addStarterPack(pack));
    parts.push(pack);
  }
  $('finder-body').replaceChildren(...parts);
  $('finder-status').textContent = '';
  finderAt = -1;
  api('/api/assets').then(data => {
    if ($('finder-q').value.trim() || !$('finder').open) return;
    $('finder-body').append(...finderSection('Your latest', data.items.slice(0, 8).map(assetResult)));
  }).catch(() => {});
}

async function runFinder(query) {
  clearTimeout(finderTimer);
  finderRequest?.abort();
  if (!query) { renderFinderHome(); return; }
  if (finderCache.has(query)) { const [items, note] = finderCache.get(query); renderFinderResults(items, note); return; }
  const controller = new AbortController();
  finderRequest = controller;
  $('finder-status').textContent = 'Searching four ways\u2026';
  $('finder').classList.add('searching');
  try {
    const data = await api('/api/assets/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: query.slice(0, 500) }), signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    const note = `\u201c${query}\u201d, blended across how they look, what they mean, and how they\u2019re tagged.${timingNote(data.timing)}`;
    finderCache.set(query, [data.blend, note]);
    renderFinderResults(data.blend, note);
  } catch (error) {
    if (error.name !== 'AbortError') $('finder-status').textContent = error.message;
  } finally {
    if (finderRequest === controller) $('finder').classList.remove('searching');
  }
}

async function finderSimilar(item) {
  finderRequest?.abort();
  const controller = new AbortController();
  finderRequest = controller;
  $('finder-q').value = '';
  $('finder-status').textContent = `Finding things like ${item.name}\u2026`;
  try {
    const data = await api(`/api/assets/${encodeURIComponent(item.id)}/similar`, { signal: controller.signal });
    if (!controller.signal.aborted) renderFinderResults(data.blend, `Like ${item.name}, from four perspectives.${timingNote(data.timing)}`);
  } catch (error) {
    if (error.name !== 'AbortError') $('finder-status').textContent = error.message;
  }
}

async function finderSketch() {
  if (!hasInk()) { $('finder-status').textContent = 'Draw something first: a quick doodle is enough. It becomes the search.'; return; }
  finderRequest?.abort();
  const controller = new AbortController();
  finderRequest = controller;
  const text = $('finder-q').value.trim().slice(0, 500);
  $('finder-status').textContent = 'Voyage AI is embedding your drawing\u2026';
  try {
    const data = await api('/api/assets/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ layers: docLayers(), ...(text ? { text } : {}) }), signal: controller.signal,
    });
    if (!controller.signal.aborted) renderFinderResults(data.blend, `Your drawing${text ? ` + \u201c${text}\u201d` : ''}, from four perspectives.${timingNote(data.timing)}`);
  } catch (error) {
    if (error.name !== 'AbortError') $('finder-status').textContent = error.message;
  }
}

export async function addStarterPack(button = null) {
  if (button) { button.disabled = true; button.textContent = 'Adding\u2026'; }
  try {
    const result = await api('/api/library/starter', { method: 'POST' });
    let addedCount = result.added?.assets || 0;
    let lib = result.library;
    if (!addedCount) {
      const cat = await postJSON('/api/catalog/import', JSON.stringify({ all: true }));
      addedCount = cat.imported?.length || 0;
      lib = cat.library || lib;
    }
    if (S.account && lib) { S.account.library = lib; fn.renderAccount?.(); }
    loadGallery(S.currentQuery);
    if ($('finder').open && !$('finder-q').value.trim()) renderFinderHome();
    return addedCount;
  } catch (error) {
    if (button) { button.disabled = false; button.textContent = error.message; }
    return 0;
  }
}
fn.addStarterPack = addStarterPack;

export function openFinder(query = '') {
  if (S.offline) { fn.flashTray?.('Search comes back with the connection. Your canvas works offline.', true); return; }
  if ($('finder').open) { $('finder-q').focus(); return; }
  fn.closeSpark?.();
  fn.closeKit?.();
  $('finder-q').value = query;
  $('finder').showModal();
  $('finder-q').focus();
  runFinder(query);
}
fn.openFinder = openFinder;

// ---------------------------------------------------------------- Pre-baked Starter Assets Catalog
let catalogItems = [];
let catalogType = '';
let catalogQuery = '';
const catSelected = new Set();

function syncCatalogControls() {
  const pickable = catalogItems.filter(i => !i.imported_id && catSelected.has(i.slug)).length;
  $('cat-import-selected').hidden = pickable === 0;
  $('cat-import-selected').textContent = `Import selected (${pickable})`;
  $('cat-import-all').disabled = !catalogItems.some(i => !i.imported_id);
}

function renderCatalog() {
  $('cat-filters').replaceChildren(...TYPE_FILTERS.map(([val, label]) => {
    const btn = el('button', 'filter-chip', label);
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(catalogType === val));
    btn.addEventListener('click', () => { catalogType = val; renderCatalog(); });
    return btn;
  }));
  const q = catalogQuery.trim().toLowerCase();
  const shown = catalogItems.filter(i => (!catalogType || i.type === catalogType)
    && (!q || i.name.toLowerCase().includes(q) || i.description.toLowerCase().includes(q) || i.tags.some(t => t.includes(q))));
  syncCatalogControls();
  $('cat-grid').replaceChildren(...shown.map((item, idx) => {
    const selected = !item.imported_id && catSelected.has(item.slug);
    const card = el('article', `card cat-card${selected ? ' is-selected' : ''}`);
    card.style.setProperty('--i', Math.min(idx, 12));
    const thumb = el('div', 'thumb-button');
    const img = el('img');
    img.src = item.image_url;
    img.alt = '';
    img.loading = 'lazy';
    thumb.append(img);
    if (!item.imported_id) {
      const check = el('button', 'card-check');
      check.type = 'button';
      check.setAttribute('role', 'checkbox');
      check.setAttribute('aria-checked', String(selected));
      check.setAttribute('aria-label', `Select ${item.name}`);
      check.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>';
      check.addEventListener('click', e => {
        e.stopPropagation();
        if (catSelected.has(item.slug)) catSelected.delete(item.slug);
        else catSelected.add(item.slug);
        renderCatalog();
      });
      thumb.append(check);
      thumb.addEventListener('click', () => {
        if (catSelected.has(item.slug)) catSelected.delete(item.slug);
        else catSelected.add(item.slug);
        renderCatalog();
      });
    }
    const text = el('div', 'card-text');
    const titleRow = el('strong', '');
    titleRow.append(el('span', 'card-title', item.name), el('span', 'card-meta-pill', `${typeLabel(item.type)} \u00b7 ${plural(item.layer_count, 'layer')}`));
    text.append(titleRow, el('small', 'asset-card-about', item.description));
    if (item.tags?.length) {
      const tagRow = el('span', 'asset-card-tags');
      item.tags.slice(0, 4).forEach(tag => tagRow.append(el('span', 'asset-card-tag', tag)));
      text.append(tagRow);
    }
    const actions = el('div', 'card-actions');
    const tryBtn = actionButton('Try on canvas', '', 'Open on canvas|Load its editable layers onto the drawing canvas right now.', () => tryCatalogAsset(item));
    if (item.imported_id) {
      const openBtn = actionButton('In library \u00b7 Open', 'primary-mini', null, () => {
        $('catalog').close();
        fn.openAssetPage?.({ id: item.imported_id, name: item.name, type: item.type, description: item.description, tags: item.tags, version: 1 });
      });
      actions.append(openBtn, tryBtn);
    } else {
      const impBtn = actionButton('Import to library', 'primary-mini', 'Import|Add to your personal library and embed four ways with Voyage.', async () => {
        impBtn.disabled = true;
        impBtn.textContent = 'Importing\u2026';
        await importCatalogSlugs([item.slug], item.name);
      });
      actions.append(impBtn, tryBtn);
    }
    card.append(thumb, text, actions);
    return card;
  }));
}

export async function openCatalog() {
  if (S.offline) { fn.flashTray?.(OFFLINE_NOTE, true); return; }
  if (!$('catalog').open) $('catalog').showModal();
  $('cat-grid').replaceChildren();
  $('cat-search').value = '';
  catalogQuery = '';
  catSelected.clear();
  message('cat-status', 'Loading pre-baked starter assets\u2026');
  try {
    const data = await api('/api/catalog');
    catalogItems = data.items || [];
    renderCatalog();
    const remaining = catalogItems.filter(i => !i.imported_id).length;
    message('cat-status', remaining
      ? `${catalogItems.length} pre-baked assets ready. Check multiple to import together, or remix any on the canvas.`
      : 'All pre-baked starter assets are in your library.');
  } catch (error) {
    message('cat-status', error.message, true);
  }
}
fn.openCatalog = openCatalog;

async function importCatalogSlugs(slugs, label = null) {
  message('cat-status', label ? `Importing "${label}" and embedding four ways\u2026` : 'Importing selected assets into your library\u2026');
  try {
    const res = await postJSON('/api/catalog/import', JSON.stringify(slugs ? { slugs } : { all: true }));
    const byName = new Map((res.imported || []).map(a => [a.name, a.id]));
    catalogItems = catalogItems.map(item => {
      if (byName.has(item.name)) {
        catSelected.delete(item.slug);
        return { ...item, imported_id: byName.get(item.name) };
      }
      return item;
    });
    if (S.account && res.library) { S.account.library = res.library; fn.renderAccount?.(); }
    renderCatalog();
    await loadGallery(S.currentQuery);
    message('cat-status', `Imported ${plural(res.imported?.length || 0, 'asset')} into your library, ready for 4-way search & export.`);
  } catch (error) {
    renderCatalog();
    message('cat-status', error.message, true);
  }
}

async function tryCatalogAsset(item) {
  try {
    const full = await api(`/api/catalog/${encodeURIComponent(item.slug)}`);
    $('catalog').close();
    const stack = full.layers.map(layer => newLayer(layer.name, {
      visible: layer.visible ?? true,
      opacity: layer.opacity ?? 1,
      strokes: (layer.strokes || []).map(s => ({ ...s, points: s.points.map(p => ({ ...p })) })),
    }));
    fn.loadCanvas?.(stack, {
      title: full.name,
      note: `Loaded "${full.name}" (${plural(stack.length, 'layer')}) onto the canvas. Remix it, or Save to add it to your library.`,
    });
    $('asset-type').value = full.type || 'prop';
    $('description').value = full.description || '';
    S.tags = [...(full.tags || [])];
    fn.renderTagChips?.();
  } catch (error) {
    message('cat-status', error.message, true);
  }
}

// ---------------------------------------------------------------- bind Library, Finder, Catalog, Patterns & Bring-in events
export function initLibrary() {
  $('select-toggle').addEventListener('click', () => {
    S.selecting = !S.selecting;
    if (!S.selecting) S.selectedIds.clear();
    syncBulkBar();
  });
  $('bulk-done').addEventListener('click', () => { S.selecting = false; S.selectedIds.clear(); syncBulkBar(); });
  $('bulk-all').addEventListener('click', () => {
    const allOn = S.visibleItems.length && S.visibleItems.every(i => S.selectedIds.has(i.id));
    if (allOn) S.selectedIds.clear();
    else S.visibleItems.forEach(i => S.selectedIds.add(i.id));
    document.querySelectorAll('.asset-card').forEach(card => {
      const on = S.selectedIds.has(card.dataset.id);
      card.classList.toggle('is-selected', on);
      const box = card.querySelector('.card-check');
      if (box) box.setAttribute('aria-checked', String(on));
    });
    syncBulkBar();
  });
  $('bulk-apply').addEventListener('click', async () => {
    const ids = [...S.selectedIds];
    const type = $('bulk-type').value || null;
    const rawTag = $('bulk-tag').value.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!ids.length) { message('library-status', 'Select at least one asset first.', true); return; }
    if (!type && !rawTag) { message('library-status', 'Choose a type or enter a tag to apply.', true); return; }
    if (rawTag && !TAG_PATTERN.test(rawTag)) { message('library-status', 'Tags are up to 30 letters, numbers, spaces, or hyphens.', true); return; }
    $('bulk-apply').disabled = true;
    try {
      const res = await postJSON('/api/assets/bulk-organize', JSON.stringify({ ids, ...(type ? { type } : {}), ...(rawTag ? { add_tags: [rawTag] } : {}) }));
      $('bulk-type').value = '';
      $('bulk-tag').value = '';
      await loadGallery(S.currentQuery);
      message('library-status', `Updated ${plural(res.updated, 'asset')}.`);
    } catch (error) {
      message('library-status', error.message, true);
    } finally {
      $('bulk-apply').disabled = false;
    }
  });
  $('bulk-delete').addEventListener('click', async () => {
    const ids = [...S.selectedIds];
    if (!ids.length) return;
    const ok = await confirmAction({
      title: `Delete ${plural(ids.length, 'selected asset')}?`,
      body: 'Their saved versions and sparks will be permanently removed from your library.',
      okLabel: `Delete ${ids.length}`,
    });
    if (!ok) return;
    try {
      const res = await postJSON('/api/assets/bulk-delete', JSON.stringify({ ids }));
      S.selectedIds.clear();
      if (S.account && res.library) { S.account.library = res.library; fn.renderAccount?.(); }
      await loadGallery(S.currentQuery);
      syncBulkBar();
      message('library-status', `Deleted ${plural(res.deleted, 'asset')}.`);
    } catch (error) {
      message('library-status', error.message, true);
    }
  });
  $('clear-library').addEventListener('click', async () => {
    const count = S.account?.library?.assets || S.visibleItems.length;
    const ok = await confirmAction({
      title: 'Clear your entire library?',
      body: `This deletes all ${count ? `${count} ` : ''}assets, saved versions, and sparks from your account. You can import pre-baked starter assets anytime.`,
      okLabel: 'Clear library',
    });
    if (!ok) return;
    try {
      const res = await api('/api/library', { method: 'DELETE' });
      S.selectedIds.clear();
      S.selecting = false;
      S.found = null;
      S.lastSearch = null;
      if (S.account && res.library) { S.account.library = res.library; fn.renderAccount?.(); }
      renderLenses();
      await loadGallery('');
      syncBulkBar();
      message('library-status', 'Library cleared. Import pre-baked starter assets or draw something new anytime.');
    } catch (error) {
      message('library-status', error.message, true);
    }
  });

  $('library-sort').addEventListener('change', () => {
    S.librarySort = $('library-sort').value;
    if (!S.found) renderResults(S.visibleItems, { filterText: filterText() });
  });
  $('search-sketch').addEventListener('click', searchBySketch);
  $('search-picture').addEventListener('click', () => $('search-picture-file').click());
  $('search-picture-file').addEventListener('change', async () => {
    const file = $('search-picture-file').files[0];
    $('search-picture-file').value = '';
    if (!file) return;
    try {
      const text = words();
      const image = await pictureQuery(file);
      S.currentQuery = '';
      await searchPerspectives({ image, ...(text ? { text } : {}) }, text ? `your picture + \u201c${text}\u201d` : 'your picture');
    } catch (error) {
      message('library-status', error.message, true);
    }
  });
  $('search-form').addEventListener('submit', event => {
    event.preventDefault();
    const query = words();
    if (query) loadGallery(query);
  });
  $('browse').addEventListener('click', () => {
    S.assetTypeFilter = '';
    S.handOnly = false;
    S.assetColor = '';
    S.librarySort = 'recent';
    $('library-sort').value = 'recent';
    renderTypeFilters();
    renderAssetFilters();
    resetLibrarySearch();
  });

  $('import-open').addEventListener('click', () => $('import-file').click());
  $('bring-in').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', () => {
    const files = [...$('import-file').files];
    $('import-file').value = '';
    bringIn(files);
  });
  let dragDepth = 0;
  const carriesFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
  addEventListener('dragenter', event => {
    if (!carriesFiles(event) || S.offline || document.querySelector('dialog[open]')) return;
    dragDepth++;
    $('drop-zone').hidden = false;
  });
  addEventListener('dragleave', event => {
    if (!carriesFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('drop-zone').hidden = true;
  });
  addEventListener('dragover', event => {
    if (!carriesFiles(event) || $('drop-zone').hidden) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  addEventListener('drop', event => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    const welcome = !$('drop-zone').hidden;
    $('drop-zone').hidden = true;
    if (welcome) bringIn(event.dataTransfer.files);
  });

  $('patterns-open').addEventListener('click', openPatterns);
  $('pt-close').addEventListener('click', () => $('patterns').close());
  for (const id of ['asset-page', 'help', 'export', 'patterns']) {
    $(id).addEventListener('click', event => { if (event.target === $(id)) $(id).close(); });
  }

  $('catalog-open').addEventListener('click', openCatalog);
  $('launcher-catalog').addEventListener('click', openCatalog);
  $('cat-search').addEventListener('input', () => { catalogQuery = $('cat-search').value; renderCatalog(); });
  $('cat-import-selected').addEventListener('click', () => {
    const slugs = [...catSelected];
    if (slugs.length) importCatalogSlugs(slugs);
  });
  $('cat-close').addEventListener('click', () => $('catalog').close());
  $('cat-import-all').addEventListener('click', () => importCatalogSlugs(null));
  $('catalog').addEventListener('click', e => { if (e.target === $('catalog')) $('catalog').close(); });

  $('finder-open').addEventListener('click', () => openFinder());
  $('finder-close').addEventListener('click', () => $('finder').close());
  $('finder-sketch').addEventListener('click', finderSketch);
  $('finder').addEventListener('click', event => { if (event.target === $('finder')) $('finder').close(); });
  $('finder-form').addEventListener('submit', event => { event.preventDefault(); runFinder($('finder-q').value.trim()); });
  $('finder-q').addEventListener('input', () => {
    clearTimeout(finderTimer);
    const query = $('finder-q').value.trim();
    if (!query) renderFinderHome();
    else if (query.length >= 2) finderTimer = setTimeout(() => runFinder(query), 450);
  });
  $('finder').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); $('finder').close(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); finderFocus(finderAt + (event.key === 'ArrowDown' ? 1 : -1)); }
    else if (event.key === 'Enter' && finderAt >= 0 && event.target === $('finder-q')) {
      event.preventDefault();
      finderItems()[finderAt]?.click();
    }
  });
  document.addEventListener('keydown', event => {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'k') { event.preventDefault(); openFinder(); }
    else if (event.key === '/' && !mod && !isTyping(event.target) && !document.querySelector('dialog[open]')) { event.preventDefault(); openFinder(); }
  });
}
