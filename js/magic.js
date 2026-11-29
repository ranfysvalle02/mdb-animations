const TASKS_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18';
const MAGIC_TOUCH_MODEL = 'https://storage.googleapis.com/mediapipe-models/interactive_segmenter/magic_touch/float32/1/magic_touch.tflite';

let segmenterPromise = null;

async function getSegmenter() {
  if (window.__UNDERDRAW_SEGMENTER) return window.__UNDERDRAW_SEGMENTER;
  if (!segmenterPromise) {
    segmenterPromise = (async () => {
      const { FilesetResolver, InteractiveSegmenter } = await import(`${TASKS_CDN}/vision_bundle.mjs`);
      const vision = await FilesetResolver.forVisionTasks(`${TASKS_CDN}/wasm`);
      for (const delegate of ['GPU', 'CPU']) {
        try {
          return await InteractiveSegmenter.createFromOptions(vision, {
            baseOptions: { modelAssetPath: MAGIC_TOUCH_MODEL, delegate },
            outputCategoryMask: false,
            outputConfidenceMasks: true,
          });
        } catch {
          if (delegate === 'CPU') throw new Error('MagicTouch failed to initialize.');
        }
      }
    })().catch(err => {
      segmenterPromise = null;
      throw err;
    });
  }
  return segmenterPromise;
}

// Fast local region-grow fallback when offline or CDN is unreachable.
function floodRegionMask(sourceCanvas, normX, normY) {
  const w = Math.min(320, sourceCanvas.width);
  const h = Math.max(1, Math.round(sourceCanvas.height * (w / sourceCanvas.width)));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(sourceCanvas, 0, 0, w, h);
  const px = g.getImageData(0, 0, w, h).data;
  const sx = Math.max(0, Math.min(w - 1, Math.round(normX * w)));
  const sy = Math.max(0, Math.min(h - 1, Math.round(normY * h)));
  const sIdx = (sy * w + sx) * 4;
  const [sr, sg, sb, sa] = [px[sIdx], px[sIdx + 1], px[sIdx + 2], px[sIdx + 3]];
  const mask = new Float32Array(w * h);
  const seen = new Uint8Array(w * h);
  const q = [sy * w + sx];
  seen[q[0]] = 1;
  const tol = 46;
  for (let head = 0; head < q.length; head++) {
    const i = q[head];
    const p = i * 4;
    const dist = Math.hypot(px[p] - sr, px[p + 1] - sg, px[p + 2] - sb, px[p + 3] - sa);
    if (dist > tol) continue;
    mask[i] = 1 - Math.min(0.4, dist / (tol * 2));
    const x = i % w, y = (i - x) / w;
    if (x > 0 && !seen[i - 1]) { seen[i - 1] = 1; q.push(i - 1); }
    if (x + 1 < w && !seen[i + 1]) { seen[i + 1] = 1; q.push(i + 1); }
    if (y > 0 && !seen[i - w]) { seen[i - w] = 1; q.push(i - w); }
    if (y + 1 < h && !seen[i + w]) { seen[i + w] = 1; q.push(i + w); }
  }
  return { mask, width: w, height: h, fallback: true };
}

export async function segmentAtPoint(sourceCanvas, normX, normY) {
  const x = Math.max(0.001, Math.min(0.999, normX));
  const y = Math.max(0.001, Math.min(0.999, normY));
  try {
    const segmenter = await getSegmenter();
    let out = null;
    segmenter.segment(sourceCanvas, { keypoint: { x, y } }, result => {
      const cm = result.confidenceMasks?.[0];
      if (cm) {
        out = {
          mask: new Float32Array(cm.getAsFloat32Array()),
          width: cm.width,
          height: cm.height,
          fallback: false,
        };
      } else if (result.categoryMask) {
        const cat = result.categoryMask.getAsUint8Array();
        const mask = new Float32Array(cat.length);
        for (let i = 0; i < cat.length; i++) mask[i] = cat[i] === 0 ? 1.0 : 0.0;
        out = { mask, width: result.categoryMask.width, height: result.categoryMask.height, fallback: false };
      }
    });
    if (out) return out;
  } catch {
    // Offline or CDN blocked: fall back to local region segmentation.
  }
  return floodRegionMask(sourceCanvas, x, y);
}

