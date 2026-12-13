/* =====================================================
   Sistem Pemantau APD
   - Pose tubuh (MediaPipe) melacak kepala, badan, tangan, dan kaki.
   - Area APD mengikuti gerakan badan, lalu warnanya dicek.
   - Tombol "Kalibrasi" mempelajari warna APD yang sebenarnya.
   ===================================================== */

const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('canvas');                       // hanya untuk menggambar kotak
const ctx = canvas.getContext('2d');
const off = document.createElement('canvas');     // gambar kecil untuk deteksi & analisis warna
const octx = off.getContext('2d', { willReadFrequently: true });

const ITEMS = ['Helm', 'Vest', 'Gloves', 'Shoes'];
const NAMES = { Helm: 'Helm', Vest: 'Rompi', Gloves: 'Sarung Tangan', Shoes: 'Sepatu' };
const label = (k) => NAMES[k];

let model = null;
let loading = false;
let camSession = 0;                   // bertambah setiap kamera dibuka ulang
let shown = null;                     // titik tubuh yang ditampilkan (halus)
let running = false;
let starting = false;
let detectStarted = false;
let facing = 'user';                  // 'user' = depan/webcam, 'environment' = belakang
let mirror = true;                    // cermin hanya untuk kamera depan
let person = null;                    // 33 titik tubuh (koordinat gambar kecil)
let missing = 0;                      // berapa kali berturut-turut orang tidak terlihat
const ema = { Helm: 0, Vest: 0, Gloves: 0, Shoes: 0 };
const on  = { Helm: false, Vest: false, Gloves: false, Shoes: false };
const seen = { Helm: false, Vest: false, Gloves: false, Shoes: false };   // bagian tubuhnya terlihat?
let zonesNow = null;
let stableStatus = 'idle';
let stableCount = 0;
let loggedStatus = null;
const logs = [];
let profile = { Helm: null, Vest: null, Gloves: null, Shoes: null };   // hasil kalibrasi

/* ---------- Warna ---------- */
function rgb2hsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return { h, s: mx ? d / mx : 0, v: mx };
}
const isSkin = (c) => (c.h <= 50 || c.h >= 345) && c.s > 0.15 && c.s < 0.68 && c.v > 0.25;
const hueDist = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

/* Aturan umum bila belum dikalibrasi (sengaja ketat: hitam/putih tidak dihitung) */
const tests = {
  Helm:   (c) => c.s > 0.5 && c.v > 0.4 && !isSkin(c),
  Vest:   (c) => c.v > 0.55 &&
                 ((c.h >= 45 && c.h <= 85 && c.s > 0.5) || (c.h >= 8 && c.h <= 40 && c.s > 0.72)),
  Gloves: (c) => c.s > 0.5 && c.v > 0.35 && !isSkin(c),
  Shoes:  (c) => c.s > 0.5 && c.v > 0.3 && !isSkin(c),
};

/* Aturan berdasarkan hasil kalibrasi */
function matcherFor(k) {
  const p = profile[k];
  if (!p) return tests[k];
  if (p.type === 'white') return (c) => c.s < 0.18 && c.v > 0.78;
  if (p.type === 'black') return (c) => c.v < 0.16;
  const smin = Math.max(0.22, p.s * 0.55);
  const vmin = Math.max(0.2, p.v * 0.55);
  return (c) => c.s >= smin && c.v >= vmin && hueDist(c.h, p.h) <= 18;
}

/* Ambil warna piksel di dalam bentuk (poligon) */
function inside(x, y, poly) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}
function eachPixel(poly, fn) {
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const w = Math.min(off.width, Math.ceil(Math.max(...xs))) - x0;
  const h = Math.min(off.height, Math.ceil(Math.max(...ys))) - y0;
  if (w < 3 || h < 3) return;
  const d = octx.getImageData(x0, y0, w, h).data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!inside(x0 + x + 0.5, y0 + y + 0.5, poly)) continue;
      const i = (y * w + x) * 4;
      fn(rgb2hsv(d[i], d[i + 1], d[i + 2]));
    }
  }
}
function ratioIn(poly, test) {
  let hit = 0, n = 0;
  eachPixel(poly, (c) => { if (test(c)) hit++; n++; });
  return n ? hit / n : 0;
}

