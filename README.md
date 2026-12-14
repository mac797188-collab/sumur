# Sumur — Pencatatan Pemakaian Air Warga

Aplikasi web lokal untuk mencatat pemakaian air sumur warga setiap bulan, menghitung tagihan otomatis, dan memantau status pembayaran.

**Tarif default:**

- Rp 3.000 per meter kubik (m³)
- Rp 5.000 biaya beban per warga per bulan

Rumus tagihan:

```text
Total = (meter akhir − meter awal) × Rp 3.000 + Rp 5.000
```

Contoh: pemakaian 12 m³ → 12 × Rp 3.000 + Rp 5.000 = **Rp 41.000**.

## Fitur

- **Data warga** — nama, alamat, nomor meter, meter awal, status aktif/nonaktif.
- **Impor warga** — unggah CSV/TSV atau tempel data dari Excel, lengkap dengan pratinjau, validasi, dan deteksi duplikat.
- **Catat meter bulanan** — meter awal terisi otomatis dari catatan bulan sebelumnya; hanya warga yang belum tercatat yang ditampilkan, dan warga yang sudah tersimpan otomatis disembunyikan.
- **Impor catatan meter** — isi pemakaian bulan sebelumnya sekaligus dari CSV/tempel Excel, dengan template otomatis berisi daftar warga.
- **Tagihan per periode** — filter lunas/belum lunas, pencarian nama, edit meter yang keliru, tandai lunas, hapus tagihan.
- **Ringkasan** — warga aktif, progress pencatatan, total pemakaian, total tagihan, tunggakan, pemakaian tertinggi.
- **Cetak rekap** A4 landscape dengan urutan abjad dan pengelompokan per huruf awal nama, hanya warga yang sudah dicatat pada periode terpilih, unduh **PDF/JPG**, serta **ekspor CSV** (kompatibel Excel).
- **Cetak petugas** (`/rekap-petugas`) — rekap cetak untuk petugas, format F4/folio portrait (612×936 pt), urutan abjad, hanya warga yang sudah dicatat pada periode terpilih, judul dan header tabel diulang setiap halaman, terakhir baris **TOTAL** dan **5%**. Unduh **PDF/JPG**. Tersedia sebagai menu **Cetak Petugas** di halaman Tagihan.
- **Cetak rekening** (`/cetak-rekening`) — bukti tagihan per warga, 6 rekening per halaman F4/folio (2 kolom × 3 baris), urutan abjad, hanya warga yang sudah dicatat pada periode terpilih. Unduh **PDF/JPG**. Tersedia sebagai menu **Cetak Rekening** di halaman Tagihan.
- **PDF berbasis teks** — tombol **Download PDF** menghasilkan PDF asli dengan teks yang bisa dipilih dan dicari, bukan gambar hasil konversi. Tombol **Download JPG per Halaman** tetap menghasilkan gambar.
- **Pengaturan tarif** — perubahan tarif hanya berlaku untuk pencatatan berikutnya; tagihan lama menyimpan tarif saat dibuat.
- **Cadangan data** — unduh seluruh database dalam satu file JSON.
- **Responsif** — nyaman dipakai dari HP saat mencatat meter.

## Menjalankan

Prasyarat: Node.js 18 atau lebih baru.

```sh
cd /Users/user/sumur
npm install
npm start
```

Buka <http://localhost:3000>.

## Perubahan kode (auto-reload)

Service LaunchAgent menjalankan `node --watch server.js`, sehingga:

- Menyimpan perubahan `server.js` otomatis me-restart proses (±1 detik); cukup reload browser, tanpa restart manual.
- Perubahan file di `public/` (JS/CSS/gambar) langsung tersaji setelah reload, tanpa restart.
- Penulisan `data/db.json` tidak memicu restart.

Restart manual hanya diperlukan bila watcher bermasalah atau plist diubah:

```sh
launchctl kickstart -k gui/$(id -u)/com.sumur.server
```

Untuk pengembangan terpisah, `npm run dev` juga memakai watch mode, tetapi
hentikan service LaunchAgent dulu agar port 3000 tidak bentrok.

## Jalan otomatis saat login (macOS)

Aplikasi dipasang sebagai LaunchAgent macOS di
`~/Library/LaunchAgents/com.sumur.server.plist`. Setelah login, server langsung
berjalan di <http://127.0.0.1:3000> dan otomatis dijalankan ulang jika berhenti.

