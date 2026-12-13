/* Model APD (YOLO11n, ONNX) berjalan di Web Worker agar video tetap mulus. */
importScripts('https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.js');
ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';

const SIZE = 640;                     // harus sama dengan imgsz saat konversi model
const WANTED = [0, 1, 2, 3, 5];       // helm, sarung tangan, rompi, sepatu, orang
let session;
const canvas = new OffscreenCanvas(SIZE, SIZE);
const ctx = canvas.getContext('2d', { willReadFrequently: true });

const iou = (a, b) => {
  const w = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
  const h = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
  const i = w * h;
  return i / ((a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - i);
};

async function detect(bitmap) {
  const s = Math.min(SIZE / bitmap.width, SIZE / bitmap.height);
  const w = bitmap.width * s, h = bitmap.height * s;
  const dx = (SIZE - w) / 2, dy = (SIZE - h) / 2;
  ctx.fillStyle = 'rgb(114,114,114)';
  ctx.fillRect(0, 0, SIZE, SIZE);
  ctx.drawImage(bitmap, dx, dy, w, h);
  bitmap.close();

  const px = ctx.getImageData(0, 0, SIZE, SIZE).data;
  const n = SIZE * SIZE, input = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    input[i] = px[i * 4] / 255;
    input[n + i] = px[i * 4 + 1] / 255;
    input[2 * n + i] = px[i * 4 + 2] / 255;
  }
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) });
  const t = out[session.outputNames[0]];          // [1, 4 + jumlah kelas, jumlah kandidat]
  const [, rows, count] = t.dims, d = t.data;

  const found = [];
  for (let i = 0; i < count; i++) {
    let cls = -1, score = 0.4;
    for (let c = 0; c < rows - 4; c++) {
      const v = d[(4 + c) * count + i];
      if (v > score) { score = v; cls = c; }
    }
    if (!WANTED.includes(cls)) continue;
    const cx = d[i], cy = d[count + i], bw = d[2 * count + i], bh = d[3 * count + i];
    found.push({ cls, score,
      x1: (cx - bw / 2 - dx) / s, y1: (cy - bh / 2 - dy) / s,
      x2: (cx + bw / 2 - dx) / s, y2: (cy + bh / 2 - dy) / s });
  }
  found.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const f of found) if (!keep.some((k) => k.cls === f.cls && iou(k, f) > 0.5)) keep.push(f);
  return keep;
}

self.onmessage = async (e) => {
  try {
    if (e.data.type === 'load') {
      session = await ort.InferenceSession.create('apd.onnx', { executionProviders: ['wasm'] });
      self.postMessage({ type: 'ready' });
    } else {
      self.postMessage({ type: 'result', boxes: await detect(e.data.bitmap) });
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err) });
  }
};