/* ---------- Kalibrasi: pelajari warna APD dari zona ---------- */
function learnProfile(zones) {
  const bins = new Array(36).fill(0);
  const sS = new Array(36).fill(0), sV = new Array(36).fill(0);
  let white = 0, black = 0, n = 0;

  zones.forEach((z) => eachPixel(z, (c) => {
    n++;
    if (c.s < 0.15 && c.v > 0.8) white++;
    else if (c.v < 0.15) black++;
    else if (c.s > 0.3 && c.v > 0.3 && !isSkin(c)) {
      const b = Math.floor(c.h / 10) % 36;
      bins[b]++; sS[b] += c.s; sV[b] += c.v;
    }
  }));
  if (!n) return null;

  // jendela 3 bin hue (30 derajat) yang paling ramai
  let best = 0, bestSum = 0;
  for (let b = 0; b < 36; b++) {
    const s = bins[b] + bins[(b + 1) % 36] + bins[(b + 35) % 36];
    if (s > bestSum) { bestSum = s; best = b; }
  }
  const cands = [['hue', bestSum / n], ['white', white / n], ['black', black / n]]
    .sort((a, b) => b[1] - a[1]);
  const [type, share] = cands[0];
  if (share < 0.18) return null;                     // APD terlalu sedikit terlihat di zona
  if (type === 'white') return { type: 'white' };
  if (type === 'black') return { type: 'black' };

  let cnt = 0, sx = 0, sy = 0, ss = 0, sv = 0;
  [(best + 35) % 36, best, (best + 1) % 36].forEach((b) => {
    cnt += bins[b]; ss += sS[b]; sv += sV[b];
    const ang = ((b * 10 + 5) * Math.PI) / 180;
    sx += Math.cos(ang) * bins[b]; sy += Math.sin(ang) * bins[b];
  });
  let h = (Math.atan2(sy, sx) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { type: 'hue', h, s: ss / cnt, v: sv / cnt };
}

function loadProfile() {
  try {
    const raw = localStorage.getItem('apd-profile');
    if (raw) profile = Object.assign({ Helm: null, Vest: null, Gloves: null, Shoes: null }, JSON.parse(raw));
  } catch (e) { /* abaikan */ }
}
function saveProfile() {
  try { localStorage.setItem('apd-profile', JSON.stringify(profile)); } catch (e) { /* abaikan */ }
}

function refreshCalibUI(msg) {
  const has = ITEMS.some((k) => profile[k]);
  $('btnCalibReset').classList.toggle('hidden', !has);
  $('calibNote').textContent = msg || (has
    ? 'Terkalibrasi: ' + ITEMS.filter((k) => profile[k]).map(label).join(', ') +
      '. Kalibrasi ulang bila pencahayaan atau APD berubah.'
    : 'Belum dikalibrasi, memakai deteksi warna umum. Untuk hasil lebih akurat: pakai semua APD, ' +
      'klik Kalibrasi, lalu mundur sampai seluruh badan terlihat (ada hitung mundur 5 detik).');
}

function calibrate() {
  if (!person || !zonesNow) {
    refreshCalibUI('Belum ada orang terdeteksi. Berdiri di depan kamera dengan APD terpasang, lalu klik Kalibrasi lagi.');
    return;
  }
  const ok = [], bad = [];
  ITEMS.forEach((k) => {
    const p = zonesNow[k].length ? learnProfile(zonesNow[k]) : null;
    if (p) { profile[k] = p; ok.push(label(k)); } else bad.push(label(k));
  });
  saveProfile();
  ITEMS.forEach((k) => { ema[k] = 0; on[k] = false; });
  refreshCalibUI(ok.length
    ? 'Terkalibrasi: ' + ok.join(', ') +
      (bad.length ? '. Belum terbaca: ' + bad.join(', ') + ' (pastikan terlihat jelas di dalam kotak).' : '.')
    : 'Tidak ada APD yang terbaca. Pastikan APD berwarna jelas dan terlihat di dalam kotak, lalu coba lagi.');
}

/* ---------- Area APD dari titik tubuh ---------- */
const SKELETON = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28]];