- Pasang / perbarui: `npm run autostart:install`
  - Opsi port & host: `PORT=3000 HOST=0.0.0.0 npm run autostart:install`
    (`0.0.0.0` agar bisa diakses dari HP di jaringan yang sama)
- Lepas: `npm run autostart:uninstall`
- Cek status: `launchctl print gui/$(id -u)/com.sumur.server | grep state`
- Restart manual (bila perlu): `launchctl kickstart -k gui/$(id -u)/com.sumur.server`
- Hentikan sementara: `launchctl bootout gui/$(id -u)/com.sumur.server`
- Jalankan lagi: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.sumur.server.plist`
- Log: `~/Library/Logs/Sumur/server.log` dan `~/Library/Logs/Sumur/server.error.log`
- Sumber konfigurasi: `com.sumur.server.plist` di folder project

LaunchAgent berjalan setelah pengguna login, bukan sebelum layar login. Jika
`npm start` atau `npm run dev` dijalankan manual saat service aktif, port 3000
akan bentrok; hentikan service terlebih dahulu.

## Alur pemakaian

1. Buka menu **Warga** → **Tambah warga**. Isi nama, alamat, nomor meter, dan meter awal (opsional).
2. Buka menu **Catat Meter**, pilih **Tahun** dan **Bulan** di kanan atas, lalu isi angka **meter akhir** tiap warga. Kolom pemakaian dan total terisi otomatis.
3. Klik **Simpan pencatatan**. Tagihan langsung dibuat dengan status *Belum lunas*, dan warga yang barusan dicatat hilang dari daftar input karena sudah tercatat.
4. Buka menu **Tagihan** untuk menandai pembayaran, mengedit meter yang keliru, mencetak rekap, atau mengekspor CSV.
5. Ulangi setiap bulan. Meter awal bulan berikutnya otomatis memakai meter akhir bulan sebelumnya.

## Pemilihan periode

Di kanan atas tersedia dua dropdown:

- **Tahun** — hanya berisi tahun yang sudah memiliki data.
- **Bulan** — berisi 12 bulan (Januari–Desember) untuk tahun yang dipilih.

Pilihan periode terakhir disimpan di browser. Untuk memperbaiki catatan yang sudah tersimpan, buka menu **Tagihan** dan klik ikon pensil pada baris warga. Tarif dan biaya beban tetap mengikuti saat tagihan dibuat, bukan tarif terbaru.

Catatan pemakaian:

- Warga dengan pemakaian 0 m³ tetap dikenakan biaya beban Rp 5.000.
- Satu warga hanya punya satu catatan per periode. Menyimpan ulang akan memperbarui catatan tersebut.
- Tagihan yang sudah ada tidak berubah saat tarif di Pengaturan diubah.

## Impor data warga

Buka menu **Warga** → **Impor CSV**. Ada dua cara:

1. **Unggah file** `.csv` / `.tsv` / `.txt`.
2. **Tempel langsung dari Excel** — blok sel di Excel, salin, lalu tempel ke kotak data. Pemisah tab, koma, dan titik koma didukung.

Gunakan tombol **Unduh template** untuk mendapatkan contoh format:

```csv
nama;alamat;no meter;meter awal;aktif
Ahmad Fauzi;Blok A No. 3;M-001;0;aktif
Siti Aminah;Blok A No. 5;M-002;120;aktif
```

Ketentuan:

- Kolom wajib: **nama**. Kolom lain opsional.
- Header boleh dihilangkan; urutan kolom saat tanpa header: nama, alamat, no meter, meter awal, aktif.
- `meter awal` boleh desimal (contoh `12,5` atau `12.5`); kosong berarti `0`.
- `aktif` menerima `aktif` / `nonaktif` (juga `ya`/`tidak`, `1`/`0`). Kosong berarti aktif.
- Baris dengan **nama kosong** atau meter awal tidak valid ditandai error dan tidak ikut diimpor.
- **Duplikat dilewati** berdasarkan nomor meter, atau nama + alamat jika nomor meter kosong.
- Pratinjau menampilkan status tiap baris sebelum disimpan. Maksimal 1.000 baris per impor.

## Impor catatan meter

Untuk mengisi catatan bulan sebelumnya sekaligus, buka menu **Catat Meter** atau **Tagihan** → **Impor catatan**. Dialog otomatis memilih bulan sebelum periode yang sedang aktif (contoh: periode November → Oktober), tetapi periodenya bisa diganti.

Ada tiga cara:

1. **Unduh template** — template sudah berisi semua warga beserta meter awal dari catatan sebelumnya. Isi kolom meter akhir di Excel, lalu unggah.
2. **Isi daftar warga** — daftar warga langsung diisikan ke kotak data. Isi meter akhir di kotak tersebut, lalu impor.
3. **Tempel atau unggah data sendiri** dari Excel/CSV.

Format data:

```csv
no meter;nama;meter awal;meter akhir;keterangan
M-001;Ahmad Fauzi;100;112;
M-002;Siti Aminah;120;132;Cuci
```

Ketentuan:

- Kolom **meter akhir** wajib ada. Nama boleh kosong jika nomor meter tersedia.
- Warga dicocokkan lewat **nomor meter** lebih dulu, lalu **nama** jika nomor meter tidak ditemukan.
- Nama yang dipakai lebih dari satu warga harus disertai nomor meter.
- `meter awal` opsional; kosong berarti memakai meter akhir bulan sebelumnya.
- Baris **tanpa meter akhir** dianggap belum diisi dan tidak diimpor.
- Meter akhir yang lebih kecil dari meter awal ditandai error.
- Pratinjau menampilkan status **Baru**, **Perbarui**, **Kosong**, atau **Error**.
- Catatan yang sudah ada akan diperbarui; status lunas/belum lunas tidak berubah.
- Setelah impor berhasil, periode aktif otomatis berpindah ke periode yang diimpor.

## Data & cadangan

Semua data disimpan di **`data/db.json`** (dibuat otomatis saat pertama dijalankan). Folder `data/` tidak masuk ke Git.

- Unduh cadangan dari menu **Pengaturan → Unduh cadangan (JSON)**.
- Untuk mengembalikan cadangan: hentikan server, ganti `data/db.json` dengan file cadangan, lalu jalankan lagi.
- Ingin mulai dari nol? Hentikan server, hapus `data/db.json`, lalu jalankan ulang.

## Konfigurasi

| Variabel | Default | Keterangan |
|---|---|---|
| `PORT` | `3000` | Port server |
| `HOST` | `127.0.0.1` | Alamat bind. Gunakan `0.0.0.0` agar bisa diakses dari HP di jaringan yang sama |
| `DATA_DIR` | `./data` | Lokasi penyimpanan database |
| `SEED_DEMO` | mati | Set `1` untuk mengisi 6 warga contoh saat database masih kosong |

Contoh akses dari HP di jaringan rumah:

```sh
HOST=0.0.0.0 npm start
```

Lalu buka `http://<IP-komputer>:3000` dari HP. Aplikasi ini **belum memiliki login**, jadi hanya gunakan di jaringan lokal yang tepercaya.

