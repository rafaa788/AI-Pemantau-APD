/* =====================================================
   Sistem Pemantau APD
   Alur: kamera -> COCO-SSD cari orang -> bagi tubuh jadi
   zona (kepala / dada / tangan) -> analisis warna HSV
   -> status Helm, Rompi, Sarung Tangan.
   Kamera otomatis menyala; di HP bisa ganti depan/belakang.
   ===================================================== */

const video = document.getElementById('video');
const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });
const off = document.createElement('canvas');          // kanvas kecil untuk analisis warna
const octx = off.getContext('2d', { willReadFrequently: true });

const $ = (id) => document.getElementById(id);
const ITEMS = ['Helm', 'Vest', 'Gloves'];

let model = null;
let running = false;
let loopStarted = false;
let starting = false;
let facing = 'user';                  // 'user' = depan/webcam, 'environment' = belakang
let mirror = true;                    // cermin hanya untuk kamera depan
let lastDetect = 0;
let person = null;                    // kotak orang terakhir
const ema = { Helm: 0, Vest: 0, Gloves: 0 };       // rasio halus
const on  = { Helm: false, Vest: false, Gloves: false };
let zonesNow = null;
let stableStatus = 'idle';
let stableCount = 0;
let loggedStatus = null;
const logs = [];

/* ---------- Warna: RGB -> HSV ---------- */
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

/* Penguji warna per item APD */
const tests = {
  // Helm: warna helm proyek (kuning, oranye, merah, biru, hijau) yang bukan kulit
  Helm: (c) => c.s > 0.5 && c.v > 0.4 && !isSkin(c),
  // Rompi: hi-vis kuning-hijau stabilo atau oranye menyala
  Vest: (c) =>
    c.v > 0.55 &&
    ((c.h >= 45 && c.h <= 85 && c.s > 0.5) || (c.h >= 8 && c.h <= 40 && c.s > 0.72)),
  // Sarung tangan: warna jenuh non-kulit atau hitam pekat
  Gloves: (c) => (c.s > 0.5 && c.v > 0.35 && !isSkin(c)) || (c.v < 0.14),
};

/* Hitung berapa persen piksel di zona yang lolos uji warna */
function ratioIn(rect, test) {
  const sx = off.width / canvas.width;
  const x = Math.max(0, Math.floor(rect[0] * sx));
  const y = Math.max(0, Math.floor(rect[1] * sx));
  const w = Math.min(off.width - x, Math.floor(rect[2] * sx));
  const h = Math.min(off.height - y, Math.floor(rect[3] * sx));
  if (w < 4 || h < 4) return 0;
  const d = octx.getImageData(x, y, w, h).data;
  let hit = 0, n = 0;
  for (let i = 0; i < d.length; i += 8) {            // lompat 2 piksel agar cepat
    if (test(rgb2hsv(d[i], d[i + 1], d[i + 2]))) hit++;
    n++;
  }
  return n ? hit / n : 0;
}

/* ---------- Zona tubuh dari kotak orang ---------- */
function makeZones(b) {
  const [x, y, w, h] = b;
  const cut = y + h > canvas.height * 0.95;          // badan terpotong bawah layar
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
    Gloves: [[x - w * 0.05, y + h * 0.36, w * 0.3, h * 0.22], [x + w * 0.75, y + h * 0.36, w * 0.3, h * 0.22]],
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
      video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();

    // Ukuran kanvas mengikuti kamera (HP tegak = potret, laptop = lanskap)
    const vw = video.videoWidth || 640, vh = video.videoHeight || 480;
    const scale = Math.min(1, 800 / Math.max(vw, vh));
    canvas.width = Math.round(vw * scale);
    canvas.height = Math.round(vh * scale);
    off.width = Math.round(canvas.width / 2);
    off.height = Math.round(canvas.height / 2);
    document.querySelector('.screen').style.aspectRatio = canvas.width + ' / ' + canvas.height;

    // Cermin hanya untuk kamera depan / webcam
    const settings = stream.getVideoTracks()[0].getSettings();
    mirror = settings.facingMode ? settings.facingMode !== 'environment' : facing === 'user';

    person = null; zonesNow = null;
    ITEMS.forEach((k) => { ema[k] = 0; on[k] = false; });
    setStatus('none'); renderRows(false);

    msg.classList.add('hide');
    running = true;
    if (!loopStarted) { loopStarted = true; requestAnimationFrame(loop); }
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

/* Tombol ganti kamera: tampil bila perangkat punya lebih dari satu kamera */
async function checkSwitchButton() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const cams = devs.filter((d) => d.kind === 'videoinput');
    $('btnSwitch').classList.toggle('hidden', cams.length < 2);
  } catch (e) { /* abaikan */ }
}

async function switchCamera() {
  const prev = facing;
  facing = facing === 'user' ? 'environment' : 'user';
  await startCamera();
  // kalau gagal (mis. tidak ada kamera belakang), kembali ke kamera sebelumnya
  if (!running) { facing = prev; await startCamera(); }
}