function makeZones(lm) {
  const zones = { Helm: [], Vest: [], Gloves: [], Shoes: [] };
  const vis = (i) => lm[i].v > 0.5 && lm[i].x >= 0 && lm[i].x <= off.width && lm[i].y >= 0 && lm[i].y <= off.height;
  const P = (i) => [lm[i].x, lm[i].y];
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const oval = (c, rx, ry, ang) => Array.from({ length: 16 }, (_, i) => {
    const t = (i / 16) * Math.PI * 2, x = Math.cos(t) * rx, y = Math.sin(t) * ry;
    return [c[0] + x * Math.cos(ang) - y * Math.sin(ang), c[1] + x * Math.sin(ang) + y * Math.cos(ang)];
  });

  const shoulders = vis(11) && vis(12);
  const sw = shoulders ? dist(P(11), P(12)) : dist(P(7), P(8)) * 2.4;   // lebar bahu sebagai ukuran badan

  // Helm: di atas telinga, ikut miring bersama kepala
  if (vis(0)) {
    const ears = mid(P(7), P(8));
    const hw = Math.max(dist(P(7), P(8)), sw * 0.38);
    let ux = 0, uy = -1;
    if (shoulders) {
      const m = mid(P(11), P(12)), d = dist(m, ears) || 1;
      ux = (ears[0] - m[0]) / d; uy = (ears[1] - m[1]) / d;
    }
    const c = [ears[0] + ux * hw * 0.65, ears[1] + uy * hw * 0.65];
    zones.Helm.push(oval(c, hw * 0.68, hw * 0.4, Math.atan2(ux, -uy)));
  }

  // Rompi: dari bahu sampai pinggang
  if (shoulders) {
    const l = P(11), r = P(12);
    const down = (p) => [p[0], p[1] + sw * 1.3];       // pinggul di luar layar: perkirakan
    const hl = vis(23) ? P(23) : down(l), hr = vis(24) ? P(24) : down(r);
    zones.Vest.push([mix(l, r, 0.12), mix(l, r, 0.88), mix(mix(r, hr, 0.85), mix(l, hl, 0.85), 0.08),
      mix(mix(l, hl, 0.85), mix(r, hr, 0.85), 0.08)]);
  }

  // Sarung tangan: di telapak tiap tangan
  [[15, 17, 19], [16, 18, 20]].forEach(([w, pinky, index]) => {
    if (!vis(w)) return;
    const c = mix(P(w), mid(P(pinky), P(index)), 0.75);
    zones.Gloves.push(oval(c, sw * 0.17, sw * 0.17, 0));
  });

  // Sepatu: antara tumit dan ujung kaki
  [[27, 29, 31], [28, 30, 32]].forEach(([ankle, heel, toe]) => {
    if (!vis(ankle)) return;
    const c = mid(P(heel), P(toe));
    const len = Math.max(dist(P(heel), P(toe)), sw * 0.3);
    zones.Shoes.push(oval(c, len * 0.65, sw * 0.14, Math.atan2(lm[toe].y - lm[heel].y, lm[toe].x - lm[heel].x)));
  });

  return zones;
}

/* ---------- Kamera ---------- */
function stopStream() {
  if (video.srcObject) {
    video.srcObject.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  }
}

