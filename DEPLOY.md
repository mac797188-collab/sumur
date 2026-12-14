# Panduan Deploy SUMUR ke Vercel + TiDB

Aplikasi ini kini mendukung dua mode penyimpanan data:

- **Mode file JSON** (default, lokal): data di `data/db.json` — dipakai saat `DATABASE_URL` tidak diisi.
- **Mode TiDB**: seluruh data disimpan sebagai satu dokumen JSON di tabel `app_state` pada database TiDB (MySQL-compatible). Aktif otomatis saat env `DATABASE_URL` diisi.

> Catatan: kode bisnis tidak berubah — semua route, cetak PDF/JPG/rekap tetap sama. Yang berubah hanya lapisan persistensi dan cara aplikasi di-serve (serverless function di `api/index.js`).

---

## 1. Siapkan database TiDB Cloud

1. Buka <https://tidbcloud.com> dan daftar/login (bisa pakai GitHub/Google).
2. Buat cluster baru:
   - Pilih **Starter** (di docs lama disebut *Serverless*; gratis, cukup untuk aplikasi sekecil ini). Pastikan **Spending limit = 0** agar tetap gratis.
   - Region: pilih yang paling dekat dengan region Vercel yang akan dipakai (mis. `aws-ap-southeast-1` untuk Singapore).
3. Setelah cluster aktif, buka **SQL Editor** di dashboard cluster.
4. Buat database baru, misalnya `sumur`:

   ```sql
   CREATE DATABASE IF NOT EXISTS sumur;
   ```

   Lalu jalankan isi file `scripts/setup-tidb.sql` (buat tabel `app_state`).

   Atau dari terminal lokal:

   ```sh
   mysql -h <host> -P 4000 -u <user> -p sumur < scripts/setup-tidb.sql
   ```

5. Ambil **connection string** dari dashboard TiDB Cloud (menu *Connect*). Bentuknya:

   ```
   mysql://USER:PASSWORD@gateway01.ap-southeast-1.prod.aws.tidbcloud.com:4000/sumur?sslaccept=strict
   ```

   Simpan baik-baik — ini adalah `DATABASE_URL`.

   > Catatan:
   > - Klik **Generate Password** di dialog *Connect* jika belum punya password. Password hanya ditampilkan sekali — simpan sekarang juga.
   > - Username TiDB biasanya memakai prefix, mis. `abc123def.root`. Gunakan persis seperti yang diberikan, bukan sekadar `root`.
   > - Jika password mengandung karakter khusus (`@ # / : ? &` dll), *encode* ke URL (mis. `@` → `%40`) saat memasangnya di `DATABASE_URL`.
   > - Firewall public endpoint: secara default semua IP diizinkan (`Allow_all_public_connections`), jadi Vercel bisa konek. Jika Anda menghapus rule itu, tambahkan kembali `0.0.0.0/0` (atau **Add AWS Access** untuk region AWS).

---

## 2. Migrasikan data lama (opsional, jika sudah punya data)

Jika `data/db.json` lokal sudah berisi data warga/tagihan, migrasikan sekali:

```sh
DATABASE_URL="mysql://USER:PASS@HOST:4000/sumur" npm run migrate:tidb
```

Script akan membuat tabel `app_state` (jika belum ada) dan mengisi baris `id = 1` dengan isi `db.json`.

Jika database masih kosong dan ingin data contoh, set env `SEED_DEMO=1` saat deploy pertama (lihat bagian env di bawah), atau cukup mulai dari nol — aplikasi otomatis membuat state kosong.

---

## 3. Deploy ke Vercel

### Opsi A — via dashboard (paling mudah)

1. Push repo ke GitHub/GitLab (pastikan `.gitignore` sudah mengecualikan `data/`, `.env`, `node_modules/`).
2. Di <https://vercel.com>, klik **Add New → Project**, import repo.
3. Framework preset biarkan **Other** (Vercel otomatis mendeteksi `api/index.js` sebagai serverless function).
4. Sebelum klik **Deploy**, buka **Environment Variables** dan tambahkan:

   | Name           | Value                                                    |
   | -------------- | -------------------------------------------------------- |
   | `DATABASE_URL` | `mysql://USER:PASS@HOST:4000/sumur` (dari TiDB Cloud)    |
   | `SEED_DEMO`    | `1` (hanya untuk deploy pertama jika ingin data contoh) |

   > Jangan sertakan parameter `?sslaccept=strict` di URL — SSL sudah diatur di kode.

5. Klik **Deploy**. Setelah selesai, buka URL preview produksi.

### Opsi B — via Vercel CLI

```sh
npm i -g vercel
vercel login
vercel link          # ikuti wizard, jawab "yes" untuk setup project
vercel env add DATABASE_URL production   # paste connection string TiDB
vercel env add SEED_DEMO production       # opsional, isi: 1
vercel --prod
```

---

## 4. Verifikasi

1. Buka `https://<project>.vercel.app/api/health` → harus `{"ok":true,...}`.
2. Buka halaman utama, tambah satu warga, lalu cek di TiDB SQL Editor:

   ```sql
   SELECT version, updated_at FROM sumur.app_state WHERE id = 1;
   ```

   `version` harus bertambah setiap ada perubahan data.
3. Coba fitur cetak rekap — memastikan `public/vendor/html2canvas.min.js` ter-load (file ini sudah disalin ke `public/` agar ikut ter-deploy).

---

## 5. Struktur file terkait deploy

```
api/index.js        → entry serverless function (export Express app)
server.js           → aplikasi Express; auto-deteksi mode TiDB via DATABASE_URL
vercel.json         → memastikan folder public/ ikut dibundel ke function
scripts/setup-tidb.sql      → DDL tabel app_state
scripts/migrate-to-tidb.mjs → migrasi db.json → TiDB
public/vendor/html2canvas.min.js → library cetak JPG (tidak lagi dari node_modules)
```

---

## 6. Catatan penting & troubleshooting

### Keamanan — PENTING
Aplikasi ini **tidak punya login**. Siapa pun yang punya URL bisa mengubah data. Minimal lakukan salah satu:

- Aktifkan **Vercel Deployment Protection** (Project → Settings → Deployment Protection → Vercel Authentication) agar hanya tim/login Vercel yang bisa akses.
- Tambahkan proteksi password di depan (mis. via Vercel Edge Middleware atau tunnel seperti Cloudflare Access).

### Error 409 "Data baru saja diubah dari sesi lain"
Normal terjadi jika dua orang mengedit bersamaan — optimistic locking mencegah data saling timpa. Muat ulang halaman lalu ulangi aksi.

### Cold start / lambat sesekali
Vercel serverless "bangun" instance baru; request pertama bisa lebih lambat. Untuk aplikasi sekecil ini tidak masalah.

### Data tidak tersimpan
- Cek `DATABASE_URL` benar (host, port 4000, nama database) dan SSL aktif.
- Pastikan tabel `app_state` sudah dibuat (`scripts/setup-tidb.sql`).
- Lihat log function di Vercel → Deployments → Functions → Logs.

### Mode lokal tetap jalan
Tanpa `DATABASE_URL`, `npm start` tetap memakai `data/db.json` seperti biasa — tidak ada yang rusak.

### Backup
Menu cadangan di aplikasi tetap berfungsi di mode TiDB (mengunduh JSON hasil query, bukan file).

### Batasan desain
Seluruh data disimpan sebagai satu dokumen JSON dan ditulis ulang utuh setiap perubahan. Aman untuk skala lingkungan/rw (ratusan warga), tapi jangan dipakai untuk data ribuan transaksi bersamaan.
