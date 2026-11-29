import { $, S, W, H, ctx, hiRes, fn } from './core.js';

export const inked = layer => !!layer.raster || layer.strokes.some(stroke => !stroke.erase);
export const hasInk = (stack = S.layers) => stack.some(layer => layer.visible && inked(layer));
fn.hasInk = hasInk;

export function pointBounds(strokes) {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const stroke of strokes) {
    for (const p of stroke.points) {
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
  }
  return x1 >= x0 ? { x0, y0, x1, y1 } : null;
}

export const docStack = stack => stack.map(({ name, visible, opacity, strokes, asset, raster }) => ({
  name, visible, opacity, strokes, ...(asset ? { asset } : {}), ...(raster ? { raster } : {}),
}));
export const docLayers = () => docStack(S.layers);
export const copyStack = stack => stack.map(layer => ({ ...layer, strokes: layer.strokes.slice() }));

export function layerCanvas(id) {
  let sheet = S.layerCanvases.get(id);
  if (!sheet) {
    sheet = document.createElement('canvas');
    hiRes(sheet);
    S.layerCanvases.set(id, sheet);
  }
  return sheet;
}

export function paintPoint(c, stroke, point, previous) {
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

export function withMode(c, stroke, paint) {
  c.save();
  // An eraser cuts through its own layer only, like the server renderer.
  c.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over';
  paint();
  c.restore();
}

export function drawStroke(c, stroke) {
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
export function rasterImage(id) {
  let entry = rasterImages.get(id);
  if (!entry) {
    entry = { img: new Image(), ready: false };
    entry.img.onload = () => {
      entry.ready = true;
      S.layers.filter(layer => layer.raster?.id === id).forEach(renderLayer);
      scheduleComposite();
    };
    entry.img.src = id.startsWith('data:') ? id : `/api/rasters/${id}`;
    rasterImages.set(id, entry);
  }
  return entry.ready ? entry.img : null;
}

export function paintLayer(c, layer) {
  const img = layer.raster ? rasterImage(layer.raster.id) : null;
  if (img) {
    const r = layer.raster;
    c.drawImage(img, r.x * W, r.y * H, r.w * W, r.h * H);
  }
  layer.strokes.forEach(stroke => drawStroke(c, stroke));
}

export function renderLayer(layer) {
  const c = layerCanvas(layer.id).getContext('2d');
  c.clearRect(0, 0, W, H);
  paintLayer(c, layer);
}

const scratch = document.createElement('canvas');
const sctx = hiRes(scratch);

export function paintStack(c, stack) {
  for (const layer of stack) {
    if (!layer.visible) continue;
    sctx.clearRect(0, 0, W, H);
    paintLayer(sctx, layer);
    c.globalAlpha = layer.opacity;
    c.drawImage(scratch, 0, 0, W, H);
  }
  c.globalAlpha = 1;
}

export function frameImage(stack, width = W) {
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

export function paintArtwork(c) {
  c.fillStyle = '#ffffff';
  c.fillRect(0, 0, W, H);
  for (const layer of S.layers) {
    if (!layer.visible) continue;
    c.globalAlpha = layer.opacity;
    c.drawImage(layerCanvas(layer.id), 0, 0, W, H);
  }
  c.globalAlpha = 1;
}

export function composite() {
  S.compositeQueued = false;
  paintArtwork(ctx);
  updateControls();
}

export function scheduleComposite() {
  if (S.compositeQueued) return;
  S.compositeQueued = true;
  requestAnimationFrame(composite);
}

export const canvasIsBlank = () => S.layers.every(layer => !layer.strokes.length && !layer.raster);

export function rebuildAll() {
  if (canvasIsBlank()) S.startersDismissed = false;
  S.layers.forEach(renderLayer);
  for (const id of S.layerCanvases.keys()) if (!S.layers.some(layer => layer.id === id)) S.layerCanvases.delete(id);
  composite();
  fn.renderLayersPanel?.();
  fn.renderStarters?.();
}

export function updateControls() {
  document.body.classList.toggle('has-ink', !canvasIsBlank());
  fn.renderAuthorship?.();
  $('undo').disabled = !S.undoStack.length;
  $('redo').disabled = !S.redoStack.length;
}

export function madeBy(stack) {
  const counts = { hand: 0, ai: 0, kit: 0, placed: 0, placedAi: 0 };
  for (const layer of stack) {
    if (!layer.visible) continue;
    for (const stroke of layer.strokes) {
      if (stroke.erase) continue;
      counts[layer.asset ? 'placed' : stroke.ai ? 'ai' : stroke.kit ? 'kit' : 'hand']++;
      if (layer.asset && stroke.ai) counts.placedAi++;
    }
  }
  return counts;
}