export function maskConfidenceAt(mask, mw, mh, normX, normY) {
  const mx = Math.max(0, Math.min(mw - 1, Math.round(normX * (mw - 1))));
  const my = Math.max(0, Math.min(mh - 1, Math.round(normY * (mh - 1))));
  return mask[my * mw + mx] || 0;
}

export function buildMaskHighlight(mask, mw, mh, outW, outH) {
  const small = document.createElement('canvas');
  small.width = mw;
  small.height = mh;
  const sg = small.getContext('2d');
  const img = sg.createImageData(mw, mh);
  const d = img.data;
  let count = 0;
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      const i = y * mw + x;
      const on = mask[i] >= 0.45;
      if (!on) continue;
      count++;
      const edge = x === 0 || x === mw - 1 || y === 0 || y === mh - 1
        || mask[i - 1] < 0.45 || mask[i + 1] < 0.45 || mask[i - mw] < 0.45 || mask[i + mw] < 0.45;
      const p = i * 4;
      d[p] = edge ? 109 : 139;
      d[p + 1] = edge ? 40 : 92;
      d[p + 2] = edge ? 217 : 246;
      d[p + 3] = edge ? 235 : 72;
    }
  }
  sg.putImageData(img, 0, 0);
  const out = document.createElement('canvas');
  out.width = outW;
  out.height = outH;
  out.getContext('2d').drawImage(small, 0, 0, outW, outH);
  return { canvas: out, count };
}

export function extractCutoutCanvas(sourceCanvas, mask, mw, mh, { threshold = 0.42, feather = 0.18 } = {}) {
  const w = sourceCanvas.width, h = sourceCanvas.height;
  // Upsample confidence mask smoothly via canvas bilinear scaling
  const alphaMask = document.createElement('canvas');
  alphaMask.width = mw;
  alphaMask.height = mh;
  const ag = alphaMask.getContext('2d');
  const aImg = ag.createImageData(mw, mh);
  for (let i = 0; i < mask.length; i++) {
    const a = Math.max(0, Math.min(1, (mask[i] - threshold) / Math.max(0.05, feather)));
    aImg.data[i * 4 + 3] = Math.round(a * 255);
  }
  ag.putImageData(aImg, 0, 0);

  const scaledMask = document.createElement('canvas');
  scaledMask.width = w;
  scaledMask.height = h;
  scaledMask.getContext('2d').drawImage(alphaMask, 0, 0, w, h);
  const mData = scaledMask.getContext('2d').getImageData(0, 0, w, h).data;

  const srcData = sourceCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const full = document.createElement('canvas');
  full.width = w;
  full.height = h;
  const fg = full.getContext('2d');
  const outImg = fg.createImageData(w, h);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const ma = mData[p + 3];
      if (ma < 10) continue;
      const a = Math.round(srcData[p + 3] * (ma / 255));
      if (a < 8) continue;
      outImg.data[p] = srcData[p];
      outImg.data[p + 1] = srcData[p + 1];
      outImg.data[p + 2] = srcData[p + 2];
      outImg.data[p + 3] = a;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < x0 || y1 < y0) return null;
  fg.putImageData(outImg, 0, 0);
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const cropped = document.createElement('canvas');
  cropped.width = cw;
  cropped.height = ch;
  cropped.getContext('2d').drawImage(full, x0, y0, cw, ch, 0, 0, cw, ch);
  return {
    canvas: cropped,
    box: { x: x0 / w, y: y0 / h, w: cw / w, h: ch / h },
  };
}

export function selectStrokesInMask(layer, mask, mw, mh) {
  const picked = [];
  for (const stroke of layer.strokes) {
    if (stroke.erase || !stroke.points.length) continue;
    let inside = 0;
    for (const p of stroke.points) {
      if (maskConfidenceAt(mask, mw, mh, p.x, p.y) >= 0.42) inside++;
    }
    if (inside / stroke.points.length >= 0.45) picked.push(stroke);
  }
  return picked;
}