async function startCamera() {
  if (starting) return;
  starting = true;
  const msg = $('overlayMsg');
  msg.classList.remove('hide');
  msg.querySelector('p').textContent = 'Membuka kamera...';
  $('btnCam').style.display = 'none';

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    msg.querySelector('p').textContent =
      'Kamera tidak didukung. Buka lewat localhost atau https di Chrome/Edge/Safari.';
    $('btnCam').style.display = '';
    starting = false;
    return;
  }

  try {
    stopStream();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: facing }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();

    const vw = video.videoWidth || 640, vh = video.videoHeight || 480;
    const sc = Math.min(1, 640 / Math.max(vw, vh));
    canvas.width = Math.round(vw * sc);
    canvas.height = Math.round(vh * sc);
    off.width = Math.max(80, Math.round(canvas.width / 2));       // gambar kecil = cepat
    off.height = Math.max(60, Math.round(canvas.height / 2));
    document.querySelector('.screen').style.aspectRatio = vw + ' / ' + vh;

    const settings = stream.getVideoTracks()[0].getSettings();
    mirror = settings.facingMode ? settings.facingMode !== 'environment' : facing === 'user';
    video.classList.toggle('mirror', mirror);
    $('camBadge').textContent = mirror ? 'Kamera depan' : 'Kamera belakang';
    $('camBadge').classList.remove('hidden');

    camSession++; person = null; shown = null; zonesNow = null; missing = 0;
    ITEMS.forEach((k) => { ema[k] = 0; on[k] = false; });
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setStatus('none'); renderRows(false);

    msg.classList.add('hide');
    running = true;
    if (!detectStarted) { detectStarted = true; detectLoop(); }
    loadModel();
    checkSwitchButton();
  } catch (e) {
    const why = e && e.name === 'NotAllowedError' ? 'Izin kamera ditolak. Klik ikon gembok di samping alamat, pilih Izinkan Kamera, lalu coba lagi.'
      : e && e.name === 'NotFoundError' ? 'Kamera tidak ditemukan.'
      : e && e.name === 'NotReadableError' ? 'Kamera sedang dipakai aplikasi lain. Tutup aplikasi itu lalu coba lagi.'
      : 'Kamera tidak bisa dibuka. Pastikan halaman dibuka lewat localhost atau https.';
    msg.querySelector('p').textContent = why;
    $('btnCam').style.display = '';
    $('btnCam').textContent = 'Coba Lagi';
    running = false;
  }
  starting = false;
}

async function checkSwitchButton() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    $('btnSwitch').classList.toggle('hidden', devs.filter((d) => d.kind === 'videoinput').length < 2);
  } catch (e) { /* abaikan */ }
}

async function switchCamera() {
  const prev = facing;
  facing = facing === 'user' ? 'environment' : 'user';
  await startCamera();
  if (!running) { facing = prev; await startCamera(); }
}

async function loadModel() {
  if (model || loading) return;
  loading = true;
  $('modelState').textContent = 'Model: memuat...';
  try {
    const base = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
    const vision = await import(base + '/vision_bundle.mjs');
    const files = await vision.FilesetResolver.forVisionTasks(base + '/wasm');
    const create = (delegate) => vision.PoseLandmarker.createFromOptions(files, {
      baseOptions: {
        modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
        delegate,
      },
      runningMode: 'VIDEO',
      numPoses: 1,
    });
    model = await create('GPU').catch(() => create('CPU'));
    $('modelState').textContent = 'Model: siap';
  } catch (e) {
    console.error(e);
    $('modelState').textContent = 'Model: gagal dimuat (cek internet)';
  }
  loading = false;
}

/* ---------- Deteksi: mengikuti frame video ---------- */
function detectLoop() {
  if (!running || !model || video.readyState < 2) {
    setTimeout(detectLoop, 250);
    return;
  }
  const t0 = performance.now();
  try {
    octx.drawImage(video, 0, 0, off.width, off.height);
    const res = model.detectForVideo(off, t0);
    const pose = res.landmarks && res.landmarks[0];
    if (pose) {
      person = pose.map((p) => ({ x: p.x * off.width, y: p.y * off.height, v: p.visibility ?? 1 }));
      missing = 0;
    } else if (++missing >= 3) {
      person = null;                                  // baru dianggap hilang setelah 3x berturut-turut
    }
    analyze();
  } catch (e) { console.error(e); }
  setTimeout(detectLoop, Math.max(15, 60 - (performance.now() - t0)));
}

