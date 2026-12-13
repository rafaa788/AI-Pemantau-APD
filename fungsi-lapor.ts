// Supabase Edge Function bernama: lapor
// Secrets: FONNTE_TOKEN, ADMIN_WA, KODE_POS, dan (opsional) KIRIM_FOTO=ya
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': 'https://rafaa788.github.io',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const balas = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return balas(405, { pesan: 'Gunakan POST' });

  try {
    const { kode, foto, kurang, lokasi } = await req.json();
    if (!Deno.env.get('KODE_POS') || kode !== Deno.env.get('KODE_POS')) return balas(401, { pesan: 'Kode salah' });
    if (typeof foto !== 'string' || foto.length > 700_000) return balas(400, { pesan: 'Foto tidak valid' });

    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const tempat = String(lokasi).slice(0, 60);
    const daftar = String(kurang).slice(0, 100);

    // jeda 60 detik agar WA admin tidak dibanjiri
    const batas = new Date(Date.now() - 60_000).toISOString();
    const { count, error: eCek } = await db.from('pelanggaran')
      .select('id', { count: 'exact', head: true }).gte('waktu', batas);
    if (eCek) throw eCek;
    if (count) return balas(429, { pesan: 'Masih dalam jeda' });

    const nama = `${Date.now()}-${crypto.randomUUID()}.jpg`;
    const byte = Uint8Array.from(atob(foto), (c) => c.charCodeAt(0));
    const unggah = await db.storage.from('bukti').upload(nama, byte, { contentType: 'image/jpeg' });
    if (unggah.error) throw unggah.error;

    const { data: baris, error: eSimpan } = await db.from('pelanggaran')
      .insert({ lokasi: tempat, kurang: daftar, foto: nama }).select('id').single();
    if (eSimpan) throw eSimpan;

    const { data: link, error: eLink } = await db.storage.from('bukti').createSignedUrl(nama, 60 * 60 * 24 * 7);
    if (eLink) throw eLink;

    const jam = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
    const pakaiLampiran = Deno.env.get('KIRIM_FOTO') === 'ya';
    const form = new FormData();
    form.append('target', Deno.env.get('ADMIN_WA')!);
    form.append('message',
      `*PERLU DICEK: APD tidak lengkap*\nLokasi: ${tempat}\nWaktu: ${jam}\nTidak terdeteksi: ${daftar}` +
      (pakaiLampiran ? '' : `\nFoto (berlaku 7 hari): ${link.signedUrl}`));
    if (pakaiLampiran) form.append('url', link.signedUrl);

    const wa = await fetch('https://api.fonnte.com/send', {
      method: 'POST',
      headers: { Authorization: Deno.env.get('FONNTE_TOKEN')! },
      body: form,
    });
    const hasil = await wa.json();
    const terkirim = hasil.status === true;
    if (terkirim) await db.from('pelanggaran').update({ wa_terkirim: true }).eq('id', baris.id);
    else console.error('Fonnte:', JSON.stringify(hasil));

    return balas(terkirim ? 200 : 502, { pesan: terkirim ? 'Terkirim' : 'Tersimpan, tetapi WA gagal' });
  } catch (e) {
    console.error(e);
    return balas(500, { pesan: 'Kesalahan server' });
  }
});
