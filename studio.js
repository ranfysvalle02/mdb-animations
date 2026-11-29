(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const canvas = $('drawing');
  const ctx = canvas.getContext('2d');
  const overlay = $('overlay');
  const octx = overlay.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  // Crisp ink on retina screens: bitmaps follow the screen's pixel density (up to 2x), while every
  // coordinate stays in the 1000 x 650 artwork space that is saved and rendered by the server.
  const DENSITY = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  function hiRes(c) {
    c.width = Math.round(W * DENSITY);
    c.height = Math.round(H * DENSITY);
    const g = c.getContext('2d');
    g.setTransform(DENSITY, 0, 0, DENSITY, 0, 0);
    return g;
  }
  hiRes(canvas);
  hiRes(overlay);
  const MAX_STROKES = 1000;
  const MAX_POINTS = 20000;
  const MAX_LAYERS = 12;
  const MAX_HISTORY = 100;
  const MAX_PENDING_SPARKS = 3;
  const TAG_PATTERN = /^[a-z0-9][a-z0-9 -]{0,29}$/;
  const TEXT_INPUTS = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number']);
  const SHAPES = new Set(['line', 'rect', 'ellipse']);
  const TOOL_KEYS = { b: 'pen', p: 'pen', e: 'eraser', l: 'line', u: 'rect', o: 'ellipse', v: 'move', k: 'stamp' };
  // One key per AI tool, so asking never means leaving the page: I spark, H a hand (reference), M a moment, R refine.
  const AI_KEYS = { i: 'spark-now', h: 'reference-now', m: 'moment-now', r: 'refine-now' };

  let layerSeq = 0;
  const newLayer = (name, props = {}) => ({ id: ++layerSeq, name, visible: true, opacity: 1, strokes: [], asset: null, raster: null, ...props });
  let layers = [newLayer('Layer 1')];
  let activeId = layers[0].id;
  let offline = !navigator.onLine; // airplane mode (or no route to Inkling): drawing only, nothing leaves the device
  let draftRevision = -1; // the canvas revision last kept on this device
  let peeking = false; // while "hold to compare" is held, previews step aside to show the original
  let moving = null; // { layer, start, original, bounds } while the Move tool drags a layer
  // The audit trail for this canvas: what the artist and the AI did since it was opened. Sent with the
  // next asset save, where the server appends it to the stored history.
  let journal = [];
  let handStrokes = 0;
  let savedHistory = []; // the stored trail of the asset being edited
  let pendingOrigin = null; // set when an AI variation is opened for editing: saved as its lineage
  let penSeen = false; // once a pencil draws, touches are palms
  // Process: every stroke gets its place in the drawing order (seq) and how long it took (ms), so any
  // drawing can be replayed stroke by stroke and measured. Starter strokes are seq 0.
  let strokeSeq = 0;
  let activeStart = 0;
  const nextSeq = () => ++strokeSeq;
  const resyncSeq = () => { strokeSeq = Math.max(0, ...layers.flatMap(layer => layer.strokes.map(stroke => stroke.seq || 0))); };
  const undoStack = []; // snapshots of the layer stack; strokes are immutable once finished
  const redoStack = [];
  const layerCanvases = new Map();
  const sparks = []; // AI previews: { kind, prompt, label, status: 'pending' | 'ready', result, img }
  let keptSparks = []; // ids of AI sparks kept on this canvas: they join the asset's shelf when it's saved
  let tool = 'pen';
  let drawTool = 'pen'; // tool to return to after placing
  let active = null; // the freehand stroke being drawn
  let activeStrokeLayer = null;
  let shapeDraft = null;
  let pointer = null;
  let pointCount = 0;
  let revision = 0;
  let savedRevision = 0;
  let galleryRequest = null;
  let tags = [];
  let currentQuery = '';
  let trayTimer = null;
  let animating = false;
  let compositeQueued = false;
  let opacityBefore = null; // snapshot taken when an opacity drag starts
  let placing = null; // asset being placed: { id, version, name, strokes, bbox }
  let placeDraft = null; // the box being dragged for it
  // The stamp brush: the artist's own art as a brush. { name, size, strokes centered on 0,0 in canvas px }
  let stamp = null;
  let stampHover = null; // where the ghost previews (mouse and pencil hover)
  let stamping = null; // { layer, last, count } during a stamp drag

  const message = (id, text, error = false, actions = []) => {
    $(id).textContent = text;
    $(id).classList.toggle('error', error);
    if (actions.length) {
      // "What's next?" buttons right where the artist is already looking.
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
  const isTyping = target => target instanceof HTMLElement && (target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
    || (target.tagName === 'INPUT' && TEXT_INPUTS.has(target.type)));
  const countPoints = list => list.reduce((total, stroke) => total + stroke.points.length, 0);
  const allStrokes = () => layers.flatMap(layer => layer.strokes);
  const activeLayer = () => layers.find(layer => layer.id === activeId) || layers[layers.length - 1];
  const recount = () => { pointCount = countPoints(allStrokes()); };
  // A layer has ink if it has strokes, or pixels brought in from the artist's own tool (a PSD or ORA layer).
  const inked = layer => !!layer.raster || layer.strokes.some(stroke => !stroke.erase);
  const hasInk = (stack = layers) => stack.some(layer => layer.visible && inked(layer));
  function pointBounds(strokes) {
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
    for (const stroke of strokes) {
      for (const p of stroke.points) {
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
    }
    return x1 >= x0 ? { x0, y0, x1, y1 } : null;
  }
  const docStack = stack => stack.map(({ name, visible, opacity, strokes, asset, raster }) => ({
    name, visible, opacity, strokes, ...(asset ? { asset } : {}), ...(raster ? { raster } : {}) }));
  const docLayers = () => docStack(layers);
  const copyStack = stack => stack.map(layer => ({ ...layer, strokes: layer.strokes.slice() }));
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  function logEvent(by, action, detail = '') {
    journal.push({ at: new Date().toISOString(), by, action, detail: String(detail).slice(0, 240) });
    if (journal.length > 55) journal.splice(0, journal.length - 55);
  }
  function pendingEvents() {
    return handStrokes ? [...journal, { at: new Date().toISOString(), by: 'artist', action: 'Drew',
      detail: `${handStrokes} stroke${handStrokes === 1 ? '' : 's'} and shapes by hand` }] : journal.slice();
  }

  // True while a stroke, shape, or selection is in progress; self-heals if a pointerup was ever missed.
  function busy() {
    if (pointer !== null && !canvas.hasPointerCapture(pointer)) {
      pointer = null;
      active = null;
      activeStrokeLayer = null;
      shapeDraft = null;
      placeDraft = null;
      moving = null;
      stamping = null;
      inkState = null;
    }
    return pointer !== null;
  }

  // ---------------------------------------------------------------- history
  const snapshot = () => ({ active: activeId, layers: copyStack(layers) });
  let redoBackup = []; // what the last pushUndo cleared, in case that step is called off (a two-finger tap)
  function pushUndo(state = snapshot()) {
    undoStack.push(state);
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoBackup = redoStack.slice();
    redoStack.length = 0;
    revision++;
    updateControls();
  }
  function restore(state) {
    layers = copyStack(state.layers);
    activeId = layers.some(layer => layer.id === state.active) ? state.active : layers[layers.length - 1].id;
    recount();
    rebuildAll();
  }
  function undo() {
    endOpacityEdit();
    if (busy() || !undoStack.length) return;
    redoStack.push(snapshot());
    restore(undoStack.pop());
    revision++;
  }
  function redo() {
    endOpacityEdit();
    if (busy() || !redoStack.length) return;
    undoStack.push(snapshot());
    restore(redoStack.pop());
    revision++;
  }

  // ---------------------------------------------------------------- rendering
  function layerCanvas(id) {
    let sheet = layerCanvases.get(id);
    if (!sheet) {
      sheet = document.createElement('canvas');
      hiRes(sheet);
      layerCanvases.set(id, sheet);
    }
    return sheet;
  }
  function paintPoint(c, stroke, point, previous) {
    const x = point.x * W;
    const y = point.y * H;
    const width = Math.max(1, Math.round(stroke.width * (0.25 + point.pressure)));
    c.fillStyle = stroke.color;
    c.strokeStyle = stroke.color;
    c.lineWidth = width;
    c.lineCap = 'round';
    if (previous) {
      c.beginPath();
      c.moveTo(previous.x * W, previous.y * H);
      c.lineTo(x, y);
      c.stroke();
    }
    c.beginPath();
    c.arc(x, y, width / 2, 0, Math.PI * 2);
    c.fill();
  }
  function withMode(c, stroke, paint) {
    c.save();
    // An eraser cuts through its own layer only, like the server renderer.
    c.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over';
    paint();
    c.restore();
  }
  function drawStroke(c, stroke) {
    withMode(c, stroke, () => {
      if (stroke.fill && stroke.points.length > 2) {
        c.fillStyle = stroke.fill;
        c.beginPath();
        stroke.points.forEach((p, i) => (i ? c.lineTo(p.x * W, p.y * H) : c.moveTo(p.x * W, p.y * H)));
        c.closePath();
        c.fill();
      }
      stroke.points.forEach((point, index) => paintPoint(c, stroke, point, stroke.points[index - 1]));
    });
  }
  // Imported pixels load once per content hash; every layer using them repaints when they arrive.
  const rasterImages = new Map();
  function rasterImage(id) {
    let entry = rasterImages.get(id);
    if (!entry) {
      entry = { img: new Image(), ready: false };
      entry.img.onload = () => {
        entry.ready = true;
        layers.filter(layer => layer.raster?.id === id).forEach(renderLayer);
        scheduleComposite();
      };
      entry.img.src = `/api/rasters/${id}`;
      rasterImages.set(id, entry);
    }
    return entry.ready ? entry.img : null;
  }
  function paintLayer(c, layer) {
    const img = layer.raster ? rasterImage(layer.raster.id) : null;
    if (img) {
      const r = layer.raster;
      c.drawImage(img, r.x * W, r.y * H, r.w * W, r.h * H);
    }
    layer.strokes.forEach(stroke => drawStroke(c, stroke)); // pixels first; strokes, and erasers, on top
  }
  function renderLayer(layer) {
    const c = layerCanvas(layer.id).getContext('2d');
    c.clearRect(0, 0, W, H);
    paintLayer(c, layer);
  }
  // ---------------------------------------------------------------- rendering any stack (thumbnails, downloads)
  const scratch = document.createElement('canvas');
  const sctx = hiRes(scratch);
  function paintStack(c, stack) {
    for (const layer of stack) {
      if (!layer.visible) continue;
      sctx.clearRect(0, 0, W, H);
      paintLayer(sctx, layer);
      c.globalAlpha = layer.opacity;
      c.drawImage(scratch, 0, 0, W, H);
    }
    c.globalAlpha = 1;
  }
  function frameImage(stack, width = W) {
    const full = document.createElement('canvas');
    full.width = W;
    full.height = H;
    const f = full.getContext('2d');
    f.fillStyle = '#ffffff';
    f.fillRect(0, 0, W, H);
    paintStack(f, stack);
    if (width === W) return full;
    const small = document.createElement('canvas');
    small.width = width;
    small.height = Math.round(width * H / W);
    small.getContext('2d').drawImage(full, 0, 0, small.width, small.height);
    return small;
  }
  function paintArtwork(c) {
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, W, H);
    for (const layer of layers) {
      if (!layer.visible) continue;
      c.globalAlpha = layer.opacity;
      c.drawImage(layerCanvas(layer.id), 0, 0, W, H);
    }
    c.globalAlpha = 1;
  }
  function composite() {
    compositeQueued = false;
    paintArtwork(ctx);
    updateControls();
  }
  function scheduleComposite() {
    if (compositeQueued) return;
    compositeQueued = true;
    requestAnimationFrame(composite);
  }
  function rebuildAll() {
    if (canvasIsBlank()) startersDismissed = false;
    layers.forEach(renderLayer);
    for (const id of layerCanvases.keys()) if (!layers.some(layer => layer.id === id)) layerCanvases.delete(id);
    composite();
    renderLayersPanel();
    renderStarters();
  }
  function updateControls() {
    document.body.classList.toggle('has-ink', !canvasIsBlank());
    renderAuthorship();
    $('undo').disabled = !undoStack.length;
    $('redo').disabled = !redoStack.length;
  }

  // ---------------------------------------------------------------- layers panel
  function renderLayersPanel() {
    const list = $('layer-list');
    list.replaceChildren(...[...layers].reverse().map(layer => {
      const item = document.createElement('li');
      item.className = `layer${layer.id === activeId ? ' active' : ''}${layer.visible ? '' : ' hidden-layer'}`;
      item.setAttribute('aria-current', String(layer.id === activeId));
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
      name.addEventListener('click', () => { activeId = layer.id; renderLayersPanel(); });
      name.addEventListener('dblclick', () => renameLayer(layer, item, name));
      if (layer.asset) {
        // A layer placed from a library asset: it remembers which asset and version it came from.
        const badge = document.createElement('span');
        badge.className = 'asset-badge';
        badge.textContent = `\u25c6 v${layer.asset.version}`;
        badge.dataset.tip = `Placed from an asset (v${layer.asset.version})|Save this as an idea to keep the link, or as an asset to flatten it into your own strokes.`;
        name.prepend(badge);
        item.classList.add('linked');
      }
      item.append(eye, thumb, name);
      return item;
    }));
    const current = activeLayer();
    const index = layers.indexOf(current);
    $('layer-opacity').value = String(Math.round(current.opacity * 100));
    $('layer-opacity-value').value = `${Math.round(current.opacity * 100)}%`;
    $('layer-up').disabled = index === layers.length - 1;
    $('layer-down').disabled = index === 0;
    $('layer-delete').disabled = layers.length === 1;
    $('layer-add').disabled = layers.length >= MAX_LAYERS;
    $('layer-copy').disabled = layers.length >= MAX_LAYERS;
    $('layer-brush').disabled = !activeLayer().strokes.some(stroke => !stroke.erase);
    $('layers-count').textContent = String(layers.length);
    renderSaveKind();
    updateHud();
  }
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
  $('layer-add').addEventListener('click', () => {
    if (layers.length >= MAX_LAYERS) return;
    pushUndo();
    const used = new Set(layers.map(layer => layer.name));
    let n = layers.length + 1;
    while (used.has(`Layer ${n}`)) n++;
    const at = layers.indexOf(activeLayer()) + 1;
    const layer = newLayer(`Layer ${n}`);
    layers.splice(at, 0, layer);
    activeId = layer.id;
    rebuildAll();
  });
  $('layer-delete').addEventListener('click', () => {
    if (layers.length === 1) return;
    pushUndo();
    const index = layers.indexOf(activeLayer());
    const [removed] = layers.splice(index, 1);
    activeId = layers[Math.max(0, Math.min(index - 1, layers.length - 1))].id;
    recount();
    rebuildAll();
    message('drawing-status', `Deleted "${removed.name}". Undo brings it back.`);
  });
  function moveLayer(step) {
    const index = layers.indexOf(activeLayer());
    const target = index + step;
    if (target < 0 || target >= layers.length) return;
    pushUndo();
    [layers[index], layers[target]] = [layers[target], layers[index]];
    composite();
    renderLayersPanel();
  }
  $('layer-up').addEventListener('click', () => moveLayer(1));
  $('layer-down').addEventListener('click', () => moveLayer(-1));
  $('layer-opacity').addEventListener('input', event => {
    opacityBefore ??= snapshot();
    activeLayer().opacity = Number(event.target.value) / 100;
    $('layer-opacity-value').value = `${event.target.value}%`;
    scheduleComposite();
  });
  // One undo step per drag. `change` doesn't fire when a drag ends where it started, so also end on release/blur.
  function endOpacityEdit() {
    if (!opacityBefore) return;
    const before = opacityBefore.layers.find(layer => layer.id === activeId);
    const changed = before && before.opacity !== activeLayer().opacity;
    if (changed) pushUndo(opacityBefore);
    opacityBefore = null;
    renderLayersPanel();
  }
  for (const type of ['change', 'pointerup', 'blur']) $('layer-opacity').addEventListener(type, endOpacityEdit);

  // ---------------------------------------------------------------- pointer input
  function normPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
    };
  }
  // The ink engine. Raw input is steadied (a light stabilizer), drawn as smooth curves through the
  // midpoints of the samples, and tapered like a brush pen. What's saved is still plain points, so the
  // server renders every stroke exactly like the canvas does.
  let inkState = null; // { pen, stab, base, from, ctrl, n } for the stroke being drawn (never saved)
  const inkDist = (a, b) => Math.hypot((a.x - b.x) * W, (a.y - b.y) * H);
  function pushInk(point) {
    if (pointCount >= MAX_POINTS) {
      message('drawing-status', 'This canvas has reached 20,000 points. Save it or undo a stroke to continue.', true);
      return false;
    }
    const previous = active.points[active.points.length - 1];
    active.points.push(point);
    pointCount++;
    const c = layerCanvas(activeStrokeLayer.id).getContext('2d');
    withMode(c, active, () => paintPoint(c, active, point, previous));
    return true;
  }
  function curveTo(a, control, b) {
    const steps = Math.max(1, Math.ceil((inkDist(a, control) + inkDist(control, b)) / 2.5));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps, u = 1 - t;
      if (!pushInk({ x: u * u * a.x + 2 * u * t * control.x + t * t * b.x, y: u * u * a.y + 2 * u * t * control.y + t * t * b.y,
        pressure: a.pressure + (b.pressure - a.pressure) * t })) return;
    }
  }
  function appendPoint(event) {
    const raw = normPoint(event);
    if (!inkState) {
      const pen = event.pointerType === 'pen';
      const base = pen ? Math.max(0.05, event.pressure || 0.5) : 0.5;
      const first = { ...raw, pressure: pen ? base : base * 0.55 };
      inkState = { pen, stab: first, base, from: first, ctrl: null, n: 1 };
      pushInk(first);
      scheduleComposite();
      return;
    }
    // Steady hands for everyone: mice and fingers get more smoothing than a pencil.
    const pull = inkState.pen ? 0.7 : 0.45;
    const at = { x: inkState.stab.x + (raw.x - inkState.stab.x) * pull, y: inkState.stab.y + (raw.y - inkState.stab.y) * pull };
    const step = inkDist(at, inkState.stab);
    if (step < 0.8) return;
    // A pencil's pressure is smoothed; fingers and mice get a brush-pen feel: slow lines swell, flicks thin out.
    inkState.base = inkState.pen ? inkState.base * 0.4 + Math.max(0.05, event.pressure || inkState.base) * 0.6
      : inkState.base * 0.75 + Math.max(0.3, 0.62 - step / 70) * 0.25;
    inkState.n++;
    const point = { ...at, pressure: Math.min(1, inkState.pen ? inkState.base : inkState.base * Math.min(1, 0.55 + inkState.n * 0.09)) };
    inkState.stab = point;
    if (!inkState.ctrl) { inkState.ctrl = point; return; }
    const to = { x: (inkState.ctrl.x + point.x) / 2, y: (inkState.ctrl.y + point.y) / 2, pressure: (inkState.ctrl.pressure + point.pressure) / 2 };
    curveTo(inkState.from, inkState.ctrl, to);
    inkState.from = to;
    inkState.ctrl = point;
    scheduleComposite();
  }
  function endInk() {
    if (!inkState || !active) { inkState = null; return; }
    if (inkState.ctrl) curveTo(inkState.from, { x: (inkState.from.x + inkState.ctrl.x) / 2, y: (inkState.from.y + inkState.ctrl.y) / 2, pressure: inkState.ctrl.pressure }, inkState.ctrl);
    const points = active.points;
    if (!inkState.pen && points.length > 6) {
      // Finger and mouse strokes lift off like a brush: the last few points thin out.
      const k = Math.min(12, Math.floor(points.length / 3));
      for (let i = 0; i < k; i++) points[points.length - 1 - i].pressure *= 0.3 + 0.7 * (i / k);
      renderLayer(activeStrokeLayer);
    }
    inkState = null;
    scheduleComposite();
  }
  function canDrawOn(layer) {
    if (!layer.visible) {
      message('drawing-status', `"${layer.name}" is hidden. Show it to draw on it.`, true);
      return false;
    }
    if (allStrokes().length >= MAX_STROKES || pointCount >= MAX_POINTS) {
      message('drawing-status', 'Canvas limit reached. Save your work, or undo to keep drawing.', true);
      return false;
    }
    return true;
  }

  canvas.addEventListener('pointerdown', event => {
    if (busy() || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    if (event.pointerType === 'pen' && !penSeen) {
      penSeen = true;
      flashTray('\u270f\ufe0f Pencil detected: your palm and fingers won\'t draw. Pressure works.');
    }
    if (penSeen && event.pointerType === 'touch') return; // palm rejection once a pencil is in play
    if ($('starter-strip').classList.contains('show')) { startersDismissed = true; renderStarters(); }
    // preventDefault keeps focus where it was; touching the canvas means "drawing now", so shortcuts
    // and Enter (accept spark) must not go to a previously focused field or button (e.g. Delete layer).
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) document.activeElement.blur();
    const point = normPoint(event);
    if (tool === 'place' && placing) {
      pointer = event.pointerId;
      canvas.setPointerCapture(pointer);
      placeDraft = { x0: point.x, y0: point.y, x1: point.x, y1: point.y };
      renderOverlay();
      return;
    }
    if (tool === 'move') {
      // Grab what's under the finger (or the selected layer's resize handle); a miss just says how.
      const selected = activeLayer();
      const scaling = selected.visible && onHandle(selected, point);
      const target = scaling ? selected : pickLayer(point);
      if (!target) {
        flashTray('\u2725 Tap something you drew or placed to grab it. Scenery stays put (pick it in Layers to move it).');
        return;
      }
      activeId = target.id;
      renderLayersPanel();
      const b = layerBounds(target);
      pointer = event.pointerId;
      canvas.setPointerCapture(pointer);
      moving = { layer: target, start: point, original: target.strokes, raster: target.raster, mode: scaling ? 'scale' : 'move',
        bounds: { x0: b.x / W, y0: b.y / H, x1: (b.x + b.w) / W, y1: (b.y + b.h) / H },
        center: { x: b.x + b.w / 2, y: b.y + b.h / 2 }, before: snapshot(), changed: false };
      return;
    }
    if (tool === 'stamp' && stamp) {
      const layer = inkTarget();
      if (!canDrawOn(layer)) return;
      pointer = event.pointerId;
      canvas.setPointerCapture(pointer);
      pushUndo();
      stamping = { layer, last: point, count: 0 };
      stampHover = null;
      placeStamp(point, false);
      return;
    }
    const layer = tool === 'eraser' ? activeLayer() : inkTarget();
    if (!canDrawOn(layer)) return;
    pointer = event.pointerId;
    canvas.setPointerCapture(pointer);
    if (SHAPES.has(tool)) {
      shapeDraft = { tool, start: point, end: point, shift: event.shiftKey, t0: performance.now() };
      renderOverlay();
      return;
    }
    pushUndo();
    handStrokes++;
    active = { color: tool === 'eraser' ? '#000000' : $('ink').value, width: Number($('width').value), points: [], erase: tool === 'eraser', fill: null, seq: nextSeq() };
    activeStart = performance.now();
    activeStrokeLayer = layer;
    layer.strokes.push(active);
    inkState = null;
    appendPoint(event);
  });
  canvas.addEventListener('pointermove', event => {
    if (event.pointerId !== pointer) return;
    if (moving) {
      const point = normPoint(event);
      if (!moving.changed) {
        if (Math.hypot((point.x - moving.start.x) * W, (point.y - moving.start.y) * H) < 2) return;
        pushUndo(moving.before); // one undo step per drag, and none for a tap that only selects
        moving.changed = true;
      }
      if (moving.mode === 'scale') {
        const { center } = moving;
        const from = Math.hypot(moving.start.x * W - center.x, moving.start.y * H - center.y) || 1;
        const k = Math.max(0.15, Math.min(6, Math.hypot(point.x * W - center.x, point.y * H - center.y) / from));
        moving.layer.strokes = scaledStrokes(moving.original, center, k);
        const r = moving.raster;
        if (r) moving.layer.raster = { ...r, x: (center.x + (r.x * W - center.x) * k) / W, y: (center.y + (r.y * H - center.y) * k) / H, w: r.w * k, h: r.h * k };
        moving.k = k;
      } else {
        // Slide the whole layer; the offset is clamped so no point is squashed against the canvas edge.
        const { bounds } = moving;
        const dx = Math.max(-bounds.x0, Math.min(1 - bounds.x1, point.x - moving.start.x));
        const dy = Math.max(-bounds.y0, Math.min(1 - bounds.y1, point.y - moving.start.y));
        moving.layer.strokes = moving.original.map(stroke => ({
          ...stroke, points: stroke.points.map(p => ({ ...p, x: p.x + dx, y: p.y + dy }))
        }));
        if (moving.raster) moving.layer.raster = { ...moving.raster, x: moving.raster.x + dx, y: moving.raster.y + dy };
        moving.dx = dx;
        moving.dy = dy;
      }
      renderLayer(moving.layer);
      scheduleComposite();
      renderOverlay();
    } else if (placeDraft) {
      const point = normPoint(event);
      placeDraft.x1 = point.x;
      placeDraft.y1 = point.y;
      renderOverlay();
    } else if (shapeDraft) {
      shapeDraft.end = normPoint(event);
      shapeDraft.shift = event.shiftKey;
      renderOverlay();
    } else if (stamping) {
      // A trail of stamps, one per stamp-width, like a scatter brush.
      const point = normPoint(event);
      if (Math.hypot((point.x - stamping.last.x) * W, (point.y - stamping.last.y) * H) >= Math.max(12, stampSize() * 0.8)) {
        stamping.last = point;
        placeStamp(point, true);
      }
    } else if (active) {
      const samples = event.getCoalescedEvents?.();
      for (const sample of samples?.length ? samples : [event]) appendPoint(sample);
    }
  });
  function finish(event) {
    if (event.pointerId !== pointer) return;
    pointer = null;
    if (moving) {
      const { layer, mode, changed } = moving;
      moving = null;
      if (changed) {
        recount();
        logEvent('artist', mode === 'scale' ? 'Resized' : 'Moved', layer.name);
      }
      renderLayersPanel();
    } else if (placeDraft) {
      const box = placementBox(placeDraft);
      placeDraft = null;
      renderOverlay();
      placeAsset(box);
    } else if (shapeDraft) {
      const stroke = shapeStroke(shapeDraft);
      const started = shapeDraft.t0;
      shapeDraft = null;
      renderOverlay();
      if (stroke) stroke.ms = Math.round(performance.now() - started);
      if (stroke && commitStrokes([stroke])) handStrokes++;
    } else if (stamping) {
      const { count } = stamping;
      stamping = null;
      if (count) logEvent('artist', 'Stamped', `${count} \u00d7 ${stamp.name}`);
      renderLayersPanel();
    } else if (active) {
      endInk();
      active.ms = Math.min(3_600_000, Math.round(performance.now() - activeStart));
      active = null;
      activeStrokeLayer = null;
      renderLayersPanel();
    }
  }
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', event => {
    if (event.pointerId === pointer && (shapeDraft || placeDraft)) {
      placeDraft = null;
      shapeDraft = null;
      renderOverlay();
    }
    finish(event);
  });
  canvas.addEventListener('lostpointercapture', finish);

  // Two fingers tap to undo, three to redo (like the drawing apps artists already know). A stroke the
  // first finger started is called off, so the gesture never leaves a mark.
  const touches = new Map();
  let gesture = null;
  function callOff() {
    if (pointer !== null && canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
    const started = active || stamping || moving?.changed;
    if (active) handStrokes = Math.max(0, handStrokes - 1);
    pointer = null;
    active = null;
    activeStrokeLayer = null;
    inkState = null;
    stamping = null;
    moving = null;
    shapeDraft = null;
    placeDraft = null;
    if (started && undoStack.length) {
      restore(undoStack.pop());
      redoStack.splice(0, redoStack.length, ...redoBackup);
      updateControls();
    } else renderOverlay();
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
    if (tap && gesture.fingers === 2 && undoStack.length) { undo(); flashTray('\u21b6 Undo \u00b7 two-finger tap'); }
    else if (tap && gesture.fingers >= 3 && redoStack.length) { redo(); flashTray('\u21b7 Redo \u00b7 three-finger tap'); }
    gesture = null;
  };
  canvas.addEventListener('pointerup', touchUp);
  canvas.addEventListener('pointercancel', touchUp);

  // A live brush ring under the mouse or pencil: the exact size and color of the next line.
  const brushCursor = $('brush-cursor');
  function placeBrushCursor(x, y) {
    const rect = canvas.getBoundingClientRect();
    const frame = $('canvas-frame').getBoundingClientRect();
    const size = Math.max(4, Number($('width').value) * rect.width / W);
    brushCursor.style.setProperty('--size', `${size}px`);
    brushCursor.style.setProperty('--ink', tool === 'eraser' ? '#64748b' : $('ink').value);
    brushCursor.style.transform = `translate(${x - frame.left - size / 2}px, ${y - frame.top - size / 2}px)`;
  }
  const inkTool = () => tool === 'pen' || tool === 'eraser';
  function showBrush(on) {
    brushCursor.hidden = !on;
    $('canvas-frame').classList.toggle('brushing', on); // the ring replaces the arrow, never leaves you cursorless
  }
  canvas.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch' || !inkTool()) { showBrush(false); return; }
    showBrush(true);
    brushCursor.classList.toggle('erasing', tool === 'eraser');
    placeBrushCursor(event.clientX, event.clientY);
  });
  canvas.addEventListener('pointerleave', () => showBrush(false));
  // Dragging the size slider previews the brush in the middle of the paper.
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

  function shapeStroke({ tool: kind, start, end, shift }) {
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
      // pressure 0.75 renders at exactly the chosen size (width * (0.25 + pressure)).
      points: pixels.map(([x, y]) => ({ x: clamp(x / W), y: clamp(y / H), pressure: 0.75 })),
      erase: false,
      fill: kind !== 'line' && $('fill-on').checked ? $('fill-color').value : null
    };
  }

  // Adds finished strokes (a shape or an accepted spark) to the active layer as one undo step.
  function commitStrokes(list) {
    const layer = inkTarget();
    if (!canDrawOn(layer)) return false;
    if (allStrokes().length + list.length > MAX_STROKES || pointCount + countPoints(list) > MAX_POINTS) {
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
  // Who made what, live: strokes by the artist's hand vs. AI drafts they accepted. Never a black box.
  function renderAuthorship() {
    const counts = madeBy(layers);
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
  $('authorship').addEventListener('click', () => $('breakdown-open').click());

  // ---------------------------------------------------------------- copy, paste, duplicate: plain computer superpowers
  const CLIP_KEY = 'inkling.clipboard.v1';
  let clipboard = (() => { try { return JSON.parse(localStorage.getItem(CLIP_KEY) || 'null'); } catch { return null; } })();
  const cloneStroke = stroke => ({ ...stroke, points: stroke.points.map(point => ({ ...point })) });
  function setClipboard(item) {
    clipboard = item;
    try { localStorage.setItem(CLIP_KEY, JSON.stringify(item)); } catch { /* too big to keep across tabs; this tab still has it */ }
  }
  function clipboardActions() {
    return [{ label: 'Paste', tip: 'Paste \u00b7 Cmd/Ctrl+V', run: pasteClipboard },
      { label: '\ud83d\udd8c Use as brush', tip: 'Stamp brush|Your own art as a brush. Tap to stamp, drag to scatter.', run: brushFromClipboard }];
  }
  function copyLayer() {
    const layer = activeLayer();
    if (!layer.strokes.some(stroke => !stroke.erase)) { flashTray('Nothing to copy on this layer yet.'); return; }
    setClipboard({ name: layer.name, strokes: layer.strokes.map(cloneStroke), link: layer.asset ? { ...layer.asset } : null });
    message('drawing-status', `Copied \u201c${layer.name}\u201d. It's yours to reuse, as a copy or as a brush.`, false, clipboardActions());
  }
  // A pasted layer lands a little down and right, like any design app, then Move is ready to drag it.
  function pasteStrokes(name, strokes, link = null) {
    const bounds = pointBounds(strokes);
    if (!bounds) return;
    const dx = Math.min(0.03, 1 - bounds.x1), dy = Math.min(0.03, 1 - bounds.y1);
    const total = countPoints(strokes);
    if (layers.length >= MAX_LAYERS || allStrokes().length + strokes.length > MAX_STROKES || pointCount + total > MAX_POINTS) {
      message('drawing-status', 'That would exceed the canvas limits. Delete a layer or undo a few strokes first.', true);
      return;
    }
    pushUndo();
    const copy = newLayer(`${name.slice(0, 33)} copy`, { asset: link ? { ...link } : null,
      strokes: strokes.map(stroke => ({ ...cloneStroke(stroke), seq: nextSeq(),
        points: stroke.points.map(point => ({ ...point, x: point.x + dx, y: point.y + dy })) })) });
    layers.splice(layers.indexOf(activeLayer()) + 1, 0, copy);
    activeId = copy.id;
    recount();
    rebuildAll();
    logEvent('artist', 'Pasted', copy.name);
    setTool('move');
    flashTray(`Pasted \u201c${copy.name}\u201d. Drag it into place, or pull its corner to resize.`);
  }
  function pasteClipboard() {
    if (!clipboard) { flashTray('Copy something first: Cmd/Ctrl+C copies the layer you\u2019re on.'); return; }
    if (clipboard.item) { showTop(); startPlacing(clipboard.item); return; }
    pasteStrokes(clipboard.name, clipboard.strokes, clipboard.link);
  }
  function duplicateLayer() {
    const layer = activeLayer();
    if (!layer.strokes.length) { flashTray('Nothing to duplicate on this layer yet.'); return; }
    pasteStrokes(layer.name, layer.strokes, layer.asset);
  }
  $('layer-copy').addEventListener('click', duplicateLayer);
  const showTop = () => { setFocus(false); setView('studio'); };

  // ---------------------------------------------------------------- the stamp brush: your art, multiplied (no AI)
  const stampSize = () => 24 * Number($('width').value);
  function makeStamp(name, strokes) {
    const ink = strokes.filter(stroke => !stroke.erase && stroke.points.length);
    const b = pointBounds(ink);
    if (!b) return null;
    const cx = (b.x0 + b.x1) / 2 * W, cy = (b.y0 + b.y1) / 2 * H;
    // A brush must stay light: very detailed art is thinned to ~800 points per stamp.
    const step = Math.max(1, Math.ceil(countPoints(ink) / 800));
    return {
      name: name.slice(0, 40),
      size: Math.max((b.x1 - b.x0) * W, (b.y1 - b.y0) * H, 4),
      strokes: ink.map(stroke => {
        const points = stroke.points.filter((_, i) => i % step === 0 || i === stroke.points.length - 1);
        return { color: stroke.color, width: stroke.width, fill: stroke.fill || null, ai: !!stroke.ai, kit: !!stroke.kit,
          points: points.map(p => ({ x: p.x * W - cx, y: p.y * H - cy, pressure: p.pressure ?? 0.75 })) };
      })
    };
  }
  // Scaled to the brush size; a dragged trail gets a touch of natural wobble in size and angle.
  function stampStrokes(at, scatter) {
    const k = stampSize() / stamp.size * (scatter ? 0.88 + Math.random() * 0.24 : 1);
    const angle = scatter ? (Math.random() - 0.5) * 0.35 : 0;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const clamp = v => Math.max(0, Math.min(1, v));
    const ink = stamp.tint ? $('ink').value : null;
    return stamp.strokes.map(({ ai, kit, ...stroke }) => ({
      ...stroke, erase: false, width: Math.max(1, Math.min(40, Math.round(stroke.width * k * 10) / 10)),
      ...(ink ? { color: ink, fill: stroke.fill ? ink : null } : {}),
      ...(ai ? { ai: true } : {}), ...(kit ? { kit: true } : {}), // provenance travels with the art
      points: stroke.points.map(p => ({ x: clamp((p.x * cos - p.y * sin) * k / W + at.x), y: clamp((p.x * sin + p.y * cos) * k / H + at.y), pressure: p.pressure }))
    }));
  }
  function placeStamp(at, scatter) {
    const list = stampStrokes(at, scatter);
    if (allStrokes().length + list.length > MAX_STROKES || pointCount + countPoints(list) > MAX_POINTS) {
      flashTray('Canvas limit reached. Save it, or undo a few stamps.', true);
      return;
    }
    const layer = stamping.layer;
    for (const stroke of list) stroke.seq = nextSeq();
    layer.strokes.push(...list);
    const c = layerCanvas(layer.id).getContext('2d');
    list.forEach(stroke => drawStroke(c, stroke));
    stamping.count++;
    recount();
    scheduleComposite();
  }
  function drawStampIcon(icon = $('stamp-icon'), source = stamp) {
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
  function useAsBrush(name, strokes) {
    const made = makeStamp(name, strokes);
    if (!made) { flashTray('Nothing to make a brush from yet.', true); return; }
    myBrush = made;
    selectStamp(made, `\ud83d\udd8c \u201c${made.name}\u201d is your brush. Tap to stamp, drag to scatter. The size slider (or [ ]) sets its size.`);
    logEvent('artist', 'Made a brush', made.name);
  }
  function selectStamp(made, tip) {
    stamp = made;
    drawStampIcon();
    const button = document.querySelector('.tool[data-tool="stamp"]');
    button.hidden = false;
    button.setAttribute('aria-label', `Stamp brush: ${stamp.name}`);
    button.classList.remove('fresh');
    void button.offsetWidth;
    button.classList.add('fresh');
    setTool('stamp');
    flashTray(tip);
    renderKit();
  }
  async function brushFromClipboard() {
    if (!clipboard) return;
    if (!clipboard.item) { showTop(); useAsBrush(clipboard.name, clipboard.strokes); return; }
    await brushFromAsset(clipboard.item);
  }
  async function brushFromAsset(item) {
    try {
      const record = await api(`/api/assets/${encodeURIComponent(item.id)}`);
      showTop();
      useAsBrush(item.name, record.layers.filter(layer => layer.visible !== false).flatMap(layer => layer.strokes));
    } catch (error) {
      message('drawing-status', error.message, true);
    }
  }
  $('layer-brush').addEventListener('click', () => { const layer = activeLayer(); useAsBrush(layer.name, layer.strokes); });
  canvas.addEventListener('pointermove', event => {
    if (tool !== 'stamp' || !stamp || pointer !== null || event.pointerType === 'touch') return;
    stampHover = normPoint(event);
    renderOverlay();
  });
  canvas.addEventListener('pointerleave', () => { if (stampHover) { stampHover = null; renderOverlay(); } });

  // ---------------------------------------------------------------- the kit: shapes, figures, and brushes to build on
  // Plain geometry, drawn in your ink color. Tap to stamp, drag to scatter. Marked as kit, never as your hand.
  let myBrush = null;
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
      { fill: true, pts: arc(16, -10, 5, 5, 12) }, { pts: arc(0, 6, 22, 18, 16, Math.PI * 0.15, Math.PI * 0.85) }] }
  ];
  function kitStamp(item) {
    const strokes = item.make().map(({ pts, fill, width }) => ({ color: '#123b38', width: width ?? 4, fill: fill ? '#123b38' : null, kit: true,
      points: pts.map(([x, y]) => ({ x, y, pressure: 0.75 })) }));
    const xs = strokes.flatMap(s => s.points.map(p => p.x)), ys = strokes.flatMap(s => s.points.map(p => p.y));
    return { name: item.name, tint: true, size: Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)), strokes };
  }
  function kitButton(made, onPick, label = made.name) {
    const button = el('button', 'kit-item');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(stamp?.name === made.name && stamp?.tint === made.tint));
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
    closeSpark();
    renderKit();
    $('kit').hidden = false;
    $('kit').classList.remove('dealt');
    void $('kit').offsetWidth;
    $('kit').classList.add('dealt');
    document.querySelector('.stamp-tool').setAttribute('aria-expanded', 'true');
  }
  function closeKit() {
    $('kit').hidden = true;
    document.querySelector('.stamp-tool').setAttribute('aria-expanded', 'false');
  }
  function toggleKit() { $('kit').hidden ? openKit() : closeKit(); }
  drawStampIcon($('stamp-icon'), kitStamp(KIT[0])); // the toolbar shows a star until a brush is picked
  $('kit-close').addEventListener('click', closeKit);
  $('kit').addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); closeKit(); } });

  // ---------------------------------------------------------------- AI Spark: artist's block, broken by one good prompt
  // AI suggests one thing to draw, fitted to what's on the canvas and what's in the library (or to a pattern Voyage found
  // in it). The artist draws it; a blue-pencil start is one optional tap. Nothing lands on the canvas by itself.
  let idea = null; // { prompt, rule, why, spark_id, seeded }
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
      const result = await postJSON('/api/sparks/idea', JSON.stringify({ title: $('title').value.trim().slice(0, 120),
        layers: hasInk() ? docLayers() : [], seed: ideaSeed.slice(0, 300), avoid: recentIdeas.slice(-8) }));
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
  function openSpark(seed = '') {
    if (offline) { flashTray(OFFLINE_NOTE, true); return; }
    closeKit();
    if (!railed()) { closeRefinePick(); closeMoment(); } // floating cards take turns; the rail stacks them
    if (seed) setView('studio');
    ideaSeed = seed;
    $('spark-card').hidden = false;
    $('spark-now').setAttribute('aria-expanded', 'true');
    dealSpark();
    buzz();
  }
  function closeSpark() {
    ideaAsk++;
    $('spark-now').classList.remove('working');
    $('spark-card').hidden = true;
    $('spark-now').setAttribute('aria-expanded', 'false');
  }
  // A kept spark joins the asset's shelf on save, and stays in view while the artist draws it: as the brief at the top
  // of the AI rail on wide screens, or pinned above the canvas where there's no room beside it.
  function keepIdea() {
    if (!idea.kept) {
      idea.kept = true;
      keptSparks.push(idea.spark_id);
      logEvent('ai', 'Spark', `${idea.prompt}${idea.why ? ` (${idea.why})` : ''}`);
    }
    startersDismissed = true;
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
  $('spark-now').addEventListener('click', () => ($('spark-card').hidden ? openSpark() : closeSpark()));
  $('starter-spark').addEventListener('click', () => openSpark());
  $('spark-close').addEventListener('click', closeSpark);
  $('spark-again').addEventListener('click', dealSpark);
  $('spark-card').addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); closeSpark(); $('spark-now').focus(); } });
  $('spark-go').addEventListener('click', () => {
    if (!idea) return;
    keepIdea();
    if (tool !== 'pen' && tool !== 'eraser' && tool !== 'stamp') setTool('pen');
    flashTray(railed() ? '\u270f\ufe0f Your turn. The brief stays beside the paper.' : '\u270f\ufe0f Your turn. The spark stays pinned above the canvas.');
  });
  $('spark-sketch').addEventListener('click', () => {
    if (!idea) return;
    startSpark('sketch', keepIdea().slice(0, 200));
    canvas.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('flow-stop').addEventListener('click', () => { $('flow-banner').hidden = true; });
  // The page is the answer: drawing after a spark keeps it. A floating card steps out of the way; the rail never covers
  // the paper, so what's docked there stays put while you draw.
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

  // ---------------------------------------------------------------- the AI rail: AI keeps to its lane, beside the paper
  // On wide screens every AI panel docks in a rail that slides open next to the canvas (the canvas resizes; nothing ever
  // covers the drawing). On phones they float as cards, as there's no room beside the paper.
  const AI_PANELS = ['spark-card', 'ref-card', 'refine-pick', 'moment-pick'];
  const panelHome = $('spark-card').parentNode;
  const wideScreen = matchMedia('(min-width: 1024px)');
  const railed = () => wideScreen.matches;
  function dockPanels() {
    const target = railed() ? $('ai-rail') : panelHome;
    for (const id of AI_PANELS) if ($(id).parentNode !== target) target.append($(id));
    const open = railed() && AI_PANELS.some(id => !$(id).hidden);
    const body = document.querySelector('.canvas-body');
    if (body.classList.contains('rail-open') !== open) {
      body.classList.toggle('rail-open', open);
      setTimeout(fitFocus, 340); // after the columns finish sliding
    }
  }
  const railWatch = new MutationObserver(dockPanels);
  for (const id of AI_PANELS) railWatch.observe($(id), { attributes: true, attributeFilter: ['hidden'] });
  wideScreen.addEventListener('change', dockPanels);
  dockPanels();
  $('ai-rail-close').addEventListener('click', () => { closeSpark(); closeRefCard(); closeRefinePick(); closeMoment(); });

  // While the pen is down in Focus, the chrome steps back so the page is all there is.
  canvas.addEventListener('pointerdown', () => { if (pointer !== null) document.body.classList.add('inking'); });
  for (const type of ['pointerup', 'pointercancel']) addEventListener(type, () => document.body.classList.remove('inking'));

  // ---------------------------------------------------------------- tools
  function setTool(next) {
    if (next === 'stamp' && !stamp) { openKit(); return; }
    const wasPlacing = tool === 'place';
    if (next !== 'place') placing = null;
    tool = next;
    if (next !== 'place') drawTool = next;
    canvas.classList.toggle('place-mode', tool === 'place');
    document.querySelectorAll('.tool[data-tool]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.tool === tool)));
    canvas.classList.toggle('eraser-mode', tool === 'eraser');
    canvas.classList.toggle('move-mode', tool === 'move');
    canvas.classList.toggle('stamp-mode', tool === 'stamp');
    canvas.classList.toggle('ink-mode', tool === 'pen' || tool === 'eraser');
    if (tool !== 'pen' && tool !== 'eraser') { $('brush-cursor').hidden = true; $('canvas-frame').classList.remove('brushing'); }
    if (tool !== 'stamp' && stampHover) { stampHover = null; renderOverlay(); }
    updateHud();
    if (wasPlacing && next !== 'place') renderTray();
  }
  document.querySelectorAll('.tool[data-tool]').forEach(button => button.addEventListener('click', () => {
    if (button.dataset.tool === 'stamp') { toggleKit(); return; }
    setTool(button.dataset.tool);
  }));
  const setWidth = value => {
    $('width').value = String(Math.max(1, Math.min(40, value)));
    $('width-value').value = $('width').value;
    if (tool === 'stamp' && stampHover) renderOverlay(); // the ghost grows and shrinks with the size
  };
  $('width').addEventListener('input', () => setWidth(Number($('width').value)));
  for (const id of ['title', 'description']) $(id).addEventListener('input', () => { revision++; });
  $('undo').addEventListener('click', undo);
  $('redo').addEventListener('click', redo);
  $('clear').addEventListener('click', () => clearCanvas());
  function clearCanvas() {
    if (busy() || (!allStrokes().length && layers.length === 1)) return;
    pushUndo();
    layers = [newLayer('Layer 1')];
    pendingOrigin = null;
    activeId = layers[0].id;
    sparks.length = 0;
    keptSparks = [];
    recount();
    rebuildAll();
    renderOverlay();
    renderTray();
    message('drawing-status', 'A fresh canvas. Undo brings your layers back.');
  }
  $('download').addEventListener('click', () => {
    const exported = document.createElement('canvas');
    exported.width = W;
    exported.height = H;
    paintArtwork(exported.getContext('2d'));
    exported.toBlob(blob => {
      if (!blob) {
        message('drawing-status', 'PNG export failed. Please try again.', true);
        return;
      }
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${($('title').value.trim() || 'inkling').replace(/[^\w-]+/g, '-').toLowerCase()}.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }, 'image/png');
  });
  window.addEventListener('beforeunload', event => {
    if (revision !== savedRevision && revision !== draftRevision) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  async function failed(response, path) {
    // A session that ends mid-flow (expired, signed out elsewhere) brings back the sign-in, not a dead end.
    if (response.status === 401 && !path.startsWith('/api/session') && !path.startsWith('/api/auth/')) showGate('Your session ended. Sign in again to keep going; your drawing is still here.');
    const contentType = response.headers.get('content-type') || '';
    const body = contentType.includes('application/json') ? await response.json() : null;
    const detail = typeof body?.detail === 'string' ? body.detail
      : Array.isArray(body?.detail) && body.detail[0]?.msg ? `${body.detail[0].msg.replace(/^Value error, /, '')}` : null;
    return new Error(detail || `Request failed (${response.status}). Check the API and try again.`);
  }
  const PROBES = new Set(['/api/ready', '/api/session', '/api/auth/config']);
  const OFFLINE_NOTE = 'You\u2019re offline. This needs a connection; your pencil doesn\u2019t.';
  async function reach(path, options) {
    if (offline && !PROBES.has(path)) throw Object.assign(new Error(OFFLINE_NOTE), { network: true });
    try {
      return await fetch(path, options);
    } catch {
      throw Object.assign(new Error('Can\u2019t reach Inkling right now. Your drawing is safe on this device.'), { network: true });
    }
  }
  async function api(path, options = {}) {
    const response = await reach(path, options);
    if (!response.ok) throw await failed(response, path);
    return response.status === 204 ? null : response.json();
  }
  const postJSON = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

  // Speech is handled by the browser's speech service; the transcript is editable and never submitted automatically.
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let listening = null;
  if (SpeechRecognition && window.isSecureContext) {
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
      button.title = 'Voice uses your browser’s speech service; speech may be sent to its provider.';
      button.addEventListener('click', () => {
        if (listening?.button === button) { listening.recognition.stop(); return; }
        if (listening) return;
        const recognition = new SpeechRecognition();
        recognition.lang = document.documentElement.lang || navigator.language;
        recognition.continuous = false;
        recognition.interimResults = false;
        let failed = false;
        let heard = false;
        listening = { recognition, button, input };
        document.querySelectorAll('[data-voice-for]').forEach(other => { if (other !== button) other.disabled = true; });
        button.setAttribute('aria-pressed', 'true');
        button.setAttribute('aria-label', 'Stop listening');
        status.hidden = false;
        status.classList.remove('error');
        status.textContent = 'Listening… Your browser may send audio to its speech service. Tap again to stop.';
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
          failed = true;
          status.classList.add('error');
          status.textContent = ({ 'not-allowed': 'Microphone permission was denied. Allow it in your browser or type instead.',
            'service-not-allowed': 'Voice input is blocked by your browser. Type instead.',
            'audio-capture': 'No microphone found. Check your device or type instead.',
            'no-speech': 'No speech heard. Try again or type instead.',
            'network': 'The browser speech service is unavailable. Try again or type instead.',
            'aborted': 'Voice input stopped.' })[event.error] || `Voice input failed (${event.error}). Try again or type instead.`;
        };
        recognition.onend = () => {
          listening = null;
          button.setAttribute('aria-pressed', 'false');
          button.setAttribute('aria-label', button.dataset.voiceLabel);
          document.querySelectorAll('[data-voice-for]').forEach(other => { other.disabled = false; });
          if (!failed && !heard) status.textContent = 'No words added. Try again or type instead.';
        };
        try { recognition.start(); } catch (error) {
          failed = true;
          status.classList.add('error');
          status.textContent = `Could not start voice input: ${error.message}`;
          recognition.onend();
        }
      });
      button.dataset.voiceLabel = button.getAttribute('aria-label');
      form.closest('dialog')?.addEventListener('close', () => { if (listening?.input === input) listening.recognition.abort(); });
    });
  }

  // ---------------------------------------------------------------- Refine and Reference: pick a layer, say how
  // Every AI tool previews first and changes nothing until the artist keeps it; every step lands in the audit trail.
  // One tap, no prompt: rough lines in, cleaner lines back as a draft. Drawing never stops while it works.
  const QUICK_REFINE = 'Clean up rough lines into smoother, more confident strokes. Keep every detail (eyes, face, markings, fills), my pose, proportions, style, and colors.';
  // Refine: you pick which layer and, if you like, say how. Reference: you pick whose style, and say what part you need.
  const PICK = {
    refine: { button: 'refine-now', title: 'Refine what?', go: 'Refine it', required: false,
      placeholder: 'How? Optional: \u201cbigger ears\u201d, \u201csmoother lines\u201d\u2026', note: 'A preview: nothing changes until you keep it.' },
    reference: { button: 'reference-now', title: 'Side-by-side reference, matching\u2026', go: 'Show reference', required: true,
      placeholder: 'What do you need to look at? e.g. \u201ca left fist\u201d, \u201cthe paw from behind\u201d',
      note: 'Opens side-by-side beside your canvas in this layer\u2019s style so you draw it yourself \u2014 never traced.' }
  };
  let pickMode = 'refine';
  for (const mode of Object.keys(PICK)) {
    $(PICK[mode].button).addEventListener('click', () => {
      $(PICK[mode].button).blur(); // so Enter keeps the result instead of pressing this again
      !$('refine-pick').hidden && pickMode === mode ? closeRefinePick() : openRefinePick(mode);
    });
  }
  let refinePicked = null;
  const refineKind = layer => (layer.asset ? 'asset' : 'drawing');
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
  function openRefinePick(mode = 'refine') {
    if (offline) { flashTray(OFFLINE_NOTE, true); return; }
    if (sparks.some(spark => spark.kind === mode && spark.status === 'pending')) { flashTray(mode === 'refine' ? '\u2726 Already refining. Keep drawing.' : '\u270b A reference is on its way. Keep drawing.'); return; }
    const choices = [...layers].reverse().filter(layer => layer.visible && (mode === 'reference' ? inked(layer) : layer.strokes.some(stroke => !stroke.erase)));
    if (!choices.length) { flashTray(mode === 'refine' && hasInk() ? 'Refine edits strokes. Draw on top of your imported layers, then refine that.' : mode === 'refine' ? 'Draw something rough first, then \u2726 Refine cleans it up.' : 'Draw something first: a reference matches your style.', true); return; }
    closeRefinePick();
    if (!railed()) closeSpark();
    closeMoment();
    pickMode = mode;
    const text = PICK[mode];
    $('refine-pick-title').textContent = text.title;
    $('refine-how').placeholder = text.placeholder;
    $('refine-how').required = text.required;
    $('refine-how').minLength = text.required ? 2 : 0;
    $('refine-go').textContent = text.go;
    $('refine-note').textContent = text.note;
    const first = refineTarget() || choices[0];
    refinePicked = first.id;
    const label = mode === 'reference' ? { drawing: ['\u270f\ufe0f', 'match this layer\u2019s style'], asset: ['\u25c6', 'match this placed asset\u2019s style'] }
      : { drawing: ['\u270f\ufe0f', 'your drawing'], asset: ['\u25c6', 'placed asset \u00b7 its copy here; the asset stays as it is'] };
    $('refine-options').replaceChildren(...choices.map(layer => {
      const [icon, what] = label[refineKind(layer)];
      const option = el('button', 'refine-option');
      option.type = 'button';
      option.setAttribute('role', 'radio');
      option.setAttribute('aria-checked', String(layer.id === refinePicked));
      const words = el('span');
      words.append(el('b', '', `${icon} ${layer.name}`), el('small', '', what));
      option.append(refineThumb(layer), words);
      option.addEventListener('click', () => {
        refinePicked = layer.id;
        for (const other of $('refine-options').children) other.setAttribute('aria-checked', String(other === option));
        $('refine-how').focus();
      });
      option.addEventListener('dblclick', () => $('refine-pick').requestSubmit());
      return option;
    }));
    $('refine-how').value = '';
    $('refine-pick').hidden = false;
    $(text.button).setAttribute('aria-expanded', 'true');
    $('refine-how').focus({ preventScroll: true });
  }
  function closeRefinePick() {
    $('refine-pick').hidden = true;
    for (const mode of Object.keys(PICK)) $(PICK[mode].button).setAttribute('aria-expanded', 'false');
  }
  $('refine-cancel').addEventListener('click', closeRefinePick);
  $('refine-pick').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeRefinePick(); } });
  $('refine-pick').addEventListener('submit', event => {
    event.preventDefault();
    const how = $('refine-how').value.trim().replace(/\s+/g, ' ').slice(0, 120);
    if (pickMode === 'reference' && how.length < 2) { $('refine-how').focus(); return; }
    closeRefinePick();
    const pickedAt = layers.findIndex(item => item.id === refinePicked);
    const layer = [layers[pickedAt]].find(item => item && item.visible && (pickMode === 'reference' ? inked(item) : item.strokes.some(stroke => !stroke.erase)));
    if (!layer) { flashTray('That layer is gone or empty. Try again.', true); return; }
    activeId = layer.id;
    renderLayersPanel();
    if (pickMode === 'reference') {
      openRefCard(how, layer);
      return;
    }
    flashTray(`\u2726 Refining ${refinedLabel(layer)}${how ? `: \u201c${how}\u201d` : ''}\u2026 keep drawing.`);
    startSpark('refine', how.length >= 3 ? `${how}. Keep everything else exactly as drawn: details, pose, proportions, style, colors.` : QUICK_REFINE,
      how.length >= 3 ? how : 'clean up the lines');
  });

  // ---------------------------------------------------------------- AI Moment: your drawing, somewhere
  const MOMENT_EXAMPLES = ['on a stormy pier at night', 'at a busy farmers market', 'lost in a snowy forest', 'waving from the moon'];
  function openMoment() {
    if (offline) { flashTray(OFFLINE_NOTE, true); return; }
    if (!hasInk()) { flashTray('Draw something first, then put it in a moment.', true); return; }
    if (sparks.some(spark => spark.kind === 'moment' && spark.status === 'pending')) { flashTray('\ud83c\udfac A moment is on its way. Keep drawing.'); return; }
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
    $('moment-how').focus({ preventScroll: true });
  }
  function closeMoment() {
    $('moment-pick').hidden = true;
    $('moment-now').setAttribute('aria-expanded', 'false');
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

  // ---------------------------------------------------------------- Focus mode: the whole screen is paper
  function fitFocus() {
    const frame = $('canvas-frame');
    if (!document.body.classList.contains('focus-mode')) { frame.style.width = ''; return; }
    const body = document.querySelector('.canvas-body');
    const side = (getComputedStyle($('layers-panel')).display !== 'none' && innerWidth >= 1024 ? $('layers-panel').offsetWidth : 0)
      + (body.classList.contains('rail-open') ? $('ai-rail').offsetWidth : 0);
    const width = Math.max(120, Math.min(body.clientWidth - side - 20, (body.clientHeight - 20) * W / H));
    frame.style.width = `${Math.floor(width)}px`;
  }
  function setFocus(on) {
    if (document.body.classList.contains('focus-mode') === on) return;
    document.body.classList.toggle('focus-mode', on);
    $('focus-toggle').setAttribute('aria-pressed', String(on));
    $('focus-toggle').querySelector('span').textContent = on ? 'Done' : 'Focus';
    if (on) setLayersOpen(false);
    // Real full screen where the device allows it (it hides the browser's own bars); phones turn sideways.
    if (on && !document.fullscreenElement && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen({ navigationUI: 'hide' })
        .then(() => matchMedia('(pointer: coarse)').matches && screen.orientation?.lock?.('landscape'))
        .catch(() => { /* not allowed here: the in-page full screen still works */ });
    } else if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
    requestAnimationFrame(fitFocus);
  }
  document.addEventListener('fullscreenchange', () => requestAnimationFrame(fitFocus));
  $('focus-toggle').addEventListener('click', () => setFocus(!document.body.classList.contains('focus-mode')));
  addEventListener('resize', () => requestAnimationFrame(fitFocus));

  // ---------------------------------------------------------------- ink swatches (big, finger-friendly)
  function setInk(color) {
    $('ink').value = color;
    document.querySelectorAll('#swatches .ink-dot').forEach(dot => dot.setAttribute('aria-pressed', String(dot.dataset.color === color)));
    // Kit stamps wear the ink color, so their icon does too.
    drawStampIcon($('stamp-icon'), stamp || kitStamp(KIT[0]));
    if (tool === 'stamp' && stampHover) renderOverlay();
  }
  document.querySelectorAll('#swatches .ink-dot').forEach(dot => dot.addEventListener('click', () => {
    setInk(dot.dataset.color);
    if (tool !== 'pen' && tool !== 'stamp' && SHAPES.has(tool) === false) setTool('pen');
  }));
  $('ink').addEventListener('input', () => setInk($('ink').value));

  // ---------------------------------------------------------------- layers drawer (mobile); always open on wide screens
  function setLayersOpen(open) {
    $('layers-panel').classList.toggle('open', open);
    $('layers-toggle').setAttribute('aria-expanded', String(open));
  }
  $('layers-toggle').addEventListener('click', () => setLayersOpen(!$('layers-panel').classList.contains('open')));

  const activeSpark = () => sparks.find(spark => spark.status === 'ready');
  const pendingCount = () => sparks.filter(spark => spark.status === 'pending').length;

  async function startSpark(kind, prompt, label = prompt) {
    if (pendingCount() >= MAX_PENDING_SPARKS) {
      flashTray('Three AI requests are already running. Keep drawing; they\'ll land soon.', true);
      return;
    }
    const title = $('title').value.trim().slice(0, 120);
    const layered = kind === 'refine' || kind === 'reference';
    const target = layered ? refineTarget(kind === 'reference') : null;
    if (layered && !target) {
      flashTray('Nothing to work from yet: draw something, or select a layer with ink.', true);
      return;
    }
    const body = JSON.stringify(layered ? { prompt, title, target: layers.indexOf(target), layers: docLayers() }
      : { prompt, title, layers: docLayers() });
    if (new Blob([body]).size > 2 * 1024 * 1024) {
      flashTray('This drawing is too big to send to AI (2 MiB limit).', true);
      return;
    }
    const spark = { kind, prompt, label, status: 'pending', layerId: target?.id, source: target?.strokes.slice() };
    sparks.push(spark);
    clearTimeout(trayTimer);
    trayTimer = null;
    animate();
    renderTray();
    try {
      const result = await postJSON(`/api/sparks/${kind}`, body);
      if (kind === 'moment') {
        spark.img = await loadImage(result.image);
        result.strokes = await pictureStrokes(dataBlob(result.backdrop), { ai: true },
          { box: { x: 0, y: 0, w: W, h: H }, budget: Math.min(MAX_POINTS * 0.5, MAX_POINTS - pointCount - 200) });
      }
      if (kind === 'moment' && !result.strokes.length) throw new Error('there were no lines to trace in what came back. Try other words.');
      if (!sparks.includes(spark)) return; // canvas cleared or replaced meanwhile
      spark.result = result;
      spark.status = 'ready';
      spark.readyAt = performance.now();
    } catch (error) {
      const index = sparks.indexOf(spark);
      if (index === -1) return;
      sparks.splice(index, 1);
      flashTray(`AI couldn't do that: ${error.message}`, true);
    }
    animate();
    renderTray();
  }
  const dataBlob = url => new Blob([Uint8Array.from(atob(url.split(',')[1]), c => c.charCodeAt(0))], { type: 'image/png' });
  async function loadImage(src) {
    const img = new Image();
    img.src = src;
    await img.decode();
    return img;
  }
  function downloadPicture(url, name) {
    const link = document.createElement('a');
    link.href = url;
    link.download = `${name.replace(/[^\w -]+/g, '').trim().slice(0, 60) || 'moment'}.png`;
    link.click();
  }

  // ---------------------------------------------------------------- Side-by-side Reference (never auto-traced)
  let currentRef = null; // { prompt, layerId, spark_id, image, kept }
  let refAsk = 0;
  function closeRefCard() {
    refAsk++;
    $('reference-now').classList.remove('working', 'ready');
    $('ref-card').hidden = true;
    $('reference-now').setAttribute('aria-expanded', 'false');
  }
  async function openRefCard(prompt, layer) {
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
    try {
      const res = await postJSON('/api/sparks/reference', JSON.stringify({
        prompt, title: $('title').value.trim().slice(0, 120), target: layers.indexOf(layer), layers: docLayers(),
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
  $('ref-close').addEventListener('click', closeRefCard);
  $('ref-again').addEventListener('click', () => {
    if (!currentRef) return;
    const layer = layers.find(l => l.id === currentRef.layerId) || refineTarget(true);
    if (layer) openRefCard(currentRef.prompt, layer);
  });
  $('ref-keep').addEventListener('click', () => {
    if (!currentRef?.spark_id || currentRef.kept) return;
    currentRef.kept = true;
    keptSparks.push(currentRef.spark_id);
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
    currentRef = { prompt: file.name.replace(/\.\w+$/, ''), layerId: activeId, spark_id: null, image: url, kept: false };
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

  // AI layers land as their own layer: a sketch faint *under* the artist's ink, a reference beside its layer, a moment's
  // backdrop at the very bottom. All of it is the artist's to trace over, move, or delete.
  function addAiLayer(spark, name, { opacity = 1, at = 'below' } = {}) {
    const strokes = spark.result.strokes.map(stroke => ({ ...stroke, seq: nextSeq() }));
    if (layers.length >= MAX_LAYERS || allStrokes().length + strokes.length > MAX_STROKES || pointCount + countPoints(strokes) > MAX_POINTS) {
      flashTray('No room for another layer. Delete or merge one first.', true);
      return null;
    }
    pushUndo();
    const layer = newLayer(name.slice(0, 40), { strokes, opacity });
    const source = layers.findIndex(item => item.id === spark.layerId);
    const index = at === 'bottom' ? 0 : at === 'above' ? (source >= 0 ? source + 1 : layers.length) : Math.max(0, layers.indexOf(activeLayer()));
    layers.splice(index, 0, layer);
    recount();
    rebuildAll();
    return layer;
  }
  function addSketchLayer(spark) {
    const layer = addAiLayer(spark, `\u2726 ${spark.prompt}`, { opacity: 0.6 });
    if (!layer) return false;
    message('drawing-status', `Added a blue-pencil sketch under "${activeLayer().name}". Draw over it, then hide or delete it.`, false, [
      { label: 'Hide the sketch', run: () => { pushUndo(); layer.visible = false; rebuildAll(); message('drawing-status', 'Sketch hidden. Show it again from Layers.'); } }
    ]);
    return true;
  }

  // The layer refine works on: the one you've selected, else the topmost thing with ink: your drawing first,
  // then a placed asset, then scenery.
  function refineTarget(pixels = false) {
    const usable = layer => layer.visible && (pixels ? inked(layer) : layer.strokes.some(stroke => !stroke.erase));
    const active = activeLayer();
    if (active && usable(active)) return active;
    const top = [...layers].reverse().filter(usable);
    return top.find(layer => !layer.asset && !isScenery(layer)) || top.find(layer => layer.asset) || top[0] || null;
  }
  const refinedLabel = layer => `\u201c${layer.name}\u201d`;
  // ---------------------------------------------------------------- refine = AI picks the edits, code applies them
  // AI never redraws a stroke you drew. It returns a plan ("S3 is a circle", "smooth S1, S5", "S7, S8 bigger"), and
  // this exact geometry runs it on your own strokes. Mirrors REFINE_OPS in backend/ai.py.
  const r4 = v => Math.round(v * 1e4) / 1e4;
  const clampTo = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const toPx = points => points.map(p => [p.x * W, p.y * H, p.pressure ?? 0.5]);
  const fromPx = list => list.map(([x, y, pr]) => ({ x: r4(clampTo(x / W, 0, 1)), y: r4(clampTo(y / H, 0, 1)), pressure: Math.round(clampTo(pr, 0.05, 1) * 1000) / 1000 }));
  const pathLength = pts => pts.reduce((sum, p, i) => sum + (i ? Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);
  const looksClosed = pts => pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < Math.max(6, pathLength(pts) * 0.12);
  const meanPressure = pts => pts.reduce((sum, p) => sum + p[2], 0) / Math.max(1, pts.length);
  function resample(pts, step) {
    if (pts.length < 2) return pts.slice();
    const out = [pts[0]];
    let carry = 0;
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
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
      const k = clampTo(Math.round(pathLength(pts) / 90), 1, 5); // a wider window steadies a longer line
      let out = even.map((p, i) => {
        const reach = closed ? k : Math.min(k, i, n - 1 - i); // open ends stay exactly where you put them
        let x = 0, y = 0, c = 0;
        for (let j = -reach; j <= reach; j++) { const q = even[((i + j) % n + n) % n]; x += q[0]; y += q[1]; c++; }
        return [x / c, y / c, p[2]];
      });
      for (let round = 0; round < 2; round++) { // Chaikin: corners become curves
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
      return Array.from({ length: 25 }, (_, i) => { const t = i / 24, u = 1 - t; return [u * u * p0[0] + 2 * u * t * ctrl[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * ctrl[1] + t * t * p2[1], pr]; });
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
      const along = even.map(p => (p[0] - c0[0]) * u[0] + (p[1] - c0[1]) * u[1]), across = even.map(p => (p[0] - c0[0]) * v[0] + (p[1] - c0[1]) * v[1]);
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
    }
  };
  // Run a plan on the artist's strokes. Returns the new strokes, in the same order (deleted ones dropped).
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
          const moved = toPx(out[i].points).map(([x, y, pr]) => { const dx = (x - cx) * k, dy = (y - cy) * k; return [cx + dx * cos - dy * sin + (edit.dx || 0), cy + dx * sin + dy * cos + (edit.dy || 0), pr]; });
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
  // A refinement's result, for the preview and for keeping it: the plan run on the strokes it was made from, plus
  // anything new it adds, plus whatever you drew while it worked.
  function refinedStrokes(spark, layer) {
    spark.applied ||= applyEdits(spark.source, spark.result.edits);
    const next = [...spark.applied.strokes, ...(spark.result.add || [])];
    const changed = next.filter(stroke => !spark.source.includes(stroke));
    const since = layer.strokes.filter(stroke => !spark.source.includes(stroke));
    return { next, changed, since };
  }
  // The plan as code, the way the studio runs it: circle(S0) · smooth(S1, S2) · scale(S7, S8, ×1.3).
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
  // What a plan does, in plain words: "rounded 1 · smoothed 3 · bigger 2 · removed 1 · added 2".
  function editSummary(result) {
    const words = { smooth: 'smoothed', line: 'straightened', curve: 'curved', circle: 'rounded', ellipse: 'made oval', close: 'closed', delete: 'removed' };
    const count = {};
    for (const edit of result.edits || []) {
      const word = edit.op === 'transform' ? (edit.scale > 1.01 ? 'made bigger' : edit.scale < 0.99 ? 'made smaller' : edit.rotate ? 'turned' : 'moved') : words[edit.op];
      if (word) count[word] = (count[word] || 0) + edit.strokes.length;
    }
    if (result.add?.length) count.added = result.add.length;
    return Object.entries(count).map(([word, n]) => `${word} ${n}`).join(' \u00b7 ') || 'no changes';
  }
  function acceptRefine(spark) {
    const layer = layers.find(l => l.id === spark.layerId);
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
      { label: '\u21b6 Undo', tip: 'Undo \u00b7 Cmd/Ctrl+Z|Your layer exactly as it was.', run: () => { undo(); message('drawing-status', 'Undone. Your layer is back as it was.'); } },
      { label: '\u2726 Refine more', run: () => startRefineFlow() }]);
    return true;
  }

  function acceptSpark() {
    const spark = activeSpark();
    if (!spark) return;
    const count = plural(spark.result.strokes?.length || 0, 'stroke');
    if (spark.kind === 'refine') {
      if (!acceptRefine(spark)) return;
    } else if (spark.kind === 'sketch') {
      if (!addSketchLayer(spark)) return;
      logEvent('ai', 'AI sketch', `"${spark.prompt}": ${plural(spark.result.strokes.length, 'blue-pencil stroke')} as their own layer`);
      undoable('\u2726 Sketch added as its own faint layer. Trace it, hide it, or undo.');
    } else if (spark.kind === 'reference') {
      if (!addAiLayer(spark, `\u270b ${spark.prompt}`, { at: 'above' })) return;
      keptSparks.push(spark.result.spark_id);
      logEvent('ai', 'Reference', `"${spark.prompt}": ${count} in your style, as their own layer`);
      undoable(`\u270b Reference \u201c${spark.prompt}\u201d is its own layer, beside your work. Trace it, move it (V), or delete it. It\u2019s kept with the asset when you save.`);
    } else if (spark.kind === 'moment') {
      if (!addAiLayer(spark, `\ud83c\udfac ${spark.prompt}`, { at: 'bottom' })) return;
      keptSparks.push(spark.result.spark_id);
      logEvent('ai', 'Moment', `"${spark.prompt}": a backdrop of ${count} under your drawing (your lines untouched)`);
      const picture = spark.result.image;
      message('drawing-status', `\ud83c\udfac Your drawing, ${spark.prompt}. The backdrop is its own bottom layer; your lines are untouched. The color picture is kept with the asset when you save.`, false, [
        { label: '\u21b6 Undo', run: () => { undo(); message('drawing-status', 'Undone.'); } },
        { label: '\u2913 Color picture', tip: 'Color picture|The full-color moment as a PNG.', run: () => downloadPicture(picture, `${$('title').value.trim() || 'Inkling'} ${spark.prompt}`) }]);
    }
    sparks.splice(sparks.indexOf(spark), 1);
    renderOverlay();
    renderTray();
  }
  function dismissSpark() {
    const spark = activeSpark();
    if (!spark) return;
    const what = { sketch: 'AI sketch', refine: 'AI refine', reference: 'AI reference', moment: 'AI moment' }[spark.kind];
    logEvent('artist', 'Skipped AI', `${what}${spark.prompt ? ` "${spark.prompt}"` : ''}`);
    sparks.splice(sparks.indexOf(spark), 1);
    renderOverlay();
    renderTray();
  }
  function retrySpark() {
    const spark = activeSpark();
    if (!spark) return;
    sparks.splice(sparks.indexOf(spark), 1);
    if (layers.some(layer => layer.id === spark.layerId)) activeId = spark.layerId;
    startSpark(spark.kind, spark.prompt, spark.label);
  }

  function animate() {
    if (animating) return;
    animating = true;
    const tick = () => {
      renderOverlay();
      if (pendingCount() || revealing()) requestAnimationFrame(tick);
      else animating = false;
    };
    requestAnimationFrame(tick);
  }
  const REVEAL_MS = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 900;
  const revealProgress = spark => (REVEAL_MS ? Math.min(1, (performance.now() - (spark.readyAt || 0)) / REVEAL_MS) : 1);
  const revealing = () => sparks.some(spark => spark.status === 'ready' && revealProgress(spark) < 1);
  // AI suggestions draw themselves in, stroke by stroke, like a pencil on paper.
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
  function renderOverlay() {
    octx.clearRect(0, 0, W, H);
    if (tool === 'stamp' && stamp && stampHover && pointer === null) {
      octx.save();
      octx.globalAlpha = 0.35;
      stampStrokes(stampHover, false).forEach(stroke => drawStroke(octx, stroke));
      octx.restore();
    }
    if (shapeDraft) {
      const preview = shapeStroke(shapeDraft);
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
    for (const spark of sparks) {
      if (spark.status !== 'pending') continue;
      octx.globalAlpha = 0.55 + 0.35 * Math.sin(now / 260);
      if (spark.kind === 'sketch') octx.strokeStyle = '#4f8fe6';
      outline(WHOLE, [4, 7], -now / 30);
      octx.strokeStyle = '#7c3aed';
    }
    octx.globalAlpha = 1;
    const ready = peeking ? null : activeSpark();
    if (ready?.kind === 'refine') {
      // The refined layer in place: what you'd keep, what AI adds (drawing itself in, with a glow).
      const target = layers.find(layer => layer.id === ready.layerId);
      const { next, changed, since } = target ? refinedStrokes(ready, target) : { next: [], changed: [], since: [] };
      const fresh = revealed(changed, revealProgress(ready));
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, W, H);
      paintStack(octx, layers.map(layer => layer === target ? { ...layer, strokes: [...next.filter(stroke => !changed.includes(stroke)), ...fresh, ...since] } : layer));
      octx.save();
      octx.globalAlpha = 0.45;
      octx.shadowColor = '#a78bfa';
      octx.shadowBlur = 12;
      fresh.forEach(stroke => drawStroke(octx, stroke));
      octx.restore();
    } else if (ready?.kind === 'moment') {
      // The full-color moment fades in over the canvas: the artist's own pixels sit in it, untouched.
      octx.globalAlpha = revealProgress(ready);
      octx.drawImage(ready.img, 0, 0, W, H);
    } else if (ready) {
      octx.globalAlpha = ready.kind === 'sketch' ? 0.6 : 0.9;
      if (ready.kind === 'reference') {
        octx.shadowColor = '#a78bfa';
        octx.shadowBlur = 10;
      }
      revealed(ready.result.strokes, revealProgress(ready)).forEach(stroke => drawStroke(octx, stroke));
    }
    if (tool === 'move' && !shapeDraft) {
      const layer = activeLayer();
      const b = layer.visible ? layerBounds(layer) : null;
      if (b) {
        // The selected layer: a dashed box and a resize handle, like any design tool.
        octx.save();
        octx.strokeStyle = '#0f766e';
        octx.lineWidth = 2;
        octx.setLineDash([7, 5]);
        octx.strokeRect(b.x, b.y, b.w, b.h);
        octx.setLineDash([]);
        octx.fillStyle = '#ffffff';
        octx.beginPath();
        octx.arc(b.x + b.w, b.y + b.h, handleRadius() * 0.6, 0, Math.PI * 2);
        octx.fill();
        octx.stroke();
        octx.restore();
      }
    }
    if (placing) {
      const box = placeDraft ? placementBox(placeDraft) : null;
      if (box) {
        octx.save();
        octx.globalAlpha = 0.7;
        placedStrokes(placing, box).forEach(stroke => drawStroke(octx, stroke));
        octx.globalAlpha = 1;
        octx.strokeStyle = '#0f766e';
        octx.lineWidth = 2;
        octx.setLineDash([6, 5]);
        octx.strokeRect(box.x, box.y, box.w, box.h);
        octx.restore();
      }
    }
    octx.restore();
  }

  // ---------------------------------------------------------------- placing assets
  // A layer's extent on the canvas: its strokes and its imported pixels (clipped to the page), in canvas pixels.
  function layerBounds(layer) {
    const b = inkBounds(layer.strokes);
    if (!layer.raster) return b;
    const r = layer.raster;
    const x0 = Math.max(0, r.x * W), y0 = Math.max(0, r.y * H), x1 = Math.min(W, (r.x + r.w) * W), y1 = Math.min(H, (r.y + r.h) * H);
    if (x1 <= x0 || y1 <= y0) return b;
    const u = b ? { x0: Math.min(x0, b.x), y0: Math.min(y0, b.y), x1: Math.max(x1, b.x + b.w), y1: Math.max(y1, b.y + b.h) } : { x0, y0, x1, y1 };
    return { x: u.x0, y: u.y0, w: u.x1 - u.x0, h: u.y1 - u.y0 };
  }
  function inkBounds(strokes) {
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
  // The dragged box in canvas pixels; a tap places the asset at its original size, centered there.
  function placementBox({ x0, y0, x1, y1 }) {
    let box = { x: Math.min(x0, x1) * W, y: Math.min(y0, y1) * H, w: Math.abs(x1 - x0) * W, h: Math.abs(y1 - y0) * H };
    if (box.w < 24 && box.h < 24) {
      const { w, h } = placing.bbox;
      box = { x: x0 * W - w / 2, y: y0 * H - h / 2, w, h };
    }
    box.x = Math.max(0, Math.min(W - box.w, box.x));
    box.y = Math.max(0, Math.min(H - box.h, box.y));
    return box;
  }
  // Fits the asset into the box (aspect ratio kept, centered), scaling line widths with it.
  function placedStrokes(asset, box) {
    const { bbox } = asset;
    const k = Math.min(box.w / bbox.w, box.h / bbox.h);
    const ox = box.x + (box.w - bbox.w * k) / 2;
    const oy = box.y + (box.h - bbox.h * k) / 2;
    const clamp = v => Math.max(0, Math.min(1, v));
    return asset.strokes.map(stroke => ({
      ...stroke,
      width: Math.max(1, Math.min(40, stroke.width * k)),
      points: stroke.points.map(p => ({ x: clamp((ox + (p.x * W - bbox.x) * k) / W), y: clamp((oy + (p.y * H - bbox.y) * k) / H), pressure: p.pressure }))
    }));
  }
  async function startPlacing(item, at = null, record = null) {
    try {
      const asset = record || await api(`/api/assets/${encodeURIComponent(item.id)}`);
      // A placed asset becomes one linked layer: its visible layers flattened bottom-up.
      const strokes = asset.layers.filter(layer => layer.visible).flatMap(layer => layer.strokes);
      const bbox = inkBounds(strokes);
      if (!bbox && asset.layers.some(layer => layer.raster)) throw new Error(`${asset.name} is painted pixels from your own tool: open it (Edit) to draw over it, or export it.`);
      if (!bbox) throw new Error('This asset has no visible ink to place.');
      if (layers.length >= MAX_LAYERS) throw new Error('A drawing can have 12 layers. Merge or delete one first.');
      placing = { id: asset.id, version: asset.version, name: asset.name, strokes, bbox };
      // It lands right away at a friendly size (where it was dropped, else center stage); then you drag it.
      const k = Math.min(W * 0.34 / bbox.w, H * 0.42 / bbox.h, 1.5);
      const w = bbox.w * k, h = bbox.h * k;
      const cx = at ? at.x : W / 2, cy = at ? at.y : H * 0.56;
      placeAsset({ x: Math.max(0, Math.min(W - w, cx - w / 2)), y: Math.max(0, Math.min(H - h, cy - h / 2)), w, h });
    } catch (error) {
      message('drawing-status', error.message, true);
    }
  }
  function placeAsset(box) {
    if (!placing) return;
    const placedAt = nextSeq(); // a placement is one step in the process
    const strokes = placedStrokes(placing, box).map(stroke => ({ ...stroke, seq: placedAt, ms: undefined }));
    if (layers.length >= MAX_LAYERS || allStrokes().length + strokes.length > MAX_STROKES || pointCount + countPoints(strokes) > MAX_POINTS) {
      message('drawing-status', 'Placing this asset would exceed the canvas limits.', true);
      return;
    }
    pushUndo();
    const layer = newLayer(placing.name.slice(0, 40), { strokes, asset: { asset_id: placing.id, version: placing.version } });
    layers.splice(layers.indexOf(activeLayer()) + 1, 0, layer);
    // The blank page's empty "Layer 1" has nothing to offer a composition; don't leave it lying around.
    const stray = layers.find(other => other !== layer && !other.asset && !other.strokes.length && /^Layer \d+$/.test(other.name));
    if (stray && layers.length === 2) layers.splice(layers.indexOf(stray), 1);
    activeId = layer.id;
    const name = placing.name;
    placing = null;
    setTool('move');
    recount();
    rebuildAll();
    renderSaveKind();
    flashTray(`\u25c6 ${name} is in. Drag it anywhere, pull the corner to resize, draw around it.`);
    logEvent('artist', 'Placed', `${name} v${layer.asset.version}`);
  }

  // ---------------------------------------------------------------- direct manipulation: grab what you made
  // Scenery from a starter (all kit strokes, or ink covering most of the canvas) isn't grabbed by a stray tap:
  // you grab what you drew or placed. Pick the scenery layer in Layers to move it on purpose.
  function isScenery(layer) {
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
    const candidates = [...layers].reverse().filter(layer => layer.visible && (layer.strokes.length || layer.raster));
    return candidates.find(layer => !isScenery(layer) && inkAt(layer, point))
      || candidates.find(layer => layer.id === activeId && inkAt(layer, point)) || null;
  }
  // Px radius of the resize handle, in canvas units, sized for a fingertip on screen.
  const handleRadius = () => 16 * W / canvas.getBoundingClientRect().width;
  function onHandle(layer, point) {
    const b = layerBounds(layer);
    return b && Math.hypot(point.x * W - (b.x + b.w), point.y * H - (b.y + b.h)) <= handleRadius() * 1.4;
  }
  function scaledStrokes(strokes, center, k) {
    const clamp = v => Math.max(0, Math.min(1, v));
    return strokes.map(stroke => ({
      ...stroke, width: Math.max(1, Math.min(40, stroke.width * k)),
      points: stroke.points.map(p => ({ ...p, x: clamp((center.x + (p.x * W - center.x) * k) / W), y: clamp((center.y + (p.y * H - center.y) * k) / H) }))
    }));
  }
  // Linked assets stay clean: new ink goes on a plain layer just above, never into the placed asset.
  function inkTarget() {
    const layer = activeLayer();
    if (!layer.asset) return layer;
    const at = layers.indexOf(layer);
    const above = layers[at + 1];
    if (above && !above.asset && above.visible) { activeId = above.id; }
    else if (layers.length < MAX_LAYERS) {
      const fresh = newLayer('Ink');
      layers.splice(at + 1, 0, fresh);
      activeId = fresh.id;
    } else return layer;
    renderLayersPanel();
    flashTray(`\u270e Your ink goes on "${activeLayer().name}", above ${layer.name}. Linked assets stay clean.`);
    return activeLayer();
  }
  function updateHud() {
    const hud = $('layer-hud');
    const layer = activeLayer();
    hud.hidden = canvasIsBlank();
    hud.textContent = `${tool === 'move' ? '\u2725' : '\u270e'} ${layer.asset ? '\u25c6 ' : ''}${layer.name}`;
    hud.classList.toggle('asset', !!layer.asset);
    renderOverlay();
  }
  $('layer-hud').addEventListener('click', () => {
    if (matchMedia('(max-width: 899px)').matches) setLayersOpen(true);
    else pulse('#layers-panel .layer.active');
  });

  // ---------------------------------------------------------------- home and the studio: draw an asset, save it, export it
  // Home is where work starts: + New asset, + New backdrop, and your assets (searchable four ways). The studio is one
  // asset at a time: drawn by you, helped by AI when you ask, saved (and embedded by Voyage), then exported.
  let autoMeta = null; // what AI wrote at the last save: { kind, signature, description, tags }
  const titleCase = text => text.replace(/(^|\s)\S/g, c => c.toUpperCase());
  let stepsKey = '';
  const esc = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  function setView(next) {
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
      if (!currentQuery && account) loadGallery(); // the latest first: no embedding
    }
    renderCrumbs();
  }
  // A clean canvas with these layers. Undo brings the previous one back.
  function freshCanvas(stack) {
    pushUndo();
    layers = stack;
    activeId = layers[layers.length - 1].id;
    pendingOrigin = null;
    editing = null;
    autoMeta = null;
    sparks.length = 0;
    keptSparks = [];
    $('flow-banner').hidden = true;
    journal = [];
    handStrokes = 0;
    savedHistory = [];
    tags = [];
    renderTagChips();
    $('title').value = '';
    $('description').value = '';
    recount();
    rebuildAll();
    renderOverlay();
    renderTray();
  }
  function newCanvas(kind) {
    if (revision !== savedRevision && hasInk() && !confirm('Start something new? This canvas isn\u2019t saved (Undo brings it back).')) return;
    freshCanvas([newLayer(kind === 'backdrop' ? 'Backdrop' : 'Layer 1')]);
    $('asset-type').value = kind === 'backdrop' ? 'environment' : 'prop';
    startersDismissed = false;
    savedRevision = revision; // a blank page has nothing to lose
    setTool('pen');
    setView('studio');
    renderSaveKind();
    renderStarters();
    message('drawing-status', ''); // the hint above the canvas says what to do; nothing else talks over the paper
  }
  $('new-asset').addEventListener('click', () => newCanvas('asset'));
  $('new-backdrop').addEventListener('click', () => newCanvas('backdrop'));
  $('go-home').addEventListener('click', () => setView('home'));
  document.querySelector('.topbar .brand').addEventListener('click', event => { event.preventDefault(); setView('home'); });
  function renderCrumbs() {
    const backdrop = $('asset-type').value === 'environment';
    document.body.classList.toggle('making-backdrop', backdrop);
    const named = $('title').value.trim();
    const here = editing?.kind === 'asset' ? `${backdrop ? '\u25a3' : '\u25c6'} ${named || 'Untitled'} \u00b7 v${editing.version}` : backdrop ? '\u25a3 New backdrop' : '\u25c6 New asset';
    $('crumb-trail').replaceChildren(el('b', 'crumb-here', here));
    renderSteps();
  }
  // The studio's three steps (draw, save, export): where you are, what's done, and the next tap. One line of plain
  // words under them says what to do right now.
  function renderSteps() {
    if (!document.body.classList.contains('view-studio')) return;
    const backdrop = $('asset-type').value === 'environment';
    const savedAsset = editing?.kind === 'asset' && revision === savedRevision;
    const name = $('title').value.trim() || (backdrop ? 'your backdrop' : 'your asset');
    const blank = canvasIsBlank();
    const hint = blank ? `Draw ${backdrop ? 'a place' : 'a character or prop'}, rough is fine. Stuck? <b>Spark</b> an idea or pin a side-by-side <b>Reference</b>. Painted elsewhere? <b>Bring in</b> a PSD.`
      : savedAsset ? `<b>${esc(name)}</b> is saved and searchable four ways. <b>Export</b> it to your animation software, or <b>Find similar</b>.`
        : `Need a pose or detail to look at? Side-by-side <b>Reference</b>. Rough lines? <b>Refine</b>. Happy? <b>Save</b> so Voyage embeds it four ways.`;
    const steps = [
      { label: 'Draw', state: savedAsset ? 'done' : 'now' },
      { label: 'Save', state: savedAsset ? 'done' : blank ? '' : 'next-up', run: !savedAsset && !blank ? () => $('save-form').requestSubmit() : null,
        tip: 'Save|AI names, describes, and tags it; Voyage embeds its picture and its words; MongoDB Atlas keeps every version.' },
      { label: 'Export', state: savedAsset ? 'next-up' : '', run: blank ? null : () => openExport(),
        tip: 'Export|SVG, PSD, OpenRaster, PNG, or a ZIP of all of them: named layers for Animate, Harmony, OpenToonz, Krita, Photoshop.' }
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
  // No name? One AI call names it, describes it, and tags it; the save then sends all three (no second call).
  async function nameIt() {
    if (offline) { message('drawing-status', 'Give it a name to keep it on this device.', true); $('title').focus(); return ''; }
    message('drawing-status', '\u2726 AI is naming it, describing it, and tagging it\u2026');
    try {
      const data = await postJSON('/api/describe', JSON.stringify({ title: '', description: $('description').value.trim(), layers: docLayers() }));
      if (!$('description').value.trim() && data.description) $('description').value = data.description;
      if (!tags.length) data.tags.forEach(addTag);
      const name = (data.name || titleCase(data.tags[0] || 'Untitled')).slice(0, 80);
      $('title').value = name;
      autoMeta = { signature: 'fresh', description: $('description').value.trim(), tags: [...tags] };
      return name;
    } catch (error) {
      message('drawing-status', `${error.message} Give it a name and save again.`, true);
      $('title').focus();
      return '';
    }
  }
  // What the art is, for "did it change since AI described it?": everything saved except the words about it.
  const artSignature = body => JSON.stringify([body.layers, body.type || null]);
  // ---------------------------------------------------------------- pictures become strokes (raster to vector, in the browser)
  // Luminance and a threshold (dark lines; edges if the picture has none), thinned to one-pixel centerlines
  // (Zhang-Suen, so a thick line is one stroke, not two outlines), traced into chains, and simplified
  // (Ramer-Douglas-Peucker). Each chain keeps the color and thickness it had. Nothing leaves the device.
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
    // Dark lines first (line art, outlines); a picture without any gets its edges instead (Sobel).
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
    const thick = clampTo(inkPixels / bonePixels, 1, 14); // average line thickness, in picture pixels
    // Trace the centerlines into chains: from line ends, then out of every junction, then closed loops. A junction
    // is where 3+ lines meet (3+ ink runs around the pixel; a diagonal step in a thin line is not one).
    const N = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]]; // clockwise ring
    const on = (x, y) => x >= 0 && y >= 0 && x < w && y < h && skeleton[y * w + x] === 1;
    const runs = i => { const x = i % w, y = (i - x) / w; let n = 0; for (let k = 0; k < 8; k++) if (!on(x + N[k][0], y + N[k][1]) && on(x + N[(k + 1) % 8][0], y + N[(k + 1) % 8][1])) n++; return n; };
    const kind = new Uint8Array(w * h); // 1 line, 2 end, 3 junction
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
        if (kind[i] === 3) break; // into a junction: this line ends here
        seen[i] = 1;
        let next = -1;
        // Touching a junction (not the one this line left from): step onto it and end there.
        for (const [dx, dy] of N) {
          const j = (y + dy) * w + x + dx;
          if (on(x + dx, y + dy) && kind[j] === 3 && j !== start && !(Math.abs(x + dx - sx) <= 1 && Math.abs(y + dy - sy) <= 1 && chain.length < 4)) { next = j; break; }
        }
        if (next >= 0) { i = next; continue; }
        for (const straight of [true, false]) { // prefer a side neighbor over a diagonal: no zig-zags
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
      if (chain.length > 8 && Math.abs(a[0] - b[0]) <= 1 && Math.abs(a[1] - b[1]) <= 1) chain.push(a); // a loop closes
      return chain;
    };
    const firstSteps = i => { const x = i % w, y = (i - x) / w; return N.map(([dx, dy]) => (y + dy) * w + x + dx).filter((j, k) => on(x + N[k][0], y + N[k][1]) && !seen[j] && kind[j] !== 3); };
    for (let i = 0; i < w * h; i++) if (kind[i] === 2 && !seen[i]) { seen[i] = 1; const [j] = firstSteps(i); chains.push(j === undefined ? [[i % w, (i - i % w) / w]] : walk(i, j)); }
    for (let i = 0; i < w * h; i++) if (kind[i] === 3) for (const j of firstSteps(i)) if (!seen[j]) chains.push(walk(i, j));
    for (let i = 0; i < w * h; i++) if (kind[i] === 1 && !seen[i]) { seen[i] = 1; const [j] = firstSteps(i); if (j !== undefined) chains.push(walk(i, j)); }
    // At each junction, the two chains that continue each other most straight become one stroke (a body through its
    // shoulders stays one line; the arms branch off).
    const heading = (chain, atEnd) => { const c = atEnd ? chain.slice().reverse() : chain; const a = c[0], b = c[Math.min(c.length - 1, 6)]; const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / d, (b[1] - a[1]) / d]; };
    const parts = chains.filter(chain => chain.length);
    const tip = (c, e) => e ? parts[c][parts[c].length - 1] : parts[c][0];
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
          const straight = -(ha[0] * hb[0] + ha[1] * hb[1]); // 1 = they continue each other exactly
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
    const follow = (c, e) => { // enter chain c at end e, keep going through partners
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
    parts.forEach((_, c) => { if (!used[c]) lines.push(follow(c, 0)); }); // rings of chains
    const loose = ([x, y]) => kind[y * w + x] === 2;
    lines = lines.filter(chain => chain.length >= 6 || (loose(chain[0]) && loose(chain[chain.length - 1]))) // dots (eyes) stay
      .map(chain => chain.length > 1 ? chain : [chain[0], chain[0]]);
    // Fit the picture into its box on the page (by default centered, 70% of the page at most), in canvas pixels.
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
        return { color, width: clampTo(Math.round(thick * fit * 10) / 10, 1, 24), seq: 0, ...flags,
          points: simplifyChain(chain, epsilon).map(([x, y]) => ({ x: r4((ox + x * fit) / W), y: r4((oy + y * fit) / H), pressure: 0.5 })) };
      }).sort((a, b) => b.points.length - a.points.length);
      if (countPoints(strokes) <= budget) break;
    }
    return strokes.slice(0, Math.min(600, MAX_STROKES - allStrokes().length));
  }
  // ---------------------------------------------------------------- bring in: the asset brain beside the artist's own tools
  // A PSD, an OpenRaster file, or a picture becomes an asset with every layer's pixels exactly as painted: named,
  // described, embedded four ways. Dropping the same file again makes its next version (what was drawn here stays on top).
  async function bringIn(fileList) {
    const files = [...fileList].filter(file => file.size);
    if (!files.length) return;
    if (offline) { flashTray(OFFLINE_NOTE, true); return; }
    const where = document.body.classList.contains('view-studio') ? 'drawing-status' : 'library-status';
    const blankStudio = where === 'drawing-status' && canvasIsBlank();
    const done = [];
    for (const [i, file] of files.entries()) {
      message(where, `\u2912 Bringing in ${file.name}${files.length > 1 ? ` (${i + 1} of ${files.length})` : ''}: every layer, exactly as painted. AI names and tags it; Voyage embeds it four ways\u2026`);
      try {
        const result = await api('/api/import', { method: 'POST', body: file,
          headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) } });
        done.push({ file, ...result });
      } catch (error) {
        message(where, `${file.name}: ${error.message}`, true);
        if (files.length === 1) return;
      }
    }
    if (!done.length) return;
    await loadGallery(currentQuery).catch(() => {}); // first, so the gallery's own status line can't talk over the result
    const { file, status, asset, imported } = done[done.length - 1];
    const what = status === 'unchanged' ? `\u2713 ${asset.name} already matches ${file.name}: nothing changed, so no new version.`
      : status === 'version' ? `\u2713 ${file.name} \u2192 ${asset.name} v${asset.version}: ${plural(imported.layers, 'layer')} updated${imported.kept ? `, your ${plural(imported.kept, 'layer')} drawn here kept on top` : ''}. Every version is kept.`
        : `\u2713 ${file.name} \u2192 \u25c6 ${asset.name}: ${plural(imported.layers, 'layer')} exactly as painted${imported.file_layers > imported.layers ? ` (from ${imported.file_layers})` : ''}, named, tagged, and searchable four ways.`;
    const more = done.length > 1 ? ` Brought in ${plural(done.length, 'file')}.` : '';
    message(where, what + more, false, [
      { label: '\u270f\ufe0f Draw over it', tip: 'Open it on the canvas|Draw over it, ask for a spark, a reference, or a moment. Saving makes a new version.', run: () => openAsset(asset.id) },
      { label: '\u25c6 Its page', run: () => openAssetPage(asset) },
      { label: '\u2913 Export', run: () => openExport(asset) }]);
    // Dropped on an empty canvas: it opens right there, ready to draw over.
    if (blankStudio && done.length === 1 && status !== 'unchanged') await openAsset(asset.id);
  }
  $('import-open').addEventListener('click', () => $('import-file').click());
  $('bring-in').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', () => {
    const files = [...$('import-file').files];
    $('import-file').value = '';
    bringIn(files);
  });
  // Drop a file anywhere: the whole window says it's welcome.
  let dragDepth = 0;
  const carriesFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
  addEventListener('dragenter', event => {
    if (!carriesFiles(event) || offline || document.querySelector('dialog[open]')) return;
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
  // ---------------------------------------------------------------- Find similar: the drawing is the query
  function showLibrary() {
    setView('home');
    document.querySelector('.library').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  // An asset's own four vectors, or the drawing on the canvas, become the query: seen from every perspective.
  async function findSimilar(item = null) {
    const asset = item || (editing?.kind === 'asset' && revision === savedRevision ? { id: editing.id, name: $('title').value.trim() } : null);
    if (!asset && !hasInk()) {
      flashTray('Draw something first: your drawing becomes the search.', true);
      return;
    }
    showLibrary();
    $('query').value = '';
    currentQuery = '';
    if (asset) await searchPerspectives(null, asset.name, `/api/assets/${encodeURIComponent(asset.id)}/similar`);
    else await searchPerspectives({ layers: docLayers() }, 'your drawing');
  }

  const startRefineFlow = () => openRefinePick();
  async function refineAsset(item) {
    await openAsset(item.id);
    if (editing?.kind === 'asset' && editing.id === item.id) $('refine-now').click();
  }
  // Drag an asset card's picture onto the canvas: it lands where you drop it (desktop).
  $('canvas-frame').addEventListener('dragover', event => {
    if (!event.dataTransfer.types.includes('application/x-inkling-asset')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    $('canvas-frame').classList.add('drop-ok');
  });
  $('canvas-frame').addEventListener('dragleave', () => $('canvas-frame').classList.remove('drop-ok'));
  $('canvas-frame').addEventListener('drop', event => {
    $('canvas-frame').classList.remove('drop-ok');
    const raw = event.dataTransfer.getData('application/x-inkling-asset');
    if (!raw) return;
    event.preventDefault();
    const at = normPoint(event);
    startPlacing(JSON.parse(raw), { x: at.x * W, y: at.y * H });
  });

  function trayButton(label, title, handler) {
    const button = document.createElement('button');
    button.type = 'button';
    button.innerHTML = label;
    button.dataset.tip = title;
    button.addEventListener('click', handler);
    return button;
  }
  // Each AI tool shows its own state: a breathing dot while it works, a green one while a result waits for you.
  const KIND_TOOL = { sketch: 'spark-now', reference: 'reference-now', moment: 'moment-now', refine: 'refine-now' };
  function syncAiTools() {
    for (const [kind, id] of Object.entries(KIND_TOOL)) {
      const mine = sparks.filter(spark => spark.kind === kind);
      if (kind !== 'sketch' || mine.length) $(id).classList.toggle('working', mine.some(spark => spark.status === 'pending'));
      $(id).classList.toggle('ready', mine.some(spark => spark.status === 'ready'));
    }
  }
  function renderTray() {
    syncAiTools();
    renderStarters();
    const ready = activeSpark();
    if (trayTimer && !ready) return; // a hint is showing; a ready spark replaces it
    clearTimeout(trayTimer);
    trayTimer = null;
    const tray = $('spark-tray');
    tray.replaceChildren();
    tray.classList.remove('error');
    const pending = pendingCount();
    if (!ready && !pending && tool === 'place' && placing) {
      // Stays up for as long as placement mode does, however long the artist takes.
      tray.hidden = false;
      tray.textContent = `\u25c6 Drag a box where "${placing.name}" goes, or tap to drop it at full size. Esc cancels.`;
      return;
    }
    if (!ready && !pending) {
      tray.hidden = true;
      return;
    }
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
        reference: ['Add as a layer', 'Add as a layer \u00b7 Enter|Its own layer beside your work, in your ink. Trace it, move it, or delete it.'],
        moment: ['Keep backdrop', 'Keep backdrop \u00b7 Enter|The backdrop, traced into lines on its own bottom layer. Your drawing is untouched; the color picture is kept with the asset.']
      }[ready.kind];
      tray.append(
        note,
        trayButton(`${keep[0]} <kbd>\u23ce</kbd>`, keep[1], acceptSpark),
        ...(ready.kind === 'moment' ? [trayButton('\u2913 PNG', 'Color picture|Download the full-color moment.', () => downloadPicture(ready.result.image, `${$('title').value.trim() || 'Inkling'} ${ready.prompt}`))] : []),
        ...(ready.kind !== 'sketch' ? [compareButton()] : []),
        trayButton('\u21bb', 'Another try|Same request, a new attempt.', retrySpark),
        trayButton('Skip <kbd>Esc</kbd>', 'Skip \u00b7 Esc|Your drawing stays exactly as it was.', dismissSpark)
      );
      const queued = sparks.filter(spark => spark.status === 'ready').length - 1;
      if (queued > 0 || pending) {
        const more = document.createElement('span');
        more.className = 'tray-more';
        more.textContent = [queued > 0 ? `+${queued} ready` : '', pending ? `${pending} working` : ''].filter(Boolean).join(' \u00b7 ');
        tray.append(more);
      }
    } else {
      const note = document.createElement('span');
      note.className = 'tray-note pending';
      const working = sparks.find(spark => spark.status === 'pending');
      const one = pending === 1 && {
        refine: working.prompt === QUICK_REFINE ? '\u2726 Refining your lines\u2026 keep drawing' : `\u2726 Refining: \u201c${working.label}\u201d\u2026 keep drawing`,
        sketch: `\u2726 Sketching \u201c${working.prompt}\u201d in blue pencil\u2026 keep drawing`,
        reference: `\u270b Drawing \u201c${working.prompt}\u201d in your style\u2026 keep drawing`,
        moment: `\ud83c\udfac Building the moment: \u201c${working.prompt}\u201d\u2026 keep drawing`
      }[working.kind];
      note.textContent = one || `\u2726 AI is on it${pending > 1 ? ` (${pending})` : ''}\u2026 keep drawing`;
      tray.append(note);
    }
  }
  // Hold to compare: while pressed, every preview steps aside and the untouched drawing shows.
  function compareButton() {
    const button = trayButton('\ud83d\udc41 <span class="long">Hold to compare</span><span class="short">Peek</span>', 'Hold to compare|Press and hold to see your drawing without this preview.', () => {});
    const peek = on => { peeking = on; button.classList.toggle('held', on); renderOverlay(); };
    button.addEventListener('pointerdown', event => { event.preventDefault(); button.setPointerCapture?.(event.pointerId); peek(true); });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(type, () => peek(false));
    button.addEventListener('keydown', event => { if (event.key === ' ' && !event.repeat) { event.preventDefault(); peek(true); } });
    button.addEventListener('keyup', event => { if (event.key === ' ') peek(false); });
    return button;
  }
  function undoable(text) {
    message('drawing-status', text, false, [{ label: '\u21b6 Undo', tip: 'Undo \u00b7 Cmd/Ctrl+Z', run: () => { undo(); message('drawing-status', 'Undone.'); } }]);
  }
  function flashTray(text, error = false) {
    clearTimeout(trayTimer);
    const tray = $('spark-tray');
    tray.hidden = false;
    tray.classList.toggle('error', error);
    tray.textContent = text;
    trayTimer = setTimeout(() => { trayTimer = null; renderTray(); }, error ? 5000 : 2600);
  }

  // Cmd/Ctrl+S saves from anywhere in the studio, even mid-word in the name field: no scrolling to a form.
  document.addEventListener('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's' || event.shiftKey) return;
    if (!document.body.classList.contains('view-studio') || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    if (offline || !hasInk()) { flashTray(offline ? 'Kept on this device. It saves to your library when you\u2019re back online.' : 'Draw something first, then \u2318S saves it.', !offline); return; }
    flashTray('Saving\u2026 keep drawing.');
    $('save-form').requestSubmit();
  });
  document.addEventListener('keydown', event => {
    if (isTyping(event.target) || document.querySelector('dialog[open]')) return; // sheets handle their own keys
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
      document.querySelectorAll('.ink-dot')[Number(event.key) - 1]?.click();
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
    } else if (event.key === 'Enter' && activeSpark() && !event.target.closest?.('button, a, [role="button"]')) {
      // Focused controls (Dismiss, Save, library cards) keep their own Enter behavior.
      event.preventDefault();
      acceptSpark();
    } else if (event.key === 'Escape') {
      if (document.body.classList.contains('focus-mode') && !activeSpark() && tool !== 'place') setFocus(false);
      else if ($('layers-panel').classList.contains('open')) setLayersOpen(false);
      else if (tool === 'place') { setTool(drawTool); flashTray('Placement cancelled.'); }
      else if (activeSpark()) dismissSpark();
    }
  });

  // ---------------------------------------------------------------- tags
  function renderTagChips() {
    $('tag-chips').replaceChildren(...tags.map(tag => {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = tag;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '\u00d7';
      remove.setAttribute('aria-label', `Remove tag ${tag}`);
      remove.addEventListener('click', () => { tags = tags.filter(item => item !== tag); revision++; renderTagChips(); });
      chip.append(remove);
      return chip;
    }));
  }
  function addTag(raw) {
    const tag = raw.toLowerCase().split(/\s+/).filter(Boolean).join(' ');
    if (!tag || tags.includes(tag)) return true;
    if (!TAG_PATTERN.test(tag)) {
      message('drawing-status', 'Tags are up to 30 letters, numbers, spaces, or hyphens.', true);
      return false;
    }
    if (tags.length >= 12) {
      message('drawing-status', 'A drawing can have up to 12 tags.', true);
      return false;
    }
    tags.push(tag);
    revision++;
    renderTagChips();
    return true;
  }
  $('tag-input').addEventListener('keydown', event => {
    const input = event.target;
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      if (addTag(input.value)) input.value = '';
    } else if (event.key === 'Backspace' && !input.value && tags.length) {
      tags.pop();
      revision++;
      renderTagChips();
    }
  });
  $('tag-input').addEventListener('blur', event => { if (event.target.value.trim() && addTag(event.target.value)) event.target.value = ''; });
  $('suggest-tags').addEventListener('click', async () => {
    if (!hasInk()) {
      message('drawing-status', 'Draw something on a visible layer first, then AI can describe it.', true);
      return;
    }
    const button = $('suggest-tags');
    button.disabled = true;
    button.textContent = '\u2726 Writing\u2026';
    try {
      const body = JSON.stringify({ title: $('title').value.trim().slice(0, 120), description: $('description').value.trim(), layers: docLayers() });
      const data = await postJSON('/api/describe', body);
      if (!$('description').value.trim() && data.description) { $('description').value = data.description; revision++; }
      data.tags.forEach(addTag);
      message('drawing-status', 'AI wrote a description and tags from your drawing. Change anything; it\u2019s how you\u2019ll find it.');
    } catch (error) {
      message('drawing-status', error.message, true);
    } finally {
      button.disabled = false;
      button.textContent = '\u2726 Write them';
    }
  });

  // ---------------------------------------------------------------- save kinds: asset / idea
  const TYPE_LABELS = { character: 'Character', prop: 'Prop', environment: 'Backdrop', fx: 'Effect', other: 'Other' };
  const typeLabel = type => TYPE_LABELS[type] || type;
  let editing = null; // the saved asset this canvas came from: { kind: 'asset', id, version }

  function renderSaveKind() {
    const updating = !!editing;
    $('save-label').textContent = updating ? `Save as v${editing.version + 1}` : 'Save asset';
    $('save-new').hidden = !updating;
    $('save-heading').textContent = updating ? `Save ${$('title').value.trim() || 'it'} as v${editing.version + 1}` : 'Save to your library';
    const placed = layers.filter(layer => layer.asset);
    $('placed-note').hidden = !placed.length;
    $('placed-note').textContent = placed.length
      ? `\u25c6 Placed here: ${placed.map(layer => `${layer.name} v${layer.asset.version}`).join(', ')}. Saved as an asset, they become plain strokes in it.` : '';
    renderCrumbs();
  }
  $('asset-type').addEventListener('change', renderCrumbs);
  // A field that needs attention can't hide inside a closed panel.
  $('save-form').addEventListener('invalid', () => { $('save-card').open = true; }, true);
  $('save-new').addEventListener('click', () => {
    editing = null;
    renderSaveKind();
    $('save-form').requestSubmit();
  });

  function savePayload(name) {
    const base = { description: $('description').value.trim(), tags };
    const updating = !!editing;
    const history = pendingEvents();
    // An asset is self-contained: assets placed into it become its own strokes (the AI/kit marks travel with them).
    const flattened = layers.filter(layer => layer.asset);
    if (flattened.length) history.push({ at: new Date().toISOString(), by: 'artist', action: 'Flattened',
      detail: flattened.map(layer => `${layer.name} v${layer.asset.version}`).join(', ').slice(0, 240) });
    return { path: updating ? `/api/assets/${editing.id}` : '/api/assets', method: updating ? 'PUT' : 'POST', history,
      body: { name, type: $('asset-type').value, layers: docLayers().map(({ asset, ...layer }) => layer), ...base, history,
        ...(keptSparks.length ? { sparks: [...new Set(keptSparks)].slice(-24) } : {}),
        ...(pendingOrigin && !updating ? { origin: pendingOrigin } : {}) } };
  }

  // Before a *new* asset is saved, check the library for one that already looks like it.
  let skipDuplicateCheck = false;
  async function duplicateCheck() {
    if (skipDuplicateCheck) { skipDuplicateCheck = false; return false; }
    message('drawing-status', 'Checking your library for look-alikes...');
    let matches;
    try {
      matches = (await postJSON('/api/assets/similar', JSON.stringify({ layers: docLayers() }))).items;
    } catch {
      return false; // the check is a courtesy; never block a save on it
    }
    if (!matches.length) return false;
    const match = matches[0];
    message('drawing-status', `This looks like "${match.name}" (v${match.version}) already in your library. Same thing?`, false, [
      { label: `Yes: save as v${match.version + 1} of ${match.name}`,
        tip: `New version|Saves this drawing as v${match.version + 1} of "${match.name}". Every earlier version is kept.`,
        run: () => {
          editing = { kind: 'asset', id: match.id, version: match.version };
          $('title').value = match.name;
          $('asset-type').value = match.type;
          renderSaveKind();
          skipDuplicateCheck = true;
          $('save-form').requestSubmit();
        } },
      { label: 'No, it\'s new', run: () => { skipDuplicateCheck = true; $('save-form').requestSubmit(); } },
      { label: `\u25c6 Open ${match.name}`, run: () => openAssetPage(match) }
    ]);
    return true;
  }

  $('save-form').addEventListener('submit', saveCanvas);
  async function saveCanvas(event) {
    event.preventDefault();
    if (!hasInk() || busy()) {
      message('drawing-status', 'Draw something on a visible layer before saving.', true);
      return;
    }
    if ($('tag-input').value.trim() && addTag($('tag-input').value)) $('tag-input').value = '';
    let name = $('title').value.trim();
    if (!name) {
      // No name? AI names it, with its description and tags, in the same call.
      name = await nameIt();
      if (!name) return;
      $('title').value = name;
    }
    const request = savePayload(name);
    // AI wrote the description and tags of the last save, and the art changed since: write them again.
    const signature = artSignature(request.body);
    if (autoMeta && autoMeta.signature !== 'fresh' && signature !== autoMeta.signature && request.body.description === autoMeta.description
      && request.body.tags.join('|') === autoMeta.tags.join('|')) {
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
    skipDuplicateCheck = false;
    const savingRevision = revision;
    const auto = !request.body.tags.length || !request.body.description;
    message('drawing-status', `Saving.${auto ? ' AI describes and tags it;' : ''} Voyage embeds it four ways (whole, look, meaning, tags) into Atlas...`);
    try {
      const saved = await api(request.path, { method: request.method, headers: { 'Content-Type': 'application/json' }, body: payload });
      savedRevision = savingRevision;
      if (saved.sparks_linked || request.body.sparks) keptSparks = [];
      if (request.history) {
        // This save's events are now part of the stored trail.
        savedHistory = [...(request.method === 'PUT' ? savedHistory : []), ...request.history,
          { at: new Date().toISOString(), by: 'studio', action: 'Saved', detail: `v${saved.version}` }];
        journal = [];
        handStrokes = 0;
        pendingOrigin = null;
      }
      $('save').classList.remove('saved');
      void $('save').offsetWidth;
      $('save').classList.add('saved');
      if (saved.tags_status === 'auto' && revision === savingRevision) {
        tags = [...saved.tags];
        renderTagChips();
        if (saved.description && (!$('description').value.trim() || $('description').value.trim() === autoMeta?.description)) $('description').value = saved.description;
      }
      // Remember what AI wrote, so a later change to the art can have it rewritten (what the artist typed is never touched).
      autoMeta = saved.tags_status === 'auto' ? { signature, description: $('description').value.trim(), tags: [...tags] }
        : saved.tags_status === 'provided' && autoMeta && $('description').value.trim() === autoMeta.description ? { ...autoMeta, signature } : null;
      const note = saved.tags_status === 'auto' ? ` AI described it${saved.description ? `: \u201c${saved.description}\u201d` : ''} \u00b7 #${(saved.tags || []).slice(0, 5).join(' #')}.`
        : saved.tags_status === 'unavailable' ? ' AI couldn\u2019t describe it this time; add words in Description & tags.' : '';
      {
        editing = { kind: 'asset', id: saved.id, version: saved.version };
        const savedItem = { ...saved, type: saved.type || $('asset-type').value };
        message('drawing-status', `\u2713 Saved ${savedItem.type === 'environment' ? '\u25a3' : '\u25c6'} ${saved.name} v${saved.version}, searchable four ways.${note} Next:`, false, [
          { label: '\u2913 Export', tip: 'Export|SVG, PSD, OpenRaster, PNG, or all of them in a ZIP: named layers for your animation software.', run: () => openExport() },
          { label: '\u25ce Find similar', tip: 'Find similar|Its own vectors are the query: what looks like it, what means the same, what\u2019s tagged alike. No new embedding.', run: () => findSimilar(savedItem) },
          { label: '\u25c6 Its page', tip: 'Its page|Versions, sparks, variations, and its look-alikes from four perspectives.', run: () => openAssetPage(savedItem) },
          { label: '+ New asset', run: () => newCanvas('asset') }
        ]);
      }
      renderSaveKind();
      await loadGallery(currentQuery);
    } catch (error) {
      message('drawing-status', `${error.message} Your work is still on the canvas.`, true);
    } finally {
      $('save').disabled = false;
    }
  }

  // ---------------------------------------------------------------- opening saved work
  async function openRecord(path, apply) {
    if (revision !== savedRevision && !confirm('Replace your current canvas? Unsaved changes will be lost.')) return;
    const loadingRevision = revision;
    try {
      const record = await api(path);
      if (revision !== loadingRevision) {
        message('drawing-status', 'You changed the canvas while loading. Open it again to replace it.', true);
        return;
      }
      layers = record.layers.map(layer => newLayer(layer.name, {
        visible: layer.visible, opacity: layer.opacity, strokes: layer.strokes, asset: layer.asset || null, raster: layer.raster || null }));
      resyncSeq();
      journal = [];
      handStrokes = 0;
      savedHistory = record.history || [];
      pendingOrigin = null;
      activeId = ([...layers].reverse().find(layer => layer.visible) || layers[layers.length - 1]).id; // the top layer you can see
      undoStack.length = 0;
      redoStack.length = 0;
      opacityBefore = null;
      sparks.length = 0;
      keptSparks = [];
      $('flow-banner').hidden = true;
      setTool(drawTool);
      $('description').value = record.description || '';
      tags = [...(record.tags || [])];
      renderTagChips();
      const note = apply(record);
      revision++;
      savedRevision = revision;
      recount();
      rebuildAll();
      renderOverlay();
      renderTray();
      autoMeta = null;
      setView('studio');
      renderSaveKind();
      message('drawing-status', note);
    } catch (error) {
      message('drawing-status', error.message, true);
    }
  }
  const openAsset = id => openRecord(`/api/assets/${encodeURIComponent(id)}`, record => {
    editing = { kind: 'asset', id: record.id, version: record.version };
    $('title').value = record.name;
    $('asset-type').value = record.type;
    return `Editing asset "${record.name}" v${record.version}. Saving makes v${record.version + 1}; every version is kept (and exportable).`;
  });

  // ---------------------------------------------------------------- the library: your assets, searchable four ways
  // Every asset is embedded by Voyage AI four ways when it's saved: the whole of it (picture and words, together),
  // how it looks (the picture alone), what it means (its name, type, and description), and how it's tagged. A
  // search embeds the query once (words, a sketch, a picture, or a mix) and ranks by each view; "Blended" fuses
  // the four rankings, so what several perspectives agree on rises.
  const LENSES = [
    { id: 'blend', icon: '\u2726', short: 'Blend', name: 'Blended', tip: 'Blended|The four views fused by rank (reciprocal rank fusion): what several perspectives agree on rises to the top.' },
    { id: 'whole', icon: '\u25d0', short: 'Whole', name: 'Whole', tip: 'Whole|Picture and words embedded together by Voyage, as one interleaved input: the asset as a whole.' },
    { id: 'look', icon: '\u25cb', short: 'Look', name: 'Looks like', tip: 'Looks like|The picture alone: shape, line, color, composition. A sketch finds look-alikes here.' },
    { id: 'meaning', icon: '\u2261', short: 'Meaning', name: 'Means', tip: 'Means|The words alone: its name, type, and description. Find a fox by \u201ca sly woodland animal\u201d, or by a doodle of one.' },
    { id: 'tags', icon: '#', short: 'Tags', name: 'Tagged', tip: 'Tagged|Its tags alone: the shortest summary of what it is.' }
  ];
  const lensOf = id => LENSES.find(lens => lens.id === id);
  function resetLibrarySearch(load = true) {
    $('query').value = '';
    currentQuery = '';
    found = null;
    renderLenses();
    if (load) loadGallery();
  }
  // Searches that show off meaning, not keywords: none of these words need to be in a name or a tag.
  const SEARCH_HINTS = ['a spaceship', 'a cute animal', 'somewhere sunny', 'something that flies'];
  function renderSearchHints() {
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

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  function thumbButton(item, label, onOpen) {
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
  function actionButton(label, className, tip, run) {
    const button = el('button', `mini ${className}`, label);
    button.type = 'button';
    if (tip) button.dataset.tip = tip;
    button.addEventListener('click', run);
    return button;
  }
  // Visual similarity meter + exact numeric score (shown on single-view hits and as top match on blended hits).
  function scoreMeter(score, label = 'similarity', rrf = null) {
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
  // Where a hit ranked AND scored in each view: "Whole #1 · 0.91".
  function rankBadges(item) {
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
  // Clean confirmation modal (replaces native confirm() for delete / clear actions).
  let confirmResolver = null;
  function confirmAction({ title, body, okLabel = 'Delete', danger = true }) {
    $('cf-title').textContent = title;
    $('cf-body').textContent = body;
    $('cf-ok').textContent = okLabel;
    $('cf-ok').className = danger ? 'pill danger' : 'pill primary';
    $('confirm-sheet').showModal();
    return new Promise(resolve => { confirmResolver = resolve; });
  }
  $('cf-cancel').addEventListener('click', () => { $('confirm-sheet').close(); confirmResolver?.(false); confirmResolver = null; });
  $('cf-ok').addEventListener('click', () => { $('confirm-sheet').close(); confirmResolver?.(true); confirmResolver = null; });
  $('confirm-sheet').addEventListener('cancel', () => { confirmResolver?.(false); confirmResolver = null; });
  $('confirm-sheet').addEventListener('click', e => { if (e.target === $('confirm-sheet')) { $('confirm-sheet').close(); confirmResolver?.(false); confirmResolver = null; } });

  // Library selection & organize state
  let selecting = false;
  const selectedIds = new Set();
  let lastSelectedIndex = -1;
  let visibleItems = [];
  let assetTypeFilter = '';
  let librarySort = 'recent';

  function syncBulkBar() {
    $('select-toggle').setAttribute('aria-pressed', String(selecting));
    $('select-toggle').innerHTML = selecting
      ? 'Done'
      : '<svg class="btn-svg" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="M8.5 12l2.5 2.5L16 9.5"/></svg> Select';
    $('bulk-bar').hidden = !selecting;
    $('results').classList.toggle('selecting', selecting);
    if (!selecting) return;
    const count = selectedIds.size;
    $('bulk-count').textContent = `${count} selected`;
    $('bulk-delete').disabled = count === 0;
    $('bulk-delete').textContent = count ? `Delete (${count})` : 'Delete selected';
    $('bulk-all').textContent = visibleItems.length && visibleItems.every(i => selectedIds.has(i.id)) ? 'Deselect all' : 'Select all';
  }
  function toggleSelectItem(id, shiftKey = false) {
    if (!selecting) selecting = true;
    const idx = visibleItems.findIndex(i => i.id === id);
    if (shiftKey && lastSelectedIndex >= 0 && idx >= 0) {
      const lo = Math.min(lastSelectedIndex, idx);
      const hi = Math.max(lastSelectedIndex, idx);
      for (let i = lo; i <= hi; i++) selectedIds.add(visibleItems[i].id);
    } else {
      if (selectedIds.has(id)) selectedIds.delete(id);
      else selectedIds.add(id);
    }
    if (idx >= 0) lastSelectedIndex = idx;
    document.querySelectorAll('.asset-card').forEach(card => {
      const on = selectedIds.has(card.dataset.id);
      card.classList.toggle('is-selected', on);
      const box = card.querySelector('.card-check');
      if (box) box.setAttribute('aria-checked', String(on));
    });
    syncBulkBar();
  }
  async function deleteSingleAsset(item) {
    const ok = await confirmAction({
      title: `Delete "${item.name}"?`,
      body: `This permanently removes "${item.name}" and all ${plural(item.version || 1, 'saved version')} from your library.`,
      okLabel: 'Delete asset',
    });
    if (!ok) return false;
    try {
      await api(`/api/assets/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      selectedIds.delete(item.id);
      if (editing?.id === item.id) { editing = null; renderSaveKind(); }
      if (account?.library) { account.library.assets = Math.max(0, (account.library.assets || 1) - 1); renderAccount(); }
      await loadGallery(currentQuery);
      message('library-status', `Deleted "${item.name}".`);
      return true;
    } catch (error) {
      message('library-status', error.message, true);
      return false;
    }
  }
  $('select-toggle').addEventListener('click', () => {
    selecting = !selecting;
    if (!selecting) selectedIds.clear();
    syncBulkBar();
  });
  $('bulk-done').addEventListener('click', () => { selecting = false; selectedIds.clear(); syncBulkBar(); });
  $('bulk-all').addEventListener('click', () => {
    const allOn = visibleItems.length && visibleItems.every(i => selectedIds.has(i.id));
    if (allOn) selectedIds.clear();
    else visibleItems.forEach(i => selectedIds.add(i.id));
    document.querySelectorAll('.asset-card').forEach(card => {
      const on = selectedIds.has(card.dataset.id);
      card.classList.toggle('is-selected', on);
      const box = card.querySelector('.card-check');
      if (box) box.setAttribute('aria-checked', String(on));
    });
    syncBulkBar();
  });
  $('bulk-apply').addEventListener('click', async () => {
    const ids = [...selectedIds];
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
      await loadGallery(currentQuery);
      message('library-status', `Updated ${plural(res.updated, 'asset')}.`);
    } catch (error) {
      message('library-status', error.message, true);
    } finally {
      $('bulk-apply').disabled = false;
    }
  });
  $('bulk-delete').addEventListener('click', async () => {
    const ids = [...selectedIds];
    if (!ids.length) return;
    const ok = await confirmAction({
      title: `Delete ${plural(ids.length, 'selected asset')}?`,
      body: 'Their saved versions and sparks will be permanently removed from your library.',
      okLabel: `Delete ${ids.length}`,
    });
    if (!ok) return;
    try {
      const res = await postJSON('/api/assets/bulk-delete', JSON.stringify({ ids }));
      selectedIds.clear();
      if (account && res.library) { account.library = res.library; renderAccount(); }
      await loadGallery(currentQuery);
      syncBulkBar();
      message('library-status', `Deleted ${plural(res.deleted, 'asset')}.`);
    } catch (error) {
      message('library-status', error.message, true);
    }
  });
  $('clear-library').addEventListener('click', async () => {
    const count = account?.library?.assets || visibleItems.length;
    const ok = await confirmAction({
      title: 'Clear your entire library?',
      body: `This deletes all ${count ? `${count} ` : ''}assets, saved versions, and sparks from your account. You can import pre-baked starter assets anytime.`,
      okLabel: 'Clear library',
    });
    if (!ok) return;
    try {
      const res = await api('/api/library', { method: 'DELETE' });
      selectedIds.clear();
      selecting = false;
      found = null;
      lastSearch = null;
      if (account && res.library) { account.library = res.library; renderAccount(); }
      renderLenses();
      await loadGallery('');
      syncBulkBar();
      message('library-status', 'Library cleared. Import pre-baked starter assets or draw something new anytime.');
    } catch (error) {
      message('library-status', error.message, true);
    }
  });

  function assetCard(item) {
    const card = el('div', `card asset-card${selectedIds.has(item.id) ? ' is-selected' : ''}`);
    card.dataset.id = item.id;
    const check = el('button', 'card-check');
    check.type = 'button';
    check.setAttribute('role', 'checkbox');
    check.setAttribute('aria-checked', String(selectedIds.has(item.id)));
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
      actionButton('Export', 'primary-mini', 'Export|SVG, PSD, OpenRaster, PNG, or a ZIP of all of them.', () => openExport(item)),
      actionButton('Similar', '', 'Similar|Its own four vectors are the query: no new embedding.', () => findSimilar(item)),
      actionButton('Open', '', 'Open|Its page: description, tags, organize, look-alikes, family, and versions.', () => openAssetPage(item)),
      delBtn);
    const thumb = thumbButton(item, `Open ${item.name}`, event => (selecting ? toggleSelectItem(item.id, event.shiftKey) : openAssetPage(item)));
    thumb.append(check);
    thumb.draggable = true;
    thumb.addEventListener('dragstart', event => {
      event.dataTransfer.setData('application/x-inkling-asset', JSON.stringify({ id: item.id, name: item.name }));
      event.dataTransfer.effectAllowed = 'copy';
    });
    card.append(thumb, text, actions);
    return card;
  }
  function sortItems(items) {
    if (found || librarySort === 'recent') return items;
    const copy = items.slice();
    if (librarySort === 'name') copy.sort((a, b) => a.name.localeCompare(b.name));
    else if (librarySort === 'hand') copy.sort((a, b) => (b.stats?.hand_share ?? 1) - (a.stats?.hand_share ?? 1));
    else if (librarySort === 'versions') copy.sort((a, b) => (b.version || 1) - (a.version || 1));
    return copy;
  }
  function renderResults(items, { query = '', filterText = '', status = null } = {}) {
    const ordered = sortItems(items);
    visibleItems = ordered;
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
        startNew.addEventListener('click', () => newCanvas('asset'));
        row.append(browseCat, startNew);
        box.append(row);
      }
      cards.push(box);
    }
    $('results').replaceChildren(...cards);
    syncBulkBar();
    message('library-status', status ?? `${ordered.length} asset${ordered.length === 1 ? '' : 's'}${filterText}. Search by words, a sketch, or a picture.`);
  }
  // The receipt under results: what it cost, and how long it took. Search, demystified.
  function timingNote(timing) {
    if (!timing) return '';
    if ('searches' in timing) {
      return timing.embeddings ? ` 1 Voyage embedding (${timing.embed_ms} ms) \u00b7 ${timing.searches} Atlas vector searches (${timing.search_ms} ms).`
        : ` No new embedding: its own vectors \u00b7 ${timing.searches} Atlas vector searches (${timing.search_ms} ms).`;
    }
    return ` ${timing.embeddings} Voyage embedding${timing.embeddings === 1 ? '' : 's'} + Atlas, ${timing.ms} ms.`;
  }
  // One perspective's hits: the blend, or a single view.
  const lensItems = (data, lens) => (lens === 'blend' ? data.blend : data.views[lens] || []);
  function lensBar(data, current, pick) {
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
  // Search by how things were made: art math is stored on every asset in Atlas and used as vector filters.
  let handOnly = false;
  let assetColor = '';
  let found = null; // the perspectives on screen: { data, label, lens }
  const COLOR_CHIPS = { red: '#dc2626', orange: '#f97316', yellow: '#eab308', green: '#16a34a', blue: '#2563eb', purple: '#7c3aed', pink: '#ec4899', brown: '#92400e' };
  function renderAssetFilters() {
    const hand = el('button', 'filter-chip', 'Mostly by hand');
    hand.type = 'button';
    hand.setAttribute('aria-pressed', String(handOnly));
    hand.dataset.tip = 'Mostly by hand|At least 80% of the visible strokes were drawn by a person (not AI, not a starter kit).';
    hand.addEventListener('click', () => { handOnly = !handOnly; renderAssetFilters(); rerunSearch(); });
    const dots = Object.entries(COLOR_CHIPS).map(([name, color]) => {
      const dot = el('button', 'color-chip');
      dot.type = 'button';
      dot.style.setProperty('--c', color);
      dot.setAttribute('aria-label', `Has ${name}`);
      dot.setAttribute('aria-pressed', String(assetColor === name));
      dot.dataset.tip = `Has ${name}|Assets whose palette includes ${name}.`;
      dot.addEventListener('click', () => { assetColor = assetColor === name ? '' : name; renderAssetFilters(); rerunSearch(); });
      return dot;
    });
    $('asset-filters').replaceChildren(hand, ...dots);
  }
  const filterText = () => (assetTypeFilter ? `, ${typeLabel(assetTypeFilter).toLowerCase()}s` : '') + (handOnly ? ', mostly by hand' : '') + (assetColor ? `, with ${assetColor}` : '');
  const searchFilters = () => ({ ...(assetTypeFilter ? { type: assetTypeFilter } : {}), ...(handOnly ? { hand_min: 0.8 } : {}), ...(assetColor ? { color: assetColor } : {}) });
  const TYPE_FILTERS = [['', 'All'], ['character', 'Characters'], ['prop', 'Props'], ['environment', 'Backdrops'], ['fx', 'Effects'], ['other', 'Other']];
  function renderTypeFilters() {
    $('type-filters').replaceChildren(...TYPE_FILTERS.map(([val, label]) => {
      const btn = el('button', 'filter-chip', label);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(assetTypeFilter === val));
      btn.addEventListener('click', () => { assetTypeFilter = val; renderTypeFilters(); rerunSearch(); });
      return btn;
    }));
  }
  $('library-sort').addEventListener('change', () => {
    librarySort = $('library-sort').value;
    if (!found) renderResults(visibleItems, { filterText: filterText() });
  });
  function renderLenses() {
    $('lenses').hidden = !found;
    if (!found) { $('lenses').replaceChildren(); return; }
    $('lenses').replaceChildren(...lensBar(found.data, found.lens, lens => { found.lens = lens; showFound(); }));
  }
  function showFound() {
    const { data, label, lens } = found;
    renderLenses();
    const items = lensItems(data, lens);
    const view = lensOf(lens);
    renderResults(items, { query: label, filterText: filterText(), status: `${items.length} for ${label}${filterText()} \u00b7 ${view.icon} ${view.name}.${timingNote(data.timing)}` });
  }
  // Latest first (no embedding), or one query seen four ways.
  async function loadGallery(query = '') {
    currentQuery = query;
    if (query) { await searchPerspectives({ text: query.slice(0, 500) }, `\u201c${query}\u201d`); return; }
    found = null;
    renderLenses();
    galleryRequest?.abort();
    const controller = new AbortController();
    galleryRequest = controller;
    const params = new URLSearchParams();
    if (assetTypeFilter) params.set('type', assetTypeFilter);
    if (handOnly) params.set('hand_min', '0.8');
    if (assetColor) params.set('color', assetColor);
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
  let lastSearch = null; // { body, label, path } to rerun when a filter changes
  function rerunSearch() {
    if (!lastSearch || !found) { loadGallery(currentQuery); return; }
    searchPerspectives(lastSearch.body, lastSearch.label, lastSearch.path, { keepLens: true });
  }
  // body: { text?, layers?, image? } (embedded once, as one interleaved input) or a GET path for an asset's own vectors.
  async function searchPerspectives(body, label, path = null, { keepLens = false } = {}) {
    lastSearch = { body, label, path };
    galleryRequest?.abort();
    const controller = new AbortController();
    galleryRequest = controller;
    message('library-status', path ? `Ranking your assets against ${label}\u2019s four stored vectors\u2026` : `Voyage AI is embedding ${label}\u2026`);
    try {
      const data = path ? await api(path, { signal: controller.signal })
        : await api('/api/assets/search', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, ...searchFilters() }), signal: controller.signal });
      if (controller.signal.aborted) return;
      found = { data, label, lens: keepLens && found ? found.lens : 'blend' }; // a new query starts blended
      showFound();
    } catch (error) {
      if (error.name !== 'AbortError') message('library-status', error.message, true);
    }
  }
  const words = () => $('query').value.trim().slice(0, 500);
  async function searchBySketch() {
    if (!hasInk()) { message('library-status', 'Draw something first (a quick doodle is enough): it becomes the search.', true); return; }
    const text = words();
    currentQuery = '';
    await searchPerspectives({ layers: docLayers(), ...(text ? { text } : {}) }, text ? `your drawing + \u201c${text}\u201d` : 'your drawing');
  }
  // A reference picture (a photo, a scan, a screenshot) becomes the query; downsized here, never stored.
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
  $('search-sketch').addEventListener('click', searchBySketch);
  $('search-picture').addEventListener('click', () => $('search-picture-file').click());
  $('search-picture-file').addEventListener('change', async () => {
    const file = $('search-picture-file').files[0];
    $('search-picture-file').value = '';
    if (!file) return;
    try {
      const text = words();
      const image = await pictureQuery(file);
      currentQuery = '';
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
    assetTypeFilter = '';
    handOnly = false;
    assetColor = '';
    librarySort = 'recent';
    $('library-sort').value = 'recent';
    renderTypeFilters();
    renderAssetFilters();
    resetLibrarySearch();
  });

  // ---------------------------------------------------------------- the asset page
  // What it is (described and tagged by AI on save), what you can do with it, and its look-alikes from four
  // perspectives (its own stored vectors, so opening it costs no embedding), its family, and every version.
  let pageAsset = null;
  let pageRequest = null;
  let pageFound = null; // { data, lens }
  const closeAssetPage = run => () => { $('asset-page').close(); run(pageAsset); };
  function renderAssetHead(item) {
    $('ap-title').textContent = item.name;
    $('ap-sub').textContent = item.type ? `${typeLabel(item.type)} \u00b7 v${item.version}` : '';
    $('ap-about').textContent = item.description || '';
    $('ap-about').hidden = !item.description;
    $('ap-tags').replaceChildren(...(item.tags || []).map(tag => el('span', 'asset-page-tag', `#${tag}`)));
    $('ap-tags').hidden = !item.tags?.length;
  }
  function openAssetPage(item) {
    pageAsset = item;
    $('ap-meta-form').hidden = true;
    renderAssetHead(item);
    $('ap-thumb').src = item.image_url || `/api/assets/${encodeURIComponent(item.id)}/image`;
    if (!$('asset-page').open) $('asset-page').showModal();
    loadAssetPage();
  }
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
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, type: $('ap-meta-type').value, description: $('ap-meta-desc').value.trim(), tags: parsedTags }),
      });
      pageAsset = { ...pageAsset, ...updated };
      renderAssetHead(pageAsset);
      $('ap-meta-form').hidden = true;
      message('ap-status', 'Details saved.');
      loadGallery(currentQuery);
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
    if (editing?.id === item.id) openMoment();
  }));
  $('ap-place').addEventListener('click', closeAssetPage(item => { showTop(); startPlacing(item); }));
  $('ap-vary').addEventListener('click', closeAssetPage(item => openVariations(item)));
  $('ap-breakdown').addEventListener('click', closeAssetPage(item => breakdownOfAsset(item.id)));
  function meter(score) {
    // Scores are similarity, not probability: show a meter and a plain label, the number on hover.
    const strong = score >= 0.82;
    const wrap = el('span', `meter ${strong ? 'strong' : 'possible'}`);
    wrap.dataset.tip = `Similarity ${score.toFixed(2)}|How close the two vectors are (0 to 1). It is not a percentage chance.`;
    const bar = el('span', 'meter-bar');
    const fill = el('span', 'meter-fill');
    fill.style.width = `${Math.max(8, Math.min(100, (score - 0.6) / 0.4 * 100))}%`;
    bar.append(fill);
    wrap.append(bar, el('span', 'meter-label', strong ? 'Very similar' : 'Somewhat similar'));
    return wrap;
  }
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
    actions.append(actionButton('Open', 'where-mini', `Open ${item.name}|Its page.`, go),
      actionButton('Edit', '', null, () => { $('asset-page').close(); openAsset(item.id); }));
    card.append(figure, text, actions);
    return card;
  }
  const wuEmpty = (text, hint) => { const box = el('div', 'wu-empty'); box.append(el('b', '', text), el('span', '', hint)); return box; };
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
        api(`/api/assets/${id}/versions`, { signal: controller.signal })]);
      if (controller.signal.aborted) return;
      pageAsset = { ...pageAsset, ...asset, image_url: `/api/assets/${id}/image?v=${asset.version}` };
      $('ap-thumb').src = pageAsset.image_url;
      renderAssetHead(pageAsset);
      if (similar.error) message('ap-status', similar.error.message, true);
      else { pageFound = { data: similar, lens: 'blend' }; renderPageFound(); }
      const family = asset.family || { parent: null, variants: [], siblings: [] };
      const kin = [...(family.parent ? [[family.parent, `Original \u00b7 varied from v${family.parent.from_version}`]] : []),
        ...family.variants.map(v => [v, `Variant: ${v.origin?.brief || ''}`]),
        ...(family.siblings || []).map(v => [v, `Sibling: ${v.origin?.brief || ''}`])];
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
  // The sparks shelf: the AI help the artist kept while making this asset (the idea, references, moments).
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
  $('ap-close').addEventListener('click', () => $('asset-page').close());

  // ---------------------------------------------------------------- patterns: what Voyage notices across the library
  // The vectors every asset already has, compared view against view on the server (no new embeddings): sets with gaps
  // become Spark seeds; look-alikes, one idea drawn two ways, twins, and loners become things to open and decide on.
  function patternFace(item) {
    const face = el('button', 'pt-face');
    face.type = 'button';
    face.setAttribute('aria-label', `Open ${item.name}`);
    const image = el('img');
    image.src = item.image_url;
    image.alt = '';
    image.loading = 'lazy';
    face.append(image, el('span', '', item.name));
    face.addEventListener('click', () => { $('patterns').close(); openAssetPage(item); });
    return face;
  }
  function lonerCard({ asset, nearest }) {
    const card = el('article', 'pt-pair');
    const faces = el('div', 'pt-faces');
    faces.append(patternFace(asset));
    const vary = actionButton('Variations', 'ai-mini', 'Variations|Plan lookalikes from it: AI edits its strokes, you keep and finish them.', () => { $('patterns').close(); openVariations(asset); });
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
    section.append(head, el('p', 'wu-explain', explain), ...(nodes.length ? [(() => { const grid = el('div', 'pt-grid'); grid.append(...nodes); return grid; })()]
      : [wuEmpty('Nothing stands out here yet.', 'Patterns sharpen as your library grows.')]));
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
      face.addEventListener('click', () => { $('patterns').close(); openAssetPage(item); });
      strip.append(face);
    }
    const counts = Object.entries(theme.types).map(([type, n]) => `${n} ${typeLabel(type).toLowerCase()}${n === 1 ? '' : 's'}`).join(' \u00b7 ');
    const gap = theme.missing.length ? `No ${theme.missing.map(type => typeLabel(type).toLowerCase()).join(' or ')} yet.` : 'Every kind is here.';
    const spark = actionButton(`Spark ${theme.missing.length ? `a ${typeLabel(theme.missing[0]).toLowerCase()}` : 'something new'}`, 'primary-mini',
      'Spark from this pattern|AI suggests one thing to draw that fills the gap. You draw it.', () => { $('patterns').close(); openSpark(theme.seed); });
    card.append(el('strong', '', theme.label), el('small', '', `${plural(theme.size, 'asset')} \u00b7 ${counts}`), strip, el('p', 'why', gap), spark);
    return card;
  }
  async function openPatterns() {
    if (offline) { flashTray(OFFLINE_NOTE, true); return; }
    if (!$('patterns').open) $('patterns').showModal();
    $('pt-body').replaceChildren();
    message('pt-status', 'Comparing every asset\u2019s vectors, view against view\u2026');
    try {
      const found = await api('/api/patterns');
      if (!found.enough) {
        message('pt-status', `Patterns need at least ${found.need} assets; you have ${found.count}. Save a few more (or tap + Starter pack on the home page).`);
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
          found.loners.map(lonerCard)));
      message('pt-status', `${plural(found.count, 'asset')} compared four ways: ${found.timing.comparisons.toLocaleString()} similarities in ${found.timing.ms} ms, 0 new embeddings.`);
    } catch (error) {
      message('pt-status', error.message, true);
    }
  }
  $('patterns-open').addEventListener('click', openPatterns);
  $('pt-close').addEventListener('click', () => $('patterns').close());
  for (const id of ['asset-page', 'help', 'export', 'patterns']) {
    $(id).addEventListener('click', event => { if (event.target === $(id)) $(id).close(); });
  }

  // ---------------------------------------------------------------- export: into classic animation software
  // No AI here: the server writes the artist's strokes out as SVG (vector, named layers), PSD (layered raster),
  // OpenRaster, PNG, or a ZIP of all of them plus one PNG per layer, the native strokes, and the authorship trail.
  const EXPORTS = [
    { id: 'zip', name: 'Everything', ext: 'ZIP', for: 'SVG + PSD + ORA + PNG, one PNG per layer, strokes.json, metadata.json' },
    { id: 'svg', name: 'Vector layers', ext: 'SVG', for: 'Adobe Animate, Toon Boom Harmony, OpenToonz, Illustrator, Inkscape' },
    { id: 'psd', name: 'Layered raster', ext: 'PSD', for: 'Photoshop, Harmony, Animate, TVPaint, Clip Studio Paint, Krita' },
    { id: 'ora', name: 'OpenRaster', ext: 'ORA', for: 'Krita, GIMP, MyPaint' },
    { id: 'png', name: 'Transparent', ext: 'PNG', for: 'Compositing, game engines, After Effects, anything' }
  ];
  let exportFormat = 'zip';
  let exportTarget = null; // { item?, version? } a saved asset, or null for the canvas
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
  async function openExport(item = null, version = null) {
    if (!item && editing?.kind === 'asset' && revision === savedRevision) item = { id: editing.id, name: $('title').value.trim(), version: editing.version };
    if (!item && !hasInk()) { flashTray('Draw something first, then export it.', true); return; }
    exportTarget = item ? { item, version } : null;
    $('ex-sub').textContent = item ? `${item.name}${version ? ` \u00b7 v${version}` : item.version ? ` \u00b7 v${item.version}` : ''}`
      : `${$('title').value.trim() || 'This canvas'} \u00b7 as it is now (not saved)`;
    $('ex-version-row').hidden = true;
    renderExportFormats();
    message('ex-status', offline ? 'Offline: PNG exports right here; the layered formats come back with the connection.' : '');
    $('export').showModal();
    if (item && !offline) {
      try {
        const versions = (await api(`/api/assets/${encodeURIComponent(item.id)}/versions`)).items;
        if (versions.length > 1) {
          $('ex-version').replaceChildren(...versions.slice().reverse().map(row => pickOption(String(row.version), `v${row.version}${row.version === versions.length ? ' (latest)' : ''}`)));
          $('ex-version').value = String(version || versions[versions.length - 1].version);
          $('ex-version-row').hidden = false;
        }
      } catch { /* the latest version exports without the picker */ }
    }
  }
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
  function canvasPng() {
    const scale = Number($('ex-scale').value);
    const out = document.createElement('canvas');
    out.width = W * scale;
    out.height = H * scale;
    const c = out.getContext('2d');
    c.scale(scale, scale);
    for (const layer of layers) {
      if (!layer.visible) continue;
      c.globalAlpha = layer.opacity;
      c.drawImage(layerCanvas(layer.id), 0, 0, W, H);
    }
    out.toBlob(blob => saveBlob(blob, `${($('title').value.trim() || 'inkling').replace(/[^\w-]+/g, '-').toLowerCase()}.png`), 'image/png');
  }
  $('ex-go').addEventListener('click', async () => {
    const scale = $('ex-scale').value, trim = $('ex-trim').checked && ['svg', 'png'].includes(exportFormat);
    if (offline) {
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
        : await reach(`/api/export/${exportFormat}?${params}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: ($('title').value.trim() || 'Untitled').slice(0, 80), layers: docLayers() }) });
      if (!response.ok) throw await failed(response, '/api/export');
      const filename = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') || '')?.[1] || `inkling.${exportFormat}`;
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

  // ---------------------------------------------------------------- the finder: search from anywhere (Cmd/Ctrl+K, /)
  // One box, results by meaning as you type (blended across the four views), and every result usable right here:
  // open it, place it, find more like it, or export it.
  const SEARCH_IDEAS = ['a cute animal', 'something that flies', 'a rocket', 'a sunny day', 'something cozy'];
  let finderRequest = null;
  let finderTimer = null;
  let finderAt = -1;
  const finderCache = new Map();
  function finderItems() { return [...$('finder-body').querySelectorAll('.finder-item')]; }
  function finderFocus(index) {
    const items = finderItems();
    if (!items.length) { finderAt = -1; return; }
    finderAt = (index + items.length) % items.length;
    items.forEach((item, i) => item.classList.toggle('active', i === finderAt));
    items[finderAt].scrollIntoView({ block: 'nearest' });
  }
  function finderAct(run) {
    return () => { $('finder').close(); run(); };
  }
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
    return finderCard({ image: item.image_url, title: item.name, meta: item.description || typeLabel(item.type), badge, extra: rankBadges(item),
      actions: [['Open', finderAct(() => openAssetPage(item))], ['Place', finderAct(() => { showTop(); startPlacing(item); })],
        ['Similar', () => finderSimilar(item)], ['Export', finderAct(() => openExport(item))]] });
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
      return finderCard({ image: previewCache.get(item.id), title: `${item.icon} ${item.name}`, meta: 'Draw on it',
        actions: [['Draw on it', finderAct(() => { showTop(); useStarter(item); })]] });
    });
    const parts = [ideas, ...finderSection('Starter scenes', scenes)];
    if (!account?.library?.assets) {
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
      const data = await api('/api/assets/search', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: query.slice(0, 500) }), signal: controller.signal });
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
      const data = await api('/api/assets/search', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ layers: docLayers(), ...(text ? { text } : {}) }), signal: controller.signal });
      if (!controller.signal.aborted) renderFinderResults(data.blend, `Your drawing${text ? ` + \u201c${text}\u201d` : ''}, from four perspectives.${timingNote(data.timing)}`);
    } catch (error) {
      if (error.name !== 'AbortError') $('finder-status').textContent = error.message;
    }
  }
  async function addStarterPack(button = null) {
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
      if (account && lib) { account.library = lib; renderAccount(); }
      loadGallery(currentQuery);
      if ($('finder').open && !$('finder-q').value.trim()) renderFinderHome();
      return addedCount;
    } catch (error) {
      if (button) { button.disabled = false; button.textContent = error.message; }
      return 0;
    }
  }

  // ---------------------------------------------------------------- pre-baked starter assets catalog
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
          openAssetPage({ id: item.imported_id, name: item.name, type: item.type, description: item.description, tags: item.tags, version: 1 });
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
  async function openCatalog() {
    if (offline) { flashTray(OFFLINE_NOTE, true); return; }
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
      if (account && res.library) { account.library = res.library; renderAccount(); }
      renderCatalog();
      await loadGallery(currentQuery);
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
      loadCanvas(stack, {
        title: full.name,
        note: `Loaded "${full.name}" (${plural(stack.length, 'layer')}) onto the canvas. Remix it, or Save to add it to your library.`,
      });
      $('asset-type').value = full.type || 'prop';
      $('description').value = full.description || '';
      tags = [...(full.tags || [])];
      renderTagChips();
    } catch (error) {
      message('cat-status', error.message, true);
    }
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
  function openFinder(query = '') {
    if (offline) { flashTray('Search comes back with the connection. Your canvas works offline.', true); return; }
    if ($('finder').open) { $('finder-q').focus(); return; }
    closeSpark();
    closeKit();
    $('finder-q').value = query;
    $('finder').showModal();
    $('finder-q').focus();
    runFinder(query);
  }
  $('finder-open').addEventListener('click', () => openFinder());
  $('finder-close').addEventListener('click', () => $('finder').close());
  $('finder-sketch').addEventListener('click', finderSketch);
  $('finder').addEventListener('click', event => { if (event.target === $('finder')) $('finder').close(); });
  $('finder-form').addEventListener('submit', event => { event.preventDefault(); runFinder($('finder-q').value.trim()); });
  $('finder-q').addEventListener('input', () => {
    clearTimeout(finderTimer);
    const query = $('finder-q').value.trim();
    // Each search is one embedding: wait for a pause in typing.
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
  // Search from anywhere: Cmd/Ctrl+K even while typing elsewhere, and / when not typing.
  document.addEventListener('keydown', event => {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'k') { event.preventDefault(); openFinder(); }
    else if (event.key === '/' && !mod && !isTyping(event.target) && !document.querySelector('dialog[open]')) { event.preventDefault(); openFinder(); }
  });

  // Under the hood: every moving part in plain words, with the artist's own canvas as the example.
  function openHood() {
    const strokes = allStrokes().filter(stroke => !stroke.erase);
    const counts = madeBy(layers);
    const total = counts.hand + counts.placed + counts.ai + counts.kit;
    const yours = total ? Math.round((counts.hand + counts.placed - counts.placedAi) / total * 100) : 100;
    const stats = [['Strokes', strokes.length], ['Points', pointCount.toLocaleString()], ['Layers', layers.length], ['Your hand', `${yours}%`]];
    $('hood-stats').replaceChildren(...stats.map(([label, value]) => {
      const row = el('div');
      row.append(el('dt', '', label), el('dd', '', String(value)));
      return row;
    }));
    const last = strokes[strokes.length - 1];
    const r = v => Math.round(v * 1000) / 1000;
    $('hood-json').textContent = last
      ? JSON.stringify({ color: last.color, width: last.width, ...(last.ai ? { ai: true } : {}),
        points: [...last.points.slice(0, 3).map(p => ({ x: r(p.x), y: r(p.y), pressure: r(p.pressure ?? 0.5) })), `\u2026 ${Math.max(0, last.points.length - 3)} more`] }, null, 1)
        .replace(/\n\s*/g, ' ')
      : 'Draw a line, then open this again: your stroke shows up here as data.';
    $('hood').showModal();
  }
  $('hood-close').addEventListener('click', () => $('hood').close());
  $('hood').addEventListener('click', event => { if (event.target === $('hood')) $('hood').close(); });
  $('help-hood').addEventListener('click', () => { $('help').close(); openHood(); });
  document.querySelector('.connection').addEventListener('click', openHood);
  document.querySelector('.fine-print').addEventListener('click', openHood);

  // ---------------------------------------------------------------- variations: one asset in, lookalikes out
  // The artist plans (editable briefs), AI edits the artist's own strokes per brief, the artist keeps and finishes.
  const VAR_CONCURRENCY = 3;
  let varAsset = null;
  let varPlan = [];
  let varResults = []; // { name, brief, status: pending | ready | error | saving | kept, result, saved, error, diff }
  let varToken = null; // changes when the sheet is reset, so stale requests are ignored
  function openVariations(item, goal = '') {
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
    if (!plan.length) {
      message('var-status', 'Give each variation a few words about what changes.', true);
      return;
    }
    varToken = {};
    const token = varToken;
    varResults = plan.map(item => ({ ...item, status: 'pending' }));
    $('var-results-step').hidden = false;
    renderVarResults();
    $('var-results-step').scrollIntoView({ behavior: 'smooth', block: 'start' });
    message('var-status', `Drawing ${plan.length}, ${VAR_CONCURRENCY} at a time. Each one edits ${varAsset.name}'s strokes.`);
    let next = 0;
    const worker = async () => {
      while (token === varToken && next < varResults.length) await drawOne(varResults[next++], token);
    };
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
  // "Changes" view: the artist's kept strokes fade back, the AI's new strokes stay bright.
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
          actionButton('\u21bb', '', 'Try again|Same brief, a new attempt.', () => drawOne(item)));
      } else if (item.status === 'error') {
        actions.append(actionButton('\u21bb Try again', '', null, () => drawOne(item)));
      } else if (item.status === 'kept') {
        actions.append(el('span', 'kept-note', '\u2714 Kept'),
          actionButton('\u25c6 Place', 'primary-mini', null, () => { $('variations').close(); startPlacing(item.saved); }));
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
        layers: [{ name: item.name.slice(0, 40), strokes: item.result.strokes }], origin: variationOrigin(item), history: []
      }));
      item.status = 'kept';
      message('var-status', `Kept "${item.saved.name}". It's in your library, linked to ${varAsset.name}.`);
      loadGallery(currentQuery);
    } catch (error) {
      item.status = 'ready';
      message('var-status', error.message, true);
    }
    renderVarResults();
  }
  async function keepAllVariations() {
    for (const item of varResults.filter(entry => entry.status === 'ready')) await keepVariation(item);
  }
  // Swap the whole canvas for a new drawing (used by variations and starters; openRecord handles saved work).
  function loadCanvas(stack, { title = '', note }) {
    layers = stack;
    resyncSeq();
    activeId = layers[layers.length - 1].id;
    undoStack.length = 0;
    redoStack.length = 0;
    sparks.length = 0;
    keptSparks = [];
    journal = [];
    handStrokes = 0;
    savedHistory = [];
    pendingOrigin = null;
    editing = null;
    $('title').value = title;
    setTool(drawTool);
    recount();
    rebuildAll();
    renderOverlay();
    renderTray();
    renderSaveKind();
    revision++; // unsaved until the artist saves it
    autoMeta = null;
    setView('studio');
    message('drawing-status', note);
  }
  function editVariation(item) {
    if (revision !== savedRevision && !confirm('Replace your current canvas? Unsaved changes will be lost.')) return;
    $('variations').close();
    loadCanvas([newLayer(item.name.slice(0, 40), { strokes: item.result.strokes.slice() })], {
      title: item.name,
      note: `"${item.name}" is on the canvas: ${item.result.kept} of your strokes, ${item.result.added} new \u2726. Finish it by hand, then Save asset. It stays linked to ${varAsset.name}.`
    });
    $('asset-type').value = varAsset.type || 'prop';
    $('description').value = item.brief;
    tags = [...(varAsset.tags || [])];
    renderTagChips();
    pendingOrigin = variationOrigin(item);
  }
  // Two staggered rows, smaller at the back: a line-up, like a model sheet.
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
    if (revision !== savedRevision && !confirm('Replace your current canvas? Unsaved changes will be lost.')) return;
    try {
      const original = await api(`/api/assets/${encodeURIComponent(varAsset.id)}`);
      const cast = [
        { id: original.id, version: original.version, name: original.name, strokes: original.layers.filter(l => l.visible).flatMap(l => l.strokes) },
        ...kept.map(item => ({ id: item.saved.id, version: item.saved.version, name: item.saved.name, strokes: item.result.strokes }))
      ].slice(0, MAX_LAYERS - 1);
      const boxes = formation(cast.length);
      const placed = cast.map((member, i) => newLayer(member.name.slice(0, 40), {
        strokes: placedStrokes({ strokes: member.strokes, bbox: inkBounds(member.strokes) }, boxes[i]).map(stroke => ({ ...stroke, seq: i + 1, ms: undefined })),
        asset: { asset_id: member.id, version: member.version }
      }));
      $('variations').close();
      loadCanvas([...placed, newLayer('Draw here')], {
        title: `${original.name} line-up`,
        note: `A line-up of ${cast.length}: ${original.name} and its variations, each a layer that remembers its asset. \u2913 Export it as a model sheet, or save it as one.`
      });
      $('asset-type').value = 'other';
      cast.forEach((member, i) => logEvent('artist', 'Placed', `${member.name} v${member.version}${i ? ` (a variation of ${varAsset.name})` : ' (the original)'}`));
    } catch (error) {
      message('var-status', error.message, true);
    }
  }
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

  // ---------------------------------------------------------------- breakdown: who made it, layer by layer, and how it got here
  let bd = null; // { stack, replay, recorder }
  const BY = { artist: ['\u270d', 'You'], ai: ['\u2726', 'AI'], studio: ['\u2699', 'Studio'] };
  function ago(iso) {
    const seconds = (Date.now() - Date.parse(iso)) / 1000;
    if (!Number.isFinite(seconds)) return '';
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
    if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  function madeBy(stack) {
    const counts = { hand: 0, ai: 0, kit: 0, placed: 0, placedAi: 0 };
    for (const layer of stack) {
      if (!layer.visible) continue; // hidden guides and backups don't count
      for (const stroke of layer.strokes) {
        if (stroke.erase) continue;
        counts[layer.asset ? 'placed' : stroke.ai ? 'ai' : stroke.kit ? 'kit' : 'hand']++;
        if (layer.asset && stroke.ai) counts.placedAi++; // e.g. strokes an AI variation added to that asset
      }
    }
    return counts;
  }
  function bdShow() {
    if (!bd) return;
    stopReplay();
    const c = $('bd-canvas').getContext('2d');
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, W, H);
    paintStack(c, bd.stack);
  }
  // ---- art math and process replay
  const strokeLength = stroke => stroke.points.reduce((sum, p, i) => i ? sum + Math.hypot((p.x - stroke.points[i - 1].x) * W, (p.y - stroke.points[i - 1].y) * H) : 0, 0);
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
      swatches);
  }
  function stopReplay() {
    if (!bd) return;
    if (bd.replay) cancelAnimationFrame(bd.replay);
    bd.replay = null;
    if (bd.recorder) { bd.recorder.cancelled = true; bd.recorder.stop(); bd.recorder = null; }
    $('bd-replay').textContent = '\u270e Watch it being made';
    $('bd-export').disabled = false;
  }
  // One stack, stroke by stroke in drawing order (seq), each stroke onto its own layer sheet.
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
  // "Watch me draw it" as a video file: title card, the replay with captions burned in, an end card with the art math.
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
        band(`${plural(player.total, 'stroke')} \u00b7 ${hand}% your hand \u00b7 ${duration(math.ms)} pencil down`, 'made with \u2726 Inkling');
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
  $('bd-replay').addEventListener('click', replayProcess);
  $('bd-export').hidden = !VIDEO_TYPE;
  $('bd-export').addEventListener('click', exportReplay);
  function openBreakdown(doc) {
    // doc: { title, sub, stack, history, pending, origin, versions }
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

    // Layer by layer: what each sheet holds, and who made it. These are the layers every export keeps.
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
      title: $('title').value.trim() || 'This canvas', sub: editing ? `${typeLabel($('asset-type').value)} v${editing.version}` : 'unsaved',
      stack: layers, history: savedHistory, pending: pendingEvents(), origin: pendingOrigin ? { ...pendingOrigin, name: varAsset?.name } : null
    });
  }
  async function breakdownOfAsset(id) {
    try {
      const [record, versions] = await Promise.all([api(`/api/assets/${encodeURIComponent(id)}`),
        api(`/api/assets/${encodeURIComponent(id)}/versions`).catch(() => ({ items: [] }))]);
      openBreakdown({ title: record.name, sub: `${typeLabel(record.type)} v${record.version}`, stack: record.layers, history: record.history,
        origin: record.origin, versions: versions.items });
    } catch (error) {
      message('drawing-status', error.message, true);
    }
  }
  $('breakdown-open').addEventListener('click', breakdownOfCanvas);
  $('bd-close').addEventListener('click', () => $('breakdown').close());
  $('breakdown').addEventListener('close', stopReplay);
  for (const id of ['variations', 'breakdown']) {
    $(id).addEventListener('click', event => { if (event.target === $(id)) $(id).close(); });
  }

  // ---------------------------------------------------------------- starters: never face a blank page
  // Every starter is plain, editable vector layers plus an empty "Draw here" on top. No AI, no wait, no cost.
  const unit = v => Math.max(0, Math.min(1, v));
  const ink = (points, color, width = 3, fill = null) => ({
    color, width, fill, erase: false, points: points.map(([x, y]) => ({ x: unit(x), y: unit(y), pressure: 0.75 }))
  });
  const box = (x0, y0, x1, y1, color, fill = null, width = 2) => ink([[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]], color, width, fill);
  const oval = (cx, cy, rx, ry, color, fill = null, width = 3, n = 48) =>
    ink(Array.from({ length: n + 1 }, (_, i) => [cx + rx / W * Math.cos(i / n * 2 * Math.PI), cy + ry / H * Math.sin(i / n * 2 * Math.PI)]), color, width, fill);
  const ring = (cx, cy, r, color, fill = null, width = 3) => oval(cx, cy, r, r, color, fill, width);
  const dot = (x, y, color, width = 4) => ink([[x, y]], color, width);
  // A rolling horizon from x=0 to 1, closed down to the bottom edge so it can be filled.
  const land = (y, amp, waves, color, fill, width = 3, phase = 0) =>
    ink([...Array.from({ length: 41 }, (_, i) => [i / 40, y + amp * Math.sin(i / 40 * waves * 2 * Math.PI + phase)]), [1, 1], [0, 1], [0, y + amp * Math.sin(phase)]], color, width, fill);
  const pine = (x, base, h, color = '#166534', fill = '#22c55e') => [
    ink([[x, base], [x, base - h * 0.25]], '#78350f', Math.max(4, h * 22)),
    ink([[x, base - h], [x - h * 0.28, base - h * 0.25], [x + h * 0.28, base - h * 0.25], [x, base - h]], color, 3, fill)
  ];
  const sky = (top, bottom) => box(0, 0, 1, 1, bottom, top, 1);
  const L = (name, strokes, props = {}) => ({ name, strokes, ...props });
  const starterStars = (n, seed = 7) => Array.from({ length: n }, (_, i) => {
    const r = Math.sin((i + 1) * 12.9898 * seed) * 43758.5453;
    const r2 = Math.sin((i + 1) * 78.233 * seed) * 12345.678;
    return dot(r - Math.floor(r), (r2 - Math.floor(r2)) * 0.6, '#fef9c3', 2 + (i % 3));
  });
  const STARTERS = [
    { id: 'blank', name: 'Blank', icon: '\u2b1c', kind: null, hint: 'A clean sheet.', build: () => [L('Layer 1', [])] },
    { id: 'beach', name: 'Beach', icon: '\ud83c\udfd6\ufe0f', kind: 'scene', hint: 'Sky, sun, sea, sand, and a palm.',
      build: () => [
        L('Sky', [sky('#e0f2fe', '#bae6fd'), ring(0.8, 0.2, 46, '#f59e0b', '#fde68a', 4)]),
        L('Sea', [land(0.55, 0.008, 3, '#0284c7', '#7dd3fc'), ink([[0.05, 0.62], [0.2, 0.6], [0.35, 0.62]], '#e0f2fe', 3), ink([[0.55, 0.66], [0.7, 0.64], [0.85, 0.66]], '#e0f2fe', 3)]),
        L('Sand', [land(0.76, 0.02, 1.2, '#d97706', '#fde68a', 3, 1)]),
        L('Palm', [ink([[0.16, 0.92], [0.18, 0.78], [0.21, 0.62], [0.24, 0.5]], '#78350f', 11),
          ...[-0.13, -0.08, 0.08, 0.13].map(dx => ink([[0.24, 0.5], [0.24 + dx * 0.45, 0.455], [0.24 + dx * 0.85, 0.48], [0.24 + dx, 0.545]], '#15803d', 8)),
          ink([[0.24, 0.5], [0.235, 0.43], [0.22, 0.4]], '#15803d', 7), ring(0.235, 0.515, 7, '#78350f', '#a16207', 2), ring(0.25, 0.52, 7, '#78350f', '#a16207', 2)]),
        L('Draw here', [])
      ] },
    { id: 'mountains', name: 'Mountains', icon: '\ud83c\udfd4\ufe0f', kind: 'scene', hint: 'Peaks with snow, hills, a sky.',
      build: () => [
        L('Sky', [sky('#eef2ff', '#c7d2fe')]),
        L('Mountains', [ink([[0, 0.72], [0.18, 0.36], [0.34, 0.6], [0.55, 0.2], [0.76, 0.58], [0.9, 0.4], [1, 0.52], [1, 0.8], [0, 0.8], [0, 0.72]], '#475569', 3, '#cbd5e1'),
          ink([[0.5, 0.29], [0.55, 0.2], [0.6, 0.29], [0.575, 0.27], [0.55, 0.31], [0.525, 0.27], [0.5, 0.29]], '#94a3b8', 2, '#ffffff'),
          ink([[0.15, 0.42], [0.18, 0.36], [0.21, 0.42], [0.18, 0.44], [0.15, 0.42]], '#94a3b8', 2, '#ffffff')]),
        L('Hills', [land(0.74, 0.03, 1.5, '#15803d', '#86efac'), ...pine(0.82, 0.86, 0.16), ...pine(0.9, 0.9, 0.12)]),
        L('Draw here', [])
      ] },
    { id: 'forest', name: 'Forest', icon: '\ud83c\udf32', kind: 'scene', hint: 'Layers of pines to walk through.',
      build: () => [
        L('Sky', [sky('#f0fdf4', '#dcfce7')]),
        L('Far trees', [0.05, 0.2, 0.36, 0.52, 0.68, 0.84, 0.97].flatMap((x, i) => pine(x, 0.66, 0.26 + (i % 2) * 0.05, '#4d7c0f', '#bbf7d0'))),
        L('Ground', [land(0.7, 0.015, 2, '#3f6212', '#a3e635')]),
        L('Near trees', [...pine(0.12, 0.95, 0.5), ...pine(0.88, 0.97, 0.56)]),
        L('Draw here', [])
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
          L('Draw here', [])
        ];
      } },
    { id: 'space', name: 'Outer space', icon: '\ud83e\ude90', kind: 'scene', hint: 'Stars, a ringed planet, a moon.',
      build: () => [
        L('Space', [sky('#020617', '#0f172a'), ...starterStars(40, 3)]),
        L('Planet', [ring(0.7, 0.45, 110, '#7c3aed', '#a78bfa', 4), oval(0.7, 0.45, 190, 34, '#f59e0b', null, 6), ring(0.2, 0.22, 28, '#94a3b8', '#e2e8f0', 3)]),
        L('Draw here', [])
      ] },
    { id: 'character', name: 'Character sheet', icon: '\ud83e\uddcd', kind: 'asset', hint: 'Proportion guides: 5 heads tall. Hide them when done.',
      build: () => {
        const blue = '#4f8fe6';
        const marks = [0.06, 0.24, 0.42, 0.6, 0.78, 0.94].map(y => ink([[0.36, y], [0.64, y]], blue, 2));
        return [
          L('Guides', [ring(0.5, 0.15, 58, blue, null, 2), ink([[0.5, 0.04], [0.5, 0.96]], blue, 2), ...marks,
            ink([[0.38, 0.3], [0.62, 0.3]], blue, 3), ink([[0.42, 0.52], [0.58, 0.52]], blue, 3), oval(0.5, 0.95, 120, 14, blue, null, 2)], { opacity: 0.55 }),
          L('Draw here', [])
        ];
      } }
  ];
  let starterRevision = -1; // revision right after a starter loaded: switching starters needs no confirm
  const canvasIsBlank = () => layers.every(layer => !layer.strokes.length && !layer.raster);
  function starterPreview(starter) {
    return frameImage(starter.build().map(layer => ({ visible: true, opacity: 1, ...layer })), 160);
  }
  const previewCache = new Map();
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
  function useStarter(starter) {
    const dirty = revision !== savedRevision && revision !== starterRevision && !canvasIsBlank();
    if (dirty && !confirm('Start over from this starter? Unsaved changes will be lost.')) return;
    if ($('starters-sheet').open) $('starters-sheet').close();
    const stack = starter.build().map(layer => newLayer(layer.name, {
      strokes: layer.strokes.map(stroke => ({ ...stroke, points: stroke.points.slice(), kit: true, seq: 0 })), opacity: layer.opacity ?? 1, visible: layer.visible ?? true }));
    if (starter.kind === 'scene') $('asset-type').value = 'environment'; // a scene from the starters becomes a backdrop asset
    loadCanvas(stack, {
      note: starter.id === 'blank' ? 'A clean sheet. Draw anything, or \ud83d\udca1 Spark an idea.'
        : `${starter.icon} ${starter.name}: ${plural(stack.length, 'layer')} you can edit. Draw on "Draw here", or \u25c6 Place an asset. Starter strokes stay marked as kit, never as your hand.`
    });
    if (starter.id === 'blank') { savedRevision = revision; }
    else logEvent('artist', 'Started from', `the ${starter.name} starter`);
    starterRevision = revision;
    startersDismissed = false;
    renderStarters();
  }
  // On an empty canvas the starters float over the bottom of the paper. They fade on the first touch,
  // so the canvas never jumps under the pencil, and come back whenever the canvas is blank again.
  let startersDismissed = false;
  function renderStarters() {
    const show = canvasIsBlank() && !startersDismissed && !sparks.length && tool !== 'place';
    $('starter-strip').classList.toggle('show', show);
    $('starter-strip').setAttribute('aria-hidden', String(!show));
    $('starter-strip').inert = !show;
  }
  function buildStarters() {
    $('starter-list').replaceChildren(...STARTERS.filter(s => s.kind === 'scene').map(s => starterButton(s)));
    $('starters-grid').replaceChildren(...STARTERS.map(s => starterButton(s, true)));
  }
  $('starters-open').addEventListener('click', () => { $('starters-sheet').showModal(); });
  $('starters-close').addEventListener('click', () => $('starters-sheet').close());
  $('starters-sheet').addEventListener('click', event => { if (event.target === $('starters-sheet')) $('starters-sheet').close(); });
  $('starter-skip').addEventListener('click', () => { startersDismissed = true; renderStarters(); });

  function pulse(selector) {
    // A gentle "look here" on the control a message is talking about.
    setTimeout(() => document.querySelectorAll(selector).forEach(node => {
      node.classList.remove('pulse');
      void node.offsetWidth;
      node.classList.add('pulse');
    }), 450);
  }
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

  // ---------------------------------------------------------------- the menu: one tap to anywhere
  const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const buzz = () => { try { navigator.vibrate?.(8); } catch { /* not every device can */ } };
  function openMenu() {
    $('menu-account').textContent = account ? (account.user.email || 'Local studio') : '';
    $('menu-account').hidden = !account;
    $('menu-status').textContent = [$('connection').textContent,
      account ? $('account-counts').textContent : ''].filter(Boolean).join(' \u00b7 ');
    $('menu-sign-out').hidden = !account || authConfig?.mode === 'off';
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
  const reveal = (node, block = 'start') => node.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block });
  const MENU_ACTIONS = {
    home: () => setView('home'),
    export: () => openExport(),
    draw: () => { if (canvasIsBlank() && !editing) newCanvas('asset'); else setView('studio'); },
    starters: () => $('starters-sheet').showModal(),
    catalog: () => openCatalog(),
    save: () => { setView('studio'); $('save-card').open = true; reveal($('save-card'), 'center'); },
    find: () => openFinder(),
    help: () => $('help').showModal(),
    hood: () => openHood()
  };
  $('menu-open').addEventListener('click', openMenu);
  $('menu-close').addEventListener('click', () => closeMenu());
  $('menu').addEventListener('cancel', event => { event.preventDefault(); closeMenu(); });
  $('menu').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeMenu(); } });
  $('menu').addEventListener('close', () => { $('menu-open').setAttribute('aria-expanded', 'false'); $('menu-open').focus({ preventScroll: true }); });
  $('menu').addEventListener('click', event => {
    if (event.target === $('menu')) {
      // A click on the dialog itself (not its contents) is the backdrop.
      const r = $('menu').getBoundingClientRect();
      if (event.clientX < r.left) closeMenu();
      return;
    }
    const go = event.target.closest('[data-go]');
    if (go) closeMenu(MENU_ACTIONS[go.dataset.go]);
  });
  $('menu-sign-out').addEventListener('click', () => closeMenu(() => $('sign-out').click()));
  // Swipe it away: the drawer follows your finger, then springs shut or back.
  let swipe = null;
  $('menu').addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse') return;
    swipe = { x: event.clientX, y: event.clientY, dx: 0, locked: false };
  });
  $('menu').addEventListener('pointermove', event => {
    if (!swipe) return;
    const dx = event.clientX - swipe.x, dy = event.clientY - swipe.y;
    if (!swipe.locked && Math.abs(dy) > Math.abs(dx)) { swipe = null; return; } // a scroll, not a swipe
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

  // Ink-drop ripples and a tiny haptic tick: every important tap answers back.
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

  // The header lifts off the page once you scroll.
  const topbar = document.querySelector('.topbar');
  addEventListener('scroll', () => topbar.classList.toggle('scrolled', scrollY > 4), { passive: true });

  // ---------------------------------------------------------------- tooltips (hover and keyboard focus)
  const tooltip = $('tooltip');
  let tipTarget = null;
  let tipTimer = null;
  function showTip(target) {
    const [title, body] = target.dataset.tip.split('|');
    tooltip.querySelector('strong').textContent = title;
    tooltip.querySelector('span').textContent = body || '';
    tooltip.classList.toggle('single', !body);
    // Inside an open modal dialog, the tooltip must live in the top layer too.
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

  // ---------------------------------------------------------------- accounts (m-stash)
  let account = null;
  let authConfig = null;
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
  function showGate(reason = '') {
    account = null;
    $('account-button').hidden = true;
    $('account-menu').hidden = true;
    const gate = $('gate');
    if (!gate.open) gate.showModal();
    if (reason) { setGateMode('login'); gateStatus(reason, true); }
    setTimeout(() => $('gate-email').focus(), 60);
  }
  $('gate').addEventListener('cancel', event => event.preventDefault()); // no way past the door but signing in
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
      // Through Inkling's own server: the session lands in an HttpOnly cookie, never in page scripts.
      const me = await api(`/api/auth/${gateMode}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }) });
      $('gate-password').value = '';
      await signedIn(me, me.created);
    } catch (error) {
      gateStatus(error.message === 'Failed to fetch' ? 'Can\u2019t reach Inkling. Check your connection and try again.' : error.message, true);
    } finally {
      clearTimeout(slow);
      submit.disabled = false;
      submit.removeAttribute('aria-busy');
    }
  });
  function renderAccount() {
    if (!account) return;
    const email = account.user.email;
    $('account-button').hidden = authConfig?.mode === 'off';
    $('account-initial').textContent = (email || '?').charAt(0);
    $('account-email').textContent = email || 'Local studio';
    const lib = account.library || {};
    $('account-counts').textContent = plural(lib.assets || 0, 'asset');
    const ai = account.budget?.ai;
    const embeds = account.budget?.embeds;
    const lines = [];
    if (ai?.limit) lines.push(`\u2726 ${ai.left} of ${ai.limit} AI drafts left this hour`);
    if (embeds?.limit && embeds.left < embeds.limit * 0.2) lines.push(`${embeds.left} saves & searches left this hour`);
    $('account-budget').textContent = lines.join(' \u00b7 ');
    $('account-budget').hidden = !lines.length;
  }
  $('account-button').addEventListener('click', event => {
    event.stopPropagation();
    const open = $('account-menu').hidden;
    $('account-menu').hidden = !open;
    $('account-button').setAttribute('aria-expanded', String(open));
    if (open) api('/api/session').then(me => { account = me; renderAccount(); }).catch(() => {});
  });
  document.addEventListener('click', event => {
    if (!$('account-menu').hidden && !event.target.closest('#account-menu')) {
      $('account-menu').hidden = true;
      $('account-button').setAttribute('aria-expanded', 'false');
    }
  });
  $('sign-out').addEventListener('click', async () => {
    if (revision !== savedRevision && !confirm('You have unsaved changes on the canvas. Sign out anyway?')) return;
    await fetch('/api/session', { method: 'DELETE' }).catch(() => {});
    await draftStore('readwrite', store => store.delete(DRAFT_KEY)).catch(() => {});
    try { localStorage.removeItem('inkling.lastUser'); } catch { /* fine */ }
    savedRevision = revision; // the confirm above already asked
    location.reload();
  });
  async function signedIn(me, fresh = false) {
    account = me;
    try { localStorage.setItem('inkling.lastUser', me.user.id); } catch { /* fine */ }
    restoreDraft();
    if ($('gate').open) $('gate').close();
    renderAccount();
    loadGallery();
    const empty = !me.library?.assets;
    if (empty && me.demo && (fresh || !localStorage.getItem(`inkling.welcomed.${me.user.id}`))) $('welcome').showModal();
    else if (empty && me.demo) starterPackOnce();
  }
  // A blank library still has something to play with: the starter pack, once per member (not after a clean-out).
  async function starterPackOnce() {
    const key = `inkling.starter.${account?.user.id}`;
    try { if (localStorage.getItem(key)) return; localStorage.setItem(key, '1'); } catch { /* fine */ }
    const added = await addStarterPack();
    if (added) message('library-status', `\ud83c\udf81 Your starter pack is in: ${plural(added, 'ready-made asset')}. Search them anytime (\u2318K).`);
  }
  function welcomed() {
    try { localStorage.setItem(`inkling.welcomed.${account?.user.id}`, '1'); } catch { /* fine */ }
    $('welcome').close();
  }
  $('welcome-close').addEventListener('click', welcomed);
  $('welcome-fresh').addEventListener('click', () => { welcomed(); starterPackOnce(); setView('home'); });
  $('welcome-demo').addEventListener('click', async () => {
    const button = $('welcome-demo');
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    $('welcome-status').textContent = 'Copying the demo into your library\u2026';
    try {
      const result = await api('/api/library/demo', { method: 'POST' });
      account.library = result.library;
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
  async function boot() {
    if (offline) {
      // No signal: no sign-in wall. The studio opens on this device's drawing; the account waits for the connection.
      setOffline(true, { quiet: true });
      await restoreDraft();
      launchShortcut();
      return;
    }
    try {
      authConfig = await api('/api/auth/config');
    } catch {
      authConfig = { mode: 'off' };
    }
    try {
      await signedIn(await api('/api/session'));
    } catch (error) {
      if (error.network) { setOffline(true, { quiet: true }); await restoreDraft(); return; }
      showGate();
    }
    launchShortcut();
  }

  // ---------------------------------------------------------------- offline: airplane mode is a studio, not an error page
  // Everything that's yours keeps working (pen, layers, kit, stamps, PNG export). Everything that needs the internet
  // (Gemini, Voyage search, your library, layered exports, voice) is hidden here and refused by `reach`.
  function setOffline(on, { quiet = false } = {}) {
    if (offline === on && !quiet) return;
    offline = on;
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
      const unsaved = revision !== savedRevision && hasInk();
      message('drawing-status', `Back online. \u2726 AI, search, and your library are back.${unsaved ? ' Your drawing is still here.' : ''}`, false,
        unsaved ? [{ label: '\u2193 Save to your library', run: () => MENU_ACTIONS.save() }] : []);
      if (account) loadGallery(); else boot();
    }
  }
  window.addEventListener('offline', () => setOffline(true));
  window.addEventListener('online', () => checkConnection());

  // ---------------------------------------------------------------- this device: drawings survive reloads, crashes, and airplane mode
  const DRAFT_KEY = 'current';
  function draftStore(mode, act) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('inkling', 1);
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
  const lastUser = () => { try { return localStorage.getItem('inkling.lastUser'); } catch { return null; } };
  async function keepDraft() {
    // Never before the restore check, and not mid-stroke. Previews don't change the canvas, so they don't block it.
    if (!draftChecked || !window.indexedDB || pointer !== null) return;
    const at = revision;
    try {
      if (at === savedRevision || !hasInk()) {
        await draftStore('readwrite', store => store.delete(DRAFT_KEY)); // saved to the library (or blank): nothing to keep
      } else {
        await draftStore('readwrite', store => store.put({ v: 2, at: Date.now(), owner: account?.user?.id || lastUser(),
          title: $('title').value, description: $('description').value, layers: docLayers() }, DRAFT_KEY));
      }
      draftRevision = at;
    } catch { /* private mode or storage full: the beforeunload warning still guards the work */ }
  }
  setInterval(() => { if (revision !== draftRevision) keepDraft(); }, 1500);
  let draftChecked = false;
  async function restoreDraft() {
    if (draftChecked || !window.indexedDB) return;
    draftChecked = true;
    let draft = null;
    try { draft = await draftStore('readonly', store => store.get(DRAFT_KEY)); } catch { return; }
    const me = account?.user?.id || lastUser();
    if (!draft?.layers?.length || (draft.owner && me && draft.owner !== me) || hasInk()) return;
    // Drafts kept before animation was retired: frame 1 is the drawing.
    layers = draft.layers.map(layer => newLayer(layer.name, {
      visible: layer.visible, opacity: layer.opacity, asset: layer.asset || null,
      strokes: (layer.strokes || []).filter(stroke => !stroke.code) }));
    activeId = layers[layers.length - 1].id;
    $('title').value = draft.title || '';
    $('description').value = draft.description || '';
    resyncSeq();
    revision++;
    draftRevision = revision; // it's on this device already; it is not in the library yet
    recount();
    rebuildAll();
    renderSaveKind();
    setView('studio');
    const minutes = Math.round((Date.now() - draft.at) / 60000);
    message('drawing-status', `\u21ba Picked up where you left off (${minutes < 1 ? 'moments' : minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`} ago), kept on this device.`, false,
      [{ label: '\u2190 Your assets', tip: 'Your assets|Start something new. This drawing stays on this device until you replace it.', run: () => setView('home') }]);
  }

  // ---------------------------------------------------------------- install: Inkling on the home screen, like any app
  let installPrompt = null;
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const appleMobile = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  function renderInstall() { $('menu-install').hidden = standalone() || !(installPrompt || appleMobile); }
  window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); installPrompt = event; renderInstall(); });
  window.addEventListener('appinstalled', () => { installPrompt = null; renderInstall(); message('drawing-status', '\ud83d\udcf2 Inkling is on your home screen. It opens even in airplane mode.'); });
  MENU_ACTIONS.install = async () => {
    if (installPrompt) {
      installPrompt.prompt();
      await installPrompt.userChoice.catch(() => null);
      installPrompt = null;
      renderInstall();
    } else {
      message('drawing-status', '\ud83d\udcf2 In Safari, tap Share, then \u201cAdd to Home Screen\u201d. Inkling then opens like an app, even offline.');
    }
  };
  renderInstall();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => { /* no offline shell; online works as before */ }));
  }
  // Home-screen shortcuts: ?focus=1 opens the paper full screen, ?find=1 the search.
  function launchShortcut() {
    const params = new URLSearchParams(location.search);
    if (![...params.keys()].length) return;
    history.replaceState(null, '', location.pathname);
    if (params.get('focus')) setFocus(true);
    else if (params.get('find') && !offline) openFinder();
  }
  let warming = false;
  async function checkConnection() {
    if (!navigator.onLine) { setOffline(true); return; }
    try {
      await api('/api/ready');
      if (offline) setOffline(false);
      $('connection').textContent = 'Library online';
      $('connection').title = '';
      $('connection-dot').classList.add('online');
      if (warming) { warming = false; message('library-status', 'Search is ready.'); loadGallery(); }
    } catch (error) {
      if (error.network) { setOffline(true); setTimeout(checkConnection, 20000); return; } // no route to Inkling: same as airplane mode
      // A fresh server builds its search indexes in the background: say so, and check again shortly.
      const building = /index|minute|demo library/i.test(error.message);
      $('connection').textContent = building ? 'Warming up\u2026' : 'Offline';
      $('connection').title = error.message;
      $('connection-dot').classList.remove('online');
      message('library-status', building ? `${error.message} You can draw meanwhile.` : error.message, !building);
      warming = true;
      setTimeout(checkConnection, building ? 8000 : 20000);
    }
  }
  buildStarters();
  renderTypeFilters();
  renderAssetFilters();
  renderSearchHints();
  rebuildAll();
  renderSaveKind();
  checkConnection();
  boot();
})();