async function loadModel() {
  if (model) return;
  $('modelState').textContent = 'Model: memuat...';
  try {
    model = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
    $('modelState').textContent = 'Model: siap';
  } catch (e) {
    $('modelState').textContent = 'Model: gagal dimuat (cek internet)';
  }
}

/* ---------- Loop utama ---------- */
async function loop(t) {
  if (running && video.readyState >= 2) {
    // Gambar kamera ke kanvas (cermin bila kamera depan)
    ctx.save();
    if (mirror) { ctx.translate(canvas.width, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    ctx.restore();

    // Salinan tidak-cermin untuk analisis
    octx.drawImage(video, 0, 0, off.width, off.height);

    // Deteksi orang ~7x per detik
    if (model && t - lastDetect > 140) {
      lastDetect = t;
      try {
        const res = await model.detect(video, 5, 0.5);
        const people = res.filter((r) => r.class === 'person');
        person = people.length
          ? people.sort((a, b) => b.bbox[2] * b.bbox[3] - a.bbox[2] * a.bbox[3])[0].bbox
          : null;
        analyze();
      } catch (e) { /* lewati frame bila gagal */ }
    }
    drawOverlay();
  }
  requestAnimationFrame(loop);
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
  // slider kanan = lebih peka = ambang lebih rendah
  const thr = (48 - parseInt($('sens').value, 10)) / 100;

  ITEMS.forEach((k) => {
    const r = Math.max(...zonesNow[k].map((z) => ratioIn(z, tests[k])));
    ema[k] = ema[k] * 0.55 + r * 0.45;
    // histeresis: naik di thr, turun di 70% thr (anti kedip)
    if (!on[k] && ema[k] > thr) on[k] = true;
    else if (on[k] && ema[k] < thr * 0.7) on[k] = false;
  });

  const all = on.Helm && on.Vest && on.Gloves;
  const none = !on.Helm && !on.Vest && !on.Gloves;
  setStatus(all ? 'ok' : none ? 'bad' : 'part');
  renderRows(true);
}

function setStatus(s) {
  // butuh status sama 4x berturut-turut agar dianggap stabil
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

const label = (k) => ({ Helm: 'Helm', Vest: 'Rompi', Gloves: 'Sarung Tangan' }[k]);

function renderRows(hasPerson) {
  ITEMS.forEach((k) => {
    const row = $('row' + k), tag = $('tag' + k), bar = $('bar' + k);
    row.classList.remove('ok', 'no');
    if (!hasPerson) {
      tag.textContent = '-'; bar.style.width = '0%';
      return;
    }
    row.classList.add(on[k] ? 'ok' : 'no');
    tag.textContent = on[k] ? 'ADA' : 'TIDAK ADA';
    bar.style.width = Math.min(100, Math.round(ema[k] * 250)) + '%';
  });
}

/* ---------- Gambar kotak di layar ---------- */
function mx(x, w) { return mirror ? canvas.width - x - w : x; }   // balik sumbu x hanya saat dicerminkan

function drawOverlay() {
  const fs = Math.max(11, Math.round(canvas.width / 54));
  ctx.save();
  ctx.font = '500 ' + fs + 'px Inter, sans-serif';
  const stamp = (facing === 'user' ? 'Kamera depan  ' : 'Kamera belakang  ') + new Date().toTimeString().slice(0, 5);
  const tw = ctx.measureText(stamp).width + 16;
  ctx.fillStyle = 'rgba(15,27,45,.7)';
  ctx.fillRect(10, 10, tw, fs + 12);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(stamp, 18, 10 + fs + 2);
  ctx.restore();

  if (!person) return;

  // kotak orang
  const [px, py, pw, ph] = person;
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,.6)';
  ctx.setLineDash([6, 5]);
  ctx.lineWidth = 1.5;
  ctx.strokeRect(mx(px, pw), py, pw, ph);
  ctx.restore();

  if (!zonesNow) return;
  ITEMS.forEach((k) => {
    const color = on[k] ? '#16a34a' : '#dc2626';
    zonesNow[k].forEach((z, i) => {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      ctx.strokeRect(mx(z[0], z[2]), z[1], z[2], z[3]);
      if (i === 0) {
        const text = label(k) + (on[k] ? ' \u2713' : ' \u2717');
        ctx.font = '600 ' + fs + 'px Inter, sans-serif';
        const w2 = ctx.measureText(text).width + 12;
        const tx = mx(z[0], z[2]);
        const ty = Math.max(0, z[1] - (fs + 8));
        ctx.fillStyle = color;
        ctx.fillRect(tx, ty, w2, fs + 8);
        ctx.fillStyle = '#fff';
        ctx.fillText(text, tx + 6, ty + fs + 1);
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
window.addEventListener('beforeunload', () => { running = false; stopStream(); });

// Hemat baterai: hentikan kamera saat tab disembunyikan, nyalakan lagi saat kembali
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { running = false; stopStream(); }
  else if (!running && !starting) { startCamera(); }
});

startCamera();   // langsung buka kamera saat halaman dimuat
