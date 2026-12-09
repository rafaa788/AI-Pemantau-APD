/* =====================================================
   Sistem Pemantau APD
   - Video ditampilkan langsung oleh browser (mulus, tidak lag).
   - Deteksi orang (COCO-SSD) jalan terpisah di gambar kecil,
     tidak pernah menghentikan tampilan.
   - Zona kepala / dada / tangan dicek warnanya.
   - Tombol "Kalibrasi" mempelajari warna APD yang sebenarnya,
     sehingga jauh lebih akurat daripada tebak warna umum.
   ===================================================== */

const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('canvas');                       // hanya untuk menggambar kotak
const ctx = canvas.getContext('2d');
const off = document.createElement('canvas');     // gambar kecil untuk deteksi & analisis warna
const octx = off.getContext('2d', { willReadFrequently: true });

const ITEMS = ['Helm', 'Vest', 'Gloves'];
const NAMES = { Helm: 'Helm', Vest: 'Rompi', Gloves: 'Sarung Tangan' };
const label = (k) => NAMES[k];

let model = null;
let running = false;
let starting = false;
let detectStarted = false;
let facing = 'user';                  // 'user' = depan/webcam, 'environment' = belakang
let mirror = true;                    // cermin hanya untuk kamera depan
let person = null;                    // kotak orang (koordinat gambar kecil)
let missing = 0;                      // berapa kali berturut-turut orang tidak terlihat
const ema = { Helm: 0, Vest: 0, Gloves: 0 };
const on  = { Helm: false, Vest: false, Gloves: false };
let zonesNow = null;
let stableStatus = 'idle';
let stableCount = 0;
let loggedStatus = null;
const logs = [];
let profile = { Helm: null, Vest: null, Gloves: null };   // hasil kalibrasi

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

/* Persentase piksel di zona yang cocok dengan aturan warna */
function ratioIn(rect, test) {
  const x = Math.max(0, Math.floor(rect[0]));
  const y = Math.max(0, Math.floor(rect[1]));
  const w = Math.min(off.width - x, Math.floor(rect[2]));
  const h = Math.min(off.height - y, Math.floor(rect[3]));
  if (w < 4 || h < 4) return 0;
  const d = octx.getImageData(x, y, w, h).data;
  let hit = 0, n = 0;
  for (let i = 0; i < d.length; i += 8) {            // ambil tiap 2 piksel agar cepat
    if (test(rgb2hsv(d[i], d[i + 1], d[i + 2]))) hit++;
    n++;
  }
  return n ? hit / n : 0;
}

/* ---------- Kalibrasi: pelajari warna APD dari zona ---------- */
function learnProfile(zones) {
  const bins = new Array(36).fill(0);
  const sS = new Array(36).fill(0), sV = new Array(36).fill(0);
  let white = 0, black = 0, n = 0;

  zones.forEach((z) => {
    const x = Math.max(0, Math.floor(z[0])), y = Math.max(0, Math.floor(z[1]));
    const w = Math.min(off.width - x, Math.floor(z[2]));
    const h = Math.min(off.height - y, Math.floor(z[3]));
    if (w < 4 || h < 4) return;
    const d = octx.getImageData(x, y, w, h).data;
    for (let i = 0; i < d.length; i += 4) {
      const c = rgb2hsv(d[i], d[i + 1], d[i + 2]);
      n++;
      if (c.s < 0.15 && c.v > 0.8) white++;
      else if (c.v < 0.15) black++;
      else if (c.s > 0.3 && c.v > 0.3 && !isSkin(c)) {
        const b = Math.floor(c.h / 10) % 36;
        bins[b]++; sS[b] += c.s; sV[b] += c.v;
      }
    }
  });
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
    if (raw) profile = Object.assign({ Helm: null, Vest: null, Gloves: null }, JSON.parse(raw));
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
      'berdiri tegak dengan tangan terlihat, lalu klik Kalibrasi.');
}

function calibrate() {
  if (!person || !zonesNow) {
    refreshCalibUI('Belum ada orang terdeteksi. Berdiri di depan kamera dengan APD terpasang, lalu klik Kalibrasi lagi.');
    return;
  }
  const ok = [], bad = [];
  ITEMS.forEach((k) => {
    const p = learnProfile(zonesNow[k]);
    if (p) { profile[k] = p; ok.push(label(k)); } else bad.push(label(k));
  });
  saveProfile();
  ITEMS.forEach((k) => { ema[k] = 0; on[k] = false; });
  refreshCalibUI(ok.length
    ? 'Terkalibrasi: ' + ok.join(', ') +
      (bad.length ? '. Belum terbaca: ' + bad.join(', ') + ' (pastikan terlihat jelas di dalam kotak).' : '.')
    : 'Tidak ada APD yang terbaca. Pastikan APD berwarna jelas dan terlihat di dalam kotak, lalu coba lagi.');
}