/* ---------- Kotak digambar tiap frame layar dan meluncur mengikuti orang ---------- */
let lastFrame = 0;
function renderLoop(now) {
  const dt = Math.min(100, now - lastFrame);
  lastFrame = now;
  if (!person) shown = null;
  else if (!shown) shown = person.map((p) => ({ ...p }));
  else {
    const a = 1 - Math.exp(-dt / 60);                 // kecepatan sama di layar 60 Hz maupun 120 Hz
    shown = shown.map((p, i) => ({
      x: p.x + (person[i].x - p.x) * a, y: p.y + (person[i].y - p.y) * a, v: person[i].v,
    }));
  }
  drawOverlay();
  requestAnimationFrame(renderLoop);
}

/* ---------- Analisis APD ---------- */
function analyze() {
  if (!person) {
    zonesNow = null;
    ITEMS.forEach((k) => { ema[k] = 0; on[k] = false; });
    setStatus('none');
    renderRows(false);
    return;
  }
  zonesNow = makeZones(person);
  const thr = (48 - parseInt($('sens').value, 10)) / 100;   // slider kanan = lebih peka

  ITEMS.forEach((k) => {
    seen[k] = zonesNow[k].length > 0;
    if (!seen[k]) { ema[k] = 0; on[k] = false; return; }
    const test = matcherFor(k);
    const r = Math.min(...zonesNow[k].map((z) => ratioIn(z, test)));   // kedua tangan/kaki harus lolos
    ema[k] = ema[k] * 0.55 + r * 0.45;
    if (!on[k] && ema[k] > thr) on[k] = true;                 // histeresis anti kedip
    else if (on[k] && ema[k] < thr * 0.7) on[k] = false;
  });

  const all = ITEMS.every((k) => on[k]);
  const none = ITEMS.every((k) => !on[k]);
  setStatus(all ? 'ok' : none ? 'bad' : 'part');
  renderRows(true);
}

function setStatus(s) {
  if (s === stableStatus) { stableCount++; } else { stableStatus = s; stableCount = 1; }
  if (stableCount < 4) return;

  const lamp = $('lamp');
  lamp.className = 'lamp';
  const txt = $('statusText'), sub = $('statusSub');
  const miss = ITEMS.filter((k) => !on[k]).map(label);

  if (s === 'ok') {
    lamp.classList.add('green');
    txt.textContent = 'Patuh'; sub.textContent = 'Semua APD terdeteksi lengkap.';
  } else if (s === 'part') {
    lamp.classList.add('yellow');
    txt.textContent = 'Belum Lengkap'; sub.textContent = 'Belum terdeteksi: ' + miss.join(', ');
  } else if (s === 'bad') {
    lamp.classList.add('red');
    txt.textContent = 'Tidak Patuh'; sub.textContent = 'Tidak ada APD yang terdeteksi.';
  } else {
    txt.textContent = model ? 'Tidak Ada Orang' : 'Menunggu';
    sub.textContent = model ? 'Belum ada orang di depan kamera.' : 'Model sedang dimuat...';
  }

  if (s !== loggedStatus && s !== 'none') {
    loggedStatus = s;
    addLog(s, s === 'ok' ? 'Patuh, APD lengkap' : s === 'part' ? 'Kurang: ' + miss.join(', ') : 'Tidak ada APD');
  } else if (s === 'none') {
    loggedStatus = null;
  }
}

function renderRows(hasPerson) {
  ITEMS.forEach((k) => {
    const row = $('row' + k), tag = $('tag' + k), bar = $('bar' + k);
    row.classList.remove('ok', 'no');
    if (!hasPerson) { tag.textContent = '-'; bar.style.width = '0%'; return; }
    if (!seen[k]) { tag.textContent = 'BELUM TERLIHAT'; bar.style.width = '0%'; return; }
    row.classList.add(on[k] ? 'ok' : 'no');
    tag.textContent = on[k] ? 'ADA' : 'TIDAK ADA';
    bar.style.width = Math.min(100, Math.round(ema[k] * 250)) + '%';
  });
}

