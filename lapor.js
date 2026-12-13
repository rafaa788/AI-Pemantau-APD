/* Memfoto dan melaporkan bila APD tidak lengkap. Dimuat setelah app.js. */
(() => {
  const URL_FUNGSI = 'https://GANTI-PROJECT-ID.supabase.co/functions/v1/lapor';   // <-- ganti
  const LOKASI = 'Gerbang Workshop A';                                            // <-- ganti
  const TUNGGU = 5000;      // harus tidak lengkap terus selama 5 detik
  const JEDA = 60000;       // jarak antar laporan

  let kode = '';
  try { kode = localStorage.getItem('apd-kode') || ''; } catch (e) { /* abaikan */ }
  let mulai = 0, berikutnya = 0, mengirim = false;

  const panel = document.createElement('div');
  panel.className = 'card';
  panel.innerHTML = '<div class="card-head"><h2>Laporan WhatsApp</h2><button type="button" class="ghost-btn"></button></div>' +
    '<p class="sub"></p><p class="sub">Area ini dipantau kamera. Foto pelanggaran disimpan dan dikirim ke petugas.</p>';
  document.querySelector('.side').appendChild(panel);
  const tombol = panel.querySelector('button'), info = panel.querySelector('.sub');

  function tampil(pesan) {
    tombol.textContent = kode ? 'Matikan' : 'Aktifkan';
    info.textContent = pesan || (kode ? 'Aktif.' : 'Nonaktif.');
  }
  tombol.addEventListener('click', () => {
    kode = kode ? '' : (prompt('Masukkan kode pos jaga:') || '').trim();
    try { localStorage.setItem('apd-kode', kode); } catch (e) { /* abaikan */ }
    mulai = 0;
    tampil();
  });

  function ambilFoto() {
    const c = document.createElement('canvas');
    c.width = 640;
    c.height = Math.round(640 * video.videoHeight / video.videoWidth);
    const g = c.getContext('2d');
    g.drawImage(video, 0, 0, c.width, c.height);
    g.fillStyle = 'rgba(0,0,0,.7)';
    g.fillRect(0, c.height - 30, c.width, 30);
    g.fillStyle = '#fff';
    g.font = '15px sans-serif';
    g.fillText(LOKASI + ' | ' + new Date().toLocaleString('id-ID'), 10, c.height - 10);
    return c.toDataURL('image/jpeg', 0.75).split(',')[1];
  }

  async function kirim(kurang) {
    mengirim = true;
    tampil('Mengirim laporan...');
    try {
      const r = await fetch(URL_FUNGSI, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kode, lokasi: LOKASI, kurang, foto: ambilFoto() }),
      });
      const d = await r.json().catch(() => ({}));
      tampil((d.pesan || 'Gagal (' + r.status + ')') + ' - ' + new Date().toTimeString().slice(0, 8));
    } catch (e) {
      tampil('Gagal terhubung ke server.');
    }
    berikutnya = Date.now() + JEDA;
    mengirim = false;
  }

  setInterval(() => {
    // hanya bagian yang TERLIHAT di kamera tetapi APD-nya tidak terbaca
    const kurang = running && person ? ITEMS.filter((k) => seen[k] && !on[k]) : [];
    if (!kode || !kurang.length || $('btnCalib').disabled) { mulai = 0; return; }
    if (!mulai) mulai = Date.now();
    if (!mengirim && Date.now() - mulai >= TUNGGU && Date.now() >= berikutnya) kirim(kurang.map(label).join(', '));
  }, 500);

  tampil();
})();