## Struktur proyek

```text
sumur/
├── server.js          # API + penyimpanan data
├── public/
│   ├── index.html     # Kerangka halaman
│   ├── styles.css     # Tampilan (termasuk mode cetak & mobile)
│   └── app.js         # Logika antarmuka
├── data/db.json       # Database (dibuat otomatis)
├── package.json
└── README.md
```

## API singkat

| Method | Endpoint | Fungsi |
|---|---|---|
| GET | `/api/overview?period=YYYY-MM` | Data warga, catatan, ringkasan, pengaturan (bulanan) |
| GET | `/api/overview?year=YYYY` | Ringkasan tiap bulan dalam satu tahun (tahunan) |
| POST/PUT/DELETE | `/api/residents/:id?` | Kelola warga |
| GET | `/api/residents/template.csv` | Unduh template impor warga |
| POST | `/api/residents/import` | Impor banyak warga (JSON) |
| GET | `/api/readings/context?period=YYYY-MM` | Daftar warga + saran meter awal untuk impor |
| GET | `/api/readings/template.csv?period=YYYY-MM` | Unduh template catatan meter |
| PUT | `/api/readings` | Simpan catatan meter (upsert per warga + periode) |
| PATCH | `/api/readings/:id/pay` | Tandai lunas / batalkan |
| DELETE | `/api/readings/:id` | Hapus catatan tagihan |
| PUT | `/api/settings` | Ubah tarif dan nama pengelola |
| GET | `/api/export.csv?period=YYYY-MM` | Ekspor tagihan CSV |
| GET | `/api/backup` | Unduh database JSON |
| GET | `/rekap.pdf?period=YYYY-MM` | Unduh rekap utama sebagai PDF teks |
| GET | `/rekap-petugas.pdf?period=YYYY-MM` | Unduh rekap petugas sebagai PDF teks |
| GET | `/cetak-rekening.pdf?period=YYYY-MM` | Unduh rekening warga sebagai PDF teks |