/* ---------- Gambar yang menempel di badan ---------- */
function drawOverlay() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!shown) return;

  const k = canvas.width / off.width;
  const X = (x) => (mirror ? canvas.width - x * k : x * k);   // video dicerminkan lewat CSS
  const fs = Math.max(11, Math.round(canvas.width / 52));
  ctx.lineCap = ctx.lineJoin = 'round';

  ctx.strokeStyle = 'rgba(255,255,255,.55)';
  ctx.lineWidth = 2;
  SKELETON.forEach(([a, b]) => {
    if (shown[a].v <= 0.5 || shown[b].v <= 0.5) return;
    ctx.beginPath();
    ctx.moveTo(X(shown[a].x), shown[a].y * k);
    ctx.lineTo(X(shown[b].x), shown[b].y * k);
    ctx.stroke();
  });

  const zones = makeZones(shown);
  ITEMS.forEach((item) => {
    const color = on[item] ? '#16a34a' : '#dc2626';
    zones[item].forEach((poly, i) => {
      const pts = poly.map(([x, y]) => [X(x), y * k]);
      const n = pts.length;
      const m = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      ctx.beginPath();                                  // sudut dibulatkan agar tidak kaku
      ctx.moveTo(...m(pts[n - 1], pts[0]));
      pts.forEach((p, j) => ctx.quadraticCurveTo(...p, ...m(p, pts[(j + 1) % n])));
      ctx.closePath();
      ctx.fillStyle = color + '40';
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.stroke();
      if (i === 0) {
        const text = label(item) + (on[item] ? ' ✓' : ' ✗');
        ctx.font = '600 ' + fs + 'px Inter, sans-serif';
        const tx = Math.min(...pts.map((p) => p[0]));
        const ty = Math.max(fs + 4, Math.min(...pts.map((p) => p[1])) - 6);
        ctx.fillStyle = color;
        ctx.fillRect(tx, ty - fs - 3, ctx.measureText(text).width + 10, fs + 7);
        ctx.fillStyle = '#fff';
        ctx.fillText(text, tx + 5, ty);
      }
    });
  });
}

/* ---------- Riwayat ---------- */
function addLog(status, text) {
  logs.unshift({ time: new Date().toTimeString().slice(0, 8), status, text });
  if (logs.length > 30) logs.pop();
  renderLog();
}
function renderLog() {
  const ul = $('log');
  if (!logs.length) { ul.innerHTML = '<li class="empty">Belum ada riwayat.</li>'; return; }
  ul.innerHTML = logs.map((l) =>
    `<li class="${l.status === 'ok' ? 'good' : 'bad'}"><time>${l.time}</time><b>${l.text}</b></li>`
  ).join('');
}

/* ---------- Tombol & mulai otomatis ---------- */
$('btnCam').addEventListener('click', startCamera);
$('btnSwitch').addEventListener('click', switchCamera);
$('btnClear').addEventListener('click', () => { logs.length = 0; renderLog(); });
$('btnCalib').addEventListener('click', () => {
  const btn = $('btnCalib');
  let left = 5;
  btn.disabled = true;
  btn.textContent = left + '...';
  const timer = setInterval(() => {
    if (--left) { btn.textContent = left + '...'; return; }
    clearInterval(timer);
    btn.disabled = false;
    btn.textContent = 'Kalibrasi';
    calibrate();
  }, 1000);
});
$('btnCalibReset').addEventListener('click', () => {
  profile = { Helm: null, Vest: null, Gloves: null, Shoes: null };
  saveProfile();
  ITEMS.forEach((k) => { ema[k] = 0; on[k] = false; });
  refreshCalibUI();
});
window.addEventListener('beforeunload', () => { running = false; stopStream(); });

// Hemat baterai: hentikan kamera saat tab disembunyikan, nyalakan lagi saat kembali
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { running = false; stopStream(); }
  else if (!running && !starting) { startCamera(); }
});

loadProfile();
refreshCalibUI();
requestAnimationFrame(renderLoop);
startCamera();   // langsung buka kamera saat halaman dimuat