/* ---------- Zona tubuh dari kotak orang ---------- */
function makeZones(b) {
  const [x, y, w, h] = b;
  const cut = y + h > off.height * 0.95;             // badan terpotong bawah layar (webcam laptop)
  if (cut) {
    return {
      Helm:   [[x + w * 0.25, y - h * 0.02, w * 0.5, h * 0.24]],
      Vest:   [[x + w * 0.2, y + h * 0.36, w * 0.6, h * 0.30]],
      Gloves: [[x, y + h * 0.55, w * 0.24, h * 0.42], [x + w * 0.76, y + h * 0.55, w * 0.24, h * 0.42]],
    };
  }
  return {
    Helm:   [[x + w * 0.25, y - h * 0.01, w * 0.5, h * 0.12]],
    Vest:   [[x + w * 0.2, y + h * 0.19, w * 0.6, h * 0.26]],
    Gloves: [[x, y + h * 0.36, w * 0.26, h * 0.22], [x + w * 0.74, y + h * 0.36, w * 0.26, h * 0.22]],
  };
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

    person = null; zonesNow = null; missing = 0;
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
  if (model) return;
  $('modelState').textContent = 'Model: memuat...';
  try {
    model = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
    // pemanasan: kompilasi sekali di awal agar tidak tersendat saat pertama dipakai
    octx.clearRect(0, 0, off.width, off.height);
    await model.detect(off, 1, 0.9);
    $('modelState').textContent = 'Model: siap';
  } catch (e) {
    model = null;
    $('modelState').textContent = 'Model: gagal dimuat (cek internet)';
  }
}

/* ---------- Deteksi: jalan terpisah, tidak pernah menahan tampilan video ---------- */
async function detectLoop() {
  if (!running || !model || video.readyState < 2) {
    setTimeout(detectLoop, 250);
    return;
  }
  const t0 = performance.now();
  try {
    octx.drawImage(video, 0, 0, off.width, off.height);
    const res = await model.detect(off, 5, 0.5);
    const people = res.filter((r) => r.class === 'person');
    if (people.length) {
      const b = people.sort((a, c) => c.bbox[2] * c.bbox[3] - a.bbox[2] * a.bbox[3])[0].bbox;
      person = person ? person.map((v, i) => v * 0.5 + b[i] * 0.5) : b.slice();   // haluskan gerak kotak
      missing = 0;
    } else if (++missing >= 3) {
      person = null;                                  // baru dianggap hilang setelah 3x berturut-turut
    }
    analyze();
    drawOverlay();
  } catch (e) { /* lewati bila gagal */ }
  const spent = performance.now() - t0;
  setTimeout(detectLoop, Math.max(60, 150 - spent));  // beri napas ke tampilan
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
    const test = matcherFor(k);
    const r = Math.max(...zonesNow[k].map((z) => ratioIn(z, test)));
    ema[k] = ema[k] * 0.55 + r * 0.45;
    if (!on[k] && ema[k] > thr) on[k] = true;                 // histeresis anti kedip
    else if (on[k] && ema[k] < thr * 0.7) on[k] = false;
  });

  const all = on.Helm && on.Vest && on.Gloves;
  const none = !on.Helm && !on.Vest && !on.Gloves;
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
    row.classList.add(on[k] ? 'ok' : 'no');
    tag.textContent = on[k] ? 'ADA' : 'TIDAK ADA';
    bar.style.width = Math.min(100, Math.round(ema[k] * 250)) + '%';
  });
}

/* ---------- Kotak di atas video (hanya digambar tiap selesai deteksi) ---------- */
function drawOverlay() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!person) return;

  const k = canvas.width / off.width;
  const X = (x, w) => (mirror ? canvas.width - (x + w) * k : x * k);   // video dicerminkan lewat CSS
  const fs = Math.max(11, Math.round(canvas.width / 52));

  const [px, py, pw, ph] = person;
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,.65)';
  ctx.setLineDash([6, 5]);
  ctx.lineWidth = 1.5;
  ctx.strokeRect(X(px, pw), py * k, pw * k, ph * k);
  ctx.restore();

  if (!zonesNow) return;
  ITEMS.forEach((item) => {
    const color = on[item] ? '#16a34a' : '#dc2626';
    zonesNow[item].forEach((z, i) => {
      const rx = X(z[0], z[2]), ry = z[1] * k, rw = z[2] * k, rh = z[3] * k;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      ctx.strokeRect(rx, ry, rw, rh);
      if (i === 0) {
        const text = label(item) + (on[item] ? ' ✓' : ' ✗');
        ctx.font = '600 ' + fs + 'px Inter, sans-serif';
        const tw = ctx.measureText(text).width + 12;
        const ty = Math.max(0, ry - (fs + 8));
        ctx.fillStyle = color;
        ctx.fillRect(rx, ty, tw, fs + 8);
        ctx.fillStyle = '#fff';
        ctx.fillText(text, rx + 6, ty + fs + 1);
      }
      ctx.restore();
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
$('btnCalib').addEventListener('click', calibrate);
$('btnCalibReset').addEventListener('click', () => {
  profile = { Helm: null, Vest: null, Gloves: null };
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
startCamera();   // langsung buka kamera saat halaman dimuat
