import express from "express";
import PDFDocument from "pdfkit";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const DATABASE_URL = process.env.DATABASE_URL || "";
const USE_TIDB = Boolean(DATABASE_URL);
const STATE_TABLE = "app_state";

const DEFAULT_SETTINGS = {
  orgName: "Pemakaian Air Sumur Warga",
  rate: 3000,
  fixedFee: 5000,
};

const DEMO_RESIDENTS = [
  { name: "Ahmad Fauzi", address: "Blok A No. 3", meterNumber: "M-001" },
  { name: "Siti Aminah", address: "Blok A No. 5", meterNumber: "M-002" },
  { name: "Budi Santoso", address: "Blok B No. 1", meterNumber: "M-003" },
  { name: "Dewi Lestari", address: "Blok B No. 4", meterNumber: "M-004" },
  { name: "Rudi Hartono", address: "Blok C No. 2", meterNumber: "M-005" },
  { name: "Nur Hayati", address: "Blok C No. 6", meterNumber: "M-006" },
];

let db;
let writeChain = Promise.resolve();

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const round3 = (n) => Math.round(n * 1000) / 1000;
const isPeriod = (p) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ""));
const nowIso = () => new Date().toISOString();
const clean = (v, max = 200) => String(v ?? "").trim().slice(0, max);

function currentPeriod() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function previousReading(residentId, period) {
  return (
    db.readings
      .filter((r) => r.residentId === residentId && r.period < period)
      .sort((a, b) => b.period.localeCompare(a.period))[0] || null
  );
}

function suggestedStart(resident, period) {
  const prev = previousReading(resident.id, period);
  if (prev) return prev.meterEnd;
  return Number.isFinite(Number(resident.initialMeter))
    ? Number(resident.initialMeter)
    : 0;
}

function computeAmount(usage, rate, fixedFee) {
  return Math.round(round3(usage) * rate + fixedFee);
}

/* Pemakaian dari catatan terakhir sebelum periode berjalan. */
function recentUsages(residentId, period, limit = 3) {
  return db.readings
    .filter((r) => r.residentId === residentId && r.period < period)
    .sort((a, b) => b.period.localeCompare(a.period))
    .slice(0, limit)
    .map((r) => ({ period: r.period, usage: round3(Number(r.usage || 0)) }));
}

function averageUsage(usages) {
  if (!usages.length) return null;
  const total = usages.reduce((sum, item) => sum + item.usage, 0);
  return round3(total / usages.length);
}

/* Titipan / deposit: sisa pembayaran yang dipakai untuk tagihan berikutnya. */
function depositBalance(residentId) {
  return (db.deposits || [])
    .filter((deposit) => deposit.residentId === residentId)
    .reduce((sum, deposit) => sum + Number(deposit.remaining || 0), 0);
}

function syncDepositPayment(reading) {
  const amount = Number(reading.amount) || 0;
  const used = Number(reading.depositUsed) || 0;
  if (used > 0 && used >= amount) {
    if (reading.status !== "paid") {
      reading.status = "paid";
      reading.paidAt = nowIso();
    }
    reading.paidViaDeposit = true;
  } else if (reading.paidViaDeposit) {
    reading.status = "unpaid";
    reading.paidAt = null;
    reading.paidViaDeposit = false;
  }
}

function setReadingDepositUsed(reading, target) {
  const amount = Number(reading.amount) || 0;
  const next = Math.min(Math.max(Math.round(Number(target) || 0), 0), amount);
  const used = Number(reading.depositUsed) || 0;
  const applied = Array.isArray(reading.depositApplied)
    ? reading.depositApplied.map((item) => ({ ...item }))
    : [];

  if (next > used) {
    const need = next - used;
    const deposits = (db.deposits || [])
      .filter((deposit) => deposit.residentId === reading.residentId)
      .sort((a, b) =>
        String(a.createdAt || "").localeCompare(String(b.createdAt || "")),
      );
    const available = deposits.reduce(
      (sum, deposit) => sum + Number(deposit.remaining || 0),
      0,
    );
    if (need > available) {
      const error = new Error("Saldo titipan tidak mencukupi.");
      error.status = 400;
      throw error;
    }

    let remaining = need;
    for (const deposit of deposits) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, Number(deposit.remaining) || 0);
      if (take <= 0) continue;
      deposit.remaining = Number(deposit.remaining) - take;
      deposit.updatedAt = nowIso();
      const entry = applied.find((item) => item.depositId === deposit.id);
      if (entry) entry.amount = Number(entry.amount) + take;
      else applied.push({ depositId: deposit.id, amount: take });
      remaining -= take;
    }
  } else if (next < used) {
    let refund = used - next;
    while (refund > 0 && applied.length > 0) {
      const entry = applied[applied.length - 1];
      const give = Math.min(refund, Number(entry.amount) || 0);
      const deposit = (db.deposits || []).find(
        (item) => item.id === entry.depositId,
      );
      if (deposit) {
        deposit.remaining = Number(deposit.remaining || 0) + give;
        deposit.updatedAt = nowIso();
      }
      entry.amount = Number(entry.amount) - give;
      refund -= give;
      if (entry.amount <= 0) applied.pop();
    }
  }

  reading.depositUsed = next;
  reading.depositApplied = applied.filter((item) => Number(item.amount) > 0);
  syncDepositPayment(reading);
  return next;
}

function summaryFor(period) {
  const recs = db.readings.filter((r) => r.period === period);
  const activeResidents = db.residents.filter((r) => r.active).length;
  const activeIds = new Set(
    db.residents.filter((r) => r.active).map((r) => r.id),
  );
  const usage = round3(recs.reduce((s, r) => s + Number(r.usage || 0), 0));
  const billed = recs.reduce((s, r) => s + Number(r.amount || 0), 0);
  const paid = recs
    .filter((r) => r.status === "paid")
    .reduce((s, r) => s + Number(r.amount || 0), 0);
  const unpaid = recs
    .filter((r) => r.status !== "paid")
    .reduce(
      (s, r) =>
        s + Math.max(Number(r.amount || 0) - Number(r.depositUsed || 0), 0),
      0,
    );
  return {
    activeResidents,
    recorded: recs.length,
    recordedActive: recs.filter((r) => activeIds.has(r.residentId)).length,
    usage,
    billed,
    paid,
    unpaid,
    paidCount: recs.filter((r) => r.status === "paid").length,
    unpaidCount: recs.filter((r) => r.status !== "paid").length,
  };
}

const MONTH_NAMES = [
  "Januari",
  "Februari",
  "Maret",
  "April",
  "Mei",
  "Juni",
  "Juli",
  "Agustus",
  "September",
  "Oktober",
  "November",
  "Desember",
];

function monthLabelServer(period) {
  const [year, month] = String(period).split("-").map(Number);
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

function initialLetter(name) {
  const first = String(name)
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .charAt(0)
    .toUpperCase();
  return /^[A-Z]$/.test(first) ? first : "#";
}

function periods() {
  const set = new Set(db.readings.map((r) => r.period));
  set.add(currentPeriod());
  return [...set].sort((a, b) => b.localeCompare(a));
}

function yearPeriods() {
  const set = new Set(
    db.readings.map((r) => String(r.period).slice(0, 4)),
  );
  set.add(String(currentPeriod()).slice(0, 4));
  return [...set].sort((a, b) => b.localeCompare(a));
}

function overviewYear(year) {
  const months = [];
  for (let m = 1; m <= 12; m += 1) {
    const period = `${year}-${String(m).padStart(2, "0")}`;
    months.push({
      period,
      label: monthLabelServer(period),
      ...summaryFor(period),
    });
  }
  return {
    year,
    months,
    settings: db.settings,
    periods: yearPeriods(),
  };
}

function overview(period) {
  const rows = db.residents
    .filter(
      (r) =>
        r.active ||
        db.readings.some((x) => x.residentId === r.id && x.period === period) ||
        depositBalance(r.id) > 0,
    )
    .map((resident) => {
      const reading =
        db.readings.find(
          (x) => x.residentId === resident.id && x.period === period,
        ) || null;
      const usages = recentUsages(resident.id, period);
      return {
        resident,
        reading,
        suggestedStart: suggestedStart(resident, period),
        recentUsages: usages,
        avgUsage3: averageUsage(usages),
        depositBalance: depositBalance(resident.id),
        depositHistory: (db.deposits || [])
          .filter((deposit) => deposit.residentId === resident.id)
          .sort((a, b) =>
            String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
          )
          .map((deposit) => ({
            id: deposit.id,
            period: deposit.period,
            amount: deposit.amount,
            remaining: deposit.remaining,
            note: deposit.note || "",
            createdAt: deposit.createdAt,
          })),
      };
    })
    .sort((a, b) => a.resident.name.localeCompare(b.resident.name, "id"));

  const residents = [...db.residents].sort((a, b) =>
    a.name.localeCompare(b.name, "id"),
  );

  return {
    period,
    settings: db.settings,
    periods: periods(),
    rows,
    residents,
    summary: summaryFor(period),
    data: {
      totalResidents: db.residents.length,
      activeResidents: db.residents.filter((r) => r.active).length,
      totalReadings: db.readings.length,
      periodCount: new Set(db.readings.map((r) => r.period)).size,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */

let pool = null;
let dbVersion = 0;

function getPool() {
  if (!pool) {
    const u = new URL(DATABASE_URL);
    pool = mysql.createPool({
      host: u.hostname,
      port: Number(u.port) || 4000,
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.replace(/^\//, ""),
      ssl: { rejectUnauthorized: true },
      connectionLimit: 3,
    });
  }
  return pool;
}

function normalizeDb() {
  db.settings = { ...DEFAULT_SETTINGS, ...(db.settings || {}) };
  db.residents = Array.isArray(db.residents) ? db.residents : [];
  db.readings = Array.isArray(db.readings) ? db.readings : [];
  db.deposits = Array.isArray(db.deposits) ? db.deposits : [];
  db.readings.forEach((reading) => {
    if (!Number.isFinite(Number(reading.depositUsed))) reading.depositUsed = 0;
    if (!Array.isArray(reading.depositApplied)) reading.depositApplied = [];
  });
}

function seedDb() {
  const createdAt = nowIso();
  return {
    settings: { ...DEFAULT_SETTINGS },
    residents:
      process.env.SEED_DEMO === "1"
        ? DEMO_RESIDENTS.map((r, i) => ({
            id: crypto.randomUUID(),
            name: r.name,
            address: r.address,
            meterNumber: r.meterNumber,
            initialMeter: 0,
            active: true,
            createdAt,
            sort: i,
          }))
        : [],
    readings: [],
    deposits: [],
  };
}

async function persistJson() {
  const tmp = `${DB_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(db, null, 2), "utf8");
  await fs.rename(tmp, DB_FILE);
}

async function persistTiDB() {
  const [result] = await getPool().query(
    `UPDATE ${STATE_TABLE} SET data = ?, version = version + 1 WHERE id = 1 AND version = ?`,
    [JSON.stringify(db), dbVersion],
  );
  if (!result.affectedRows) {
    const err = new Error(
      "Data baru saja diubah dari sesi lain. Muat ulang halaman lalu coba lagi.",
    );
    err.status = 409;
    throw err;
  }
  dbVersion += 1;
}

function persist() {
  writeChain = writeChain.then(() =>
    USE_TIDB ? persistTiDB() : persistJson(),
  );
  return writeChain;
}

async function loadDbTiDB() {
  const [rows] = await getPool().query(
    `SELECT data, version FROM ${STATE_TABLE} WHERE id = 1`,
  );
  if (rows.length) {
    const raw = rows[0].data;
    db = typeof raw === "string" ? JSON.parse(raw) : raw;
    dbVersion = Number(rows[0].version) || 0;
  } else {
    db = seedDb();
    dbVersion = 0;
    await getPool().query(
      `INSERT INTO ${STATE_TABLE} (id, data, version) VALUES (1, ?, 1)`,
      [JSON.stringify(db)],
    );
    dbVersion = 1;
  }
  normalizeDb();
}

async function loadDbJson() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const raw = await fs.readFile(DB_FILE, "utf8");
    db = JSON.parse(raw);
    normalizeDb();
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    db = seedDb();
    dbVersion = 0;
    await persistJson();
  }
}

async function loadDb() {
  if (USE_TIDB) return loadDbTiDB();
  if (db) return;
  await loadDbJson();
}

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */

const app = express();
app.use(express.json({ limit: "1mb" }));

// Muat data terbaru per request. Di mode TiDB (serverless) db selalu
// dibaca ulang dari database; mode file JSON cukup dimuat sekali.
// Aset statis (css/js/gambar/dll) dilewati — route PDF seperti
// /rekap.pdf tetap memuat db karena .pdf tidak termasuk daftar statis.
const STATIC_FILE_RE = /\.(css|js|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|txt|json)$/i;
app.use(async (req, _res, next) => {
  if (STATIC_FILE_RE.test(req.path) || req.path.startsWith("/vendor/")) {
    return next();
  }
  try {
    await loadDb();
    next();
  } catch (err) {
    next(err);
  }
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, app: "sumur", period: currentPeriod() });
});

app.get("/api/overview", (req, res) => {
  const year = String(req.query.year || "");
  const period = String(req.query.period || currentPeriod());
  if (year && /^\d{4}$/.test(year)) {
    return res.json(overviewYear(year));
  }
  if (!isPeriod(period)) {
    return res.status(400).json({ error: "Periode tidak valid." });
  }
  res.json(overview(period));
});

/* ------------------------------- Residents ------------------------- */

app.get("/api/residents", (_req, res) => {
  res.json({ residents: db.residents });
});

app.post("/api/residents", async (req, res) => {
  const body = req.body || {};
  const name = clean(body.name, 80);
  if (!name) return res.status(400).json({ error: "Nama warga wajib diisi." });

  const initialMeter = Number(body.initialMeter ?? 0);
  if (!Number.isFinite(initialMeter) || initialMeter < 0) {
    return res.status(400).json({ error: "Meter awal tidak valid." });
  }

  const resident = {
    id: crypto.randomUUID(),
    name,
    address: clean(body.address, 120),
    meterNumber: clean(body.meterNumber, 40),
    initialMeter: round3(initialMeter),
    active: body.active !== false,
    createdAt: nowIso(),
  };
  db.residents.push(resident);
  await persist();
  res.status(201).json({ resident });
});

app.get("/api/residents/template.csv", (_req, res) => {
  const lines = [
    ["nama", "alamat", "no meter", "meter awal", "aktif"].join(";"),
    ["Ahmad Fauzi", "Blok A No. 3", "M-001", "0", "aktif"].join(";"),
    ["Siti Aminah", "Blok A No. 5", "M-002", "120", "aktif"].join(";"),
    ["Budi Santoso", "Blok B No. 1", "M-003", "45.5", "nonaktif"].join(";"),
  ];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    'attachment; filename="template-import-warga.csv"',
  );
  res.send("\uFEFF" + lines.join("\r\n"));
});

const normalizeKey = (value) =>
  clean(value).toLowerCase().replace(/\s+/g, " ");

app.post("/api/residents/import", async (req, res) => {
  const rows = req.body?.residents;
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ error: "Tidak ada data warga untuk diimpor." });
  }
  if (rows.length > 1000) {
    return res
      .status(400)
      .json({ error: "Maksimal 1.000 warga dalam satu kali impor." });
  }

  const meterKeys = new Set(
    db.residents
      .map((r) => normalizeKey(r.meterNumber))
      .filter(Boolean),
  );
  const nameKeys = new Set(
    db.residents.map(
      (r) => `${normalizeKey(r.name)}|${normalizeKey(r.address)}`,
    ),
  );

  const created = [];
  let skipped = 0;
  const timestamp = nowIso();

  for (const [index, row] of rows.entries()) {
    const name = clean(row?.name, 80);
    if (!name) {
      return res
        .status(400)
        .json({ error: `Baris ${index + 1}: nama warga wajib diisi.` });
    }

    const initialMeter = Number(row?.initialMeter ?? 0);
    if (!Number.isFinite(initialMeter) || initialMeter < 0) {
      return res
        .status(400)
        .json({ error: `Baris ${index + 1}: meter awal tidak valid.` });
    }

    const address = clean(row?.address, 120);
    const meterNumber = clean(row?.meterNumber, 40);
    const meterKey = normalizeKey(meterNumber);
    const nameKey = `${normalizeKey(name)}|${normalizeKey(address)}`;

    if ((meterKey && meterKeys.has(meterKey)) || nameKeys.has(nameKey)) {
      skipped += 1;
      continue;
    }

    const resident = {
      id: crypto.randomUUID(),
      name,
      address,
      meterNumber,
      initialMeter: round3(initialMeter),
      active: row?.active !== false,
      createdAt: timestamp,
    };
    db.residents.push(resident);
    created.push(resident);
    if (meterKey) meterKeys.add(meterKey);
    nameKeys.add(nameKey);
  }

  if (created.length > 0) await persist();
  res.status(201).json({ created: created.length, skipped, residents: created });
});

app.put("/api/residents/:id", async (req, res) => {
  const resident = db.residents.find((r) => r.id === req.params.id);
  if (!resident) return res.status(404).json({ error: "Warga tidak ditemukan." });

  const body = req.body || {};
  const name = clean(body.name, 80);
  if (!name) return res.status(400).json({ error: "Nama warga wajib diisi." });

  const initialMeter = Number(body.initialMeter ?? resident.initialMeter ?? 0);
  if (!Number.isFinite(initialMeter) || initialMeter < 0) {
    return res.status(400).json({ error: "Meter awal tidak valid." });
  }

  resident.name = name;
  resident.address = clean(body.address, 120);
  resident.meterNumber = clean(body.meterNumber, 40);
  resident.initialMeter = round3(initialMeter);
  resident.active = body.active !== false;
  resident.updatedAt = nowIso();

  await persist();
  res.json({ resident });
});

app.delete("/api/residents/:id", async (req, res) => {
  const index = db.residents.findIndex((r) => r.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: "Warga tidak ditemukan." });

  const [removed] = db.residents.splice(index, 1);
  const before = db.readings.length;
  db.readings = db.readings.filter((r) => r.residentId !== removed.id);
  db.deposits = (db.deposits || []).filter(
    (deposit) => deposit.residentId !== removed.id,
  );
  await persist();
  res.json({ ok: true, removedReadings: before - db.readings.length });
});

/* ------------------------------- Readings -------------------------- */

app.get("/api/readings/context", (req, res) => {
  const period = String(req.query.period || currentPeriod());
  if (!isPeriod(period)) {
    return res.status(400).json({ error: "Periode tidak valid." });
  }

  const residents = [...db.residents]
    .sort((a, b) => a.name.localeCompare(b.name, "id"))
    .map((resident) => {
      const usages = recentUsages(resident.id, period);
      return {
        ...resident,
        suggestedStart: suggestedStart(resident, period),
        recentUsages: usages,
        avgUsage3: averageUsage(usages),
        reading:
          db.readings.find(
            (r) => r.residentId === resident.id && r.period === period,
          ) || null,
      };
    });

  res.json({ period, settings: db.settings, residents });
});

app.get("/api/readings/template.csv", (req, res) => {
  const period = String(req.query.period || currentPeriod());
  if (!isPeriod(period)) {
    return res.status(400).json({ error: "Periode tidak valid." });
  }

  const lines = [
    ["no meter", "nama", "meter awal", "meter akhir", "keterangan"].join(";"),
  ];

  [...db.residents]
    .sort((a, b) => a.name.localeCompare(b.name, "id"))
    .forEach((resident) => {
      const reading =
        db.readings.find(
          (r) => r.residentId === resident.id && r.period === period,
        ) || null;
      lines.push(
        [
          resident.meterNumber,
          resident.name,
          reading ? reading.meterStart : suggestedStart(resident, period),
          reading ? reading.meterEnd : "",
          reading ? reading.note : "",
        ]
          .map(csvCell)
          .join(";"),
      );
    });

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="catatan-meter-${period}.csv"`,
  );
  res.send("\uFEFF" + lines.join("\r\n"));
});

app.put("/api/readings", async (req, res) => {
  const { period, readings } = req.body || {};
  if (!isPeriod(period)) {
    return res.status(400).json({ error: "Periode tidak valid." });
  }
  if (!Array.isArray(readings)) {
    return res.status(400).json({ error: "Data pencatatan tidak valid." });
  }

  const rate = Number(db.settings.rate) || 0;
  const fixedFee = Number(db.settings.fixedFee) || 0;
  const prepared = [];

  for (const item of readings) {
    const resident = db.residents.find((r) => r.id === item?.residentId);
    if (!resident) {
      return res.status(400).json({ error: "Ada warga yang tidak ditemukan." });
    }

    const endRaw = item.meterEnd;
    if (endRaw === "" || endRaw == null) continue;
    const end = Number(endRaw);
    const start =
      item.meterStart === "" || item.meterStart == null
        ? suggestedStart(resident, period)
        : Number(item.meterStart);

    if (!Number.isFinite(end) || end < 0) {
      return res
        .status(400)
        .json({ error: `Meter akhir ${resident.name} tidak valid.` });
    }
    if (!Number.isFinite(start) || start < 0) {
      return res
        .status(400)
        .json({ error: `Meter awal ${resident.name} tidak valid.` });
    }
    if (end < start) {
      return res.status(400).json({
        error: `Meter akhir ${resident.name} lebih kecil dari meter awal.`,
      });
    }

    const usage = round3(end - start);
    prepared.push({
      resident,
      meterStart: round3(start),
      meterEnd: round3(end),
      usage,
      amount: computeAmount(usage, rate, fixedFee),
      note: clean(item.note, 300),
    });
  }

  if (prepared.length === 0) {
    return res.status(400).json({ error: "Belum ada angka meter akhir yang diisi." });
  }

  const timestamp = nowIso();
  let created = 0;
  let updated = 0;

  for (const row of prepared) {
    const existing = db.readings.find(
      (r) => r.residentId === row.resident.id && r.period === period,
    );
    if (existing) {
      const existingRate =
        existing.rate == null || !Number.isFinite(Number(existing.rate))
          ? rate
          : Number(existing.rate);
      const existingFixedFee =
        existing.fixedFee == null || !Number.isFinite(Number(existing.fixedFee))
          ? fixedFee
          : Number(existing.fixedFee);
      const amount = computeAmount(row.usage, existingRate, existingFixedFee);
      Object.assign(existing, {
        meterStart: row.meterStart,
        meterEnd: row.meterEnd,
        usage: row.usage,
        rate: existingRate,
        fixedFee: existingFixedFee,
        amount,
        note: row.note,
        updatedAt: timestamp,
      });
      if (Number(existing.depositUsed) > 0) {
        setReadingDepositUsed(
          existing,
          Math.min(Number(existing.depositUsed), amount),
        );
      }
      updated += 1;
    } else {
      db.readings.push({
        id: crypto.randomUUID(),
        residentId: row.resident.id,
        period,
        meterStart: row.meterStart,
        meterEnd: row.meterEnd,
        usage: row.usage,
        rate,
        fixedFee,
        amount: row.amount,
        status: "unpaid",
        paidAt: null,
        paidViaDeposit: false,
        depositUsed: 0,
        depositApplied: [],
        note: row.note,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      created += 1;
    }
  }

  await persist();
  res.json({ ok: true, created, updated, period });
});

app.post("/api/readings/:id/deposit", async (req, res) => {
  const reading = db.readings.find((r) => r.id === req.params.id);
  if (!reading) return res.status(404).json({ error: "Tagihan tidak ditemukan." });

  const body = req.body || {};
  const addAmount = Math.round(Number(body.addAmount ?? 0));
  if (!Number.isFinite(addAmount) || addAmount < 0) {
    return res.status(400).json({ error: "Nominal titipan tidak valid." });
  }

  const usedNow = Number(reading.depositUsed) || 0;
  const hasUsed = body.used !== undefined && body.used !== null && body.used !== "";
  const target = hasUsed
    ? Math.round(Number(body.used))
    : usedNow;
  const amount = Number(reading.amount) || 0;

  if (!Number.isFinite(target) || target < 0) {
    return res.status(400).json({ error: "Pemakaian titipan tidak valid." });
  }
  if (target > amount) {
    return res
      .status(400)
      .json({ error: "Pemakaian titipan melebihi total tagihan." });
  }
  if (target > usedNow) {
    const balance = depositBalance(reading.residentId);
    if (target - usedNow > balance + addAmount) {
      return res.status(400).json({ error: "Saldo titipan tidak mencukupi." });
    }
    if (reading.status === "paid" && !reading.paidViaDeposit) {
      return res.status(400).json({
        error: "Tagihan sudah lunas. Batalkan status lunas dulu untuk memakai titipan.",
      });
    }
  }

  if (addAmount > 0) {
    const timestamp = nowIso();
    db.deposits.push({
      id: crypto.randomUUID(),
      residentId: reading.residentId,
      period: reading.period,
      amount: addAmount,
      remaining: addAmount,
      note: clean(body.note, 300),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  setReadingDepositUsed(reading, target);
  reading.updatedAt = nowIso();
  await persist();
  res.json({
    reading,
    depositBalance: depositBalance(reading.residentId),
  });
});

app.patch("/api/readings/:id/pay", async (req, res) => {
  const reading = db.readings.find((r) => r.id === req.params.id);
  if (!reading) return res.status(404).json({ error: "Tagihan tidak ditemukan." });

  const paid = req.body?.paid !== false;
  const coveredByDeposit =
    Number(reading.depositUsed) >= Number(reading.amount);
  if (!paid && coveredByDeposit) {
    return res.status(400).json({
      error:
        "Tagihan sudah lunas melalui titipan. Kurangi pemakaian titipan untuk membatalkannya.",
    });
  }
  reading.status = paid ? "paid" : "unpaid";
  reading.paidAt = paid ? nowIso() : null;
  reading.paidViaDeposit = paid && coveredByDeposit;
  reading.updatedAt = nowIso();
  await persist();
  res.json({ reading });
});

app.delete("/api/readings/:id", async (req, res) => {
  const index = db.readings.findIndex((r) => r.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: "Tagihan tidak ditemukan." });
  const [removed] = db.readings.splice(index, 1);
  if (Number(removed.depositUsed) > 0) {
    setReadingDepositUsed(removed, 0);
  }
  await persist();
  res.json({ ok: true });
});

/* ------------------------------- Deposits -------------------------- */

app.post("/api/deposits", async (req, res) => {
  const body = req.body || {};
  const resident = db.residents.find((r) => r.id === body.residentId);
  if (!resident) return res.status(404).json({ error: "Warga tidak ditemukan." });

  const amount = Math.round(Number(body.amount));
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "Nominal titipan harus lebih dari 0." });
  }

  const period = isPeriod(body.period) ? body.period : currentPeriod();
  const timestamp = nowIso();
  const deposit = {
    id: crypto.randomUUID(),
    residentId: resident.id,
    period,
    amount,
    remaining: amount,
    note: clean(body.note, 300),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.deposits.push(deposit);
  await persist();
  res.status(201).json({
    deposit,
    depositBalance: depositBalance(resident.id),
  });
});

app.delete("/api/deposits/:id", async (req, res) => {
  const index = (db.deposits || []).findIndex((d) => d.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: "Titipan tidak ditemukan." });

  const deposit = db.deposits[index];
  if (Number(deposit.remaining) !== Number(deposit.amount)) {
    return res.status(400).json({
      error: "Titipan sudah dipakai. Kurangi pemakaian pada tagihan terlebih dahulu.",
    });
  }

  db.deposits.splice(index, 1);
  await persist();
  res.json({ ok: true });
});

/* ------------------------------- Settings -------------------------- */

app.put("/api/settings", async (req, res) => {
  const body = req.body || {};
  const rate = Number(body.rate);
  const fixedFee = Number(body.fixedFee);
  if (!Number.isFinite(rate) || rate < 0) {
    return res.status(400).json({ error: "Tarif per m³ tidak valid." });
  }
  if (!Number.isFinite(fixedFee) || fixedFee < 0) {
    return res.status(400).json({ error: "Biaya beban tidak valid." });
  }
  db.settings = {
    orgName: clean(body.orgName, 80) || DEFAULT_SETTINGS.orgName,
    rate: Math.round(rate),
    fixedFee: Math.round(fixedFee),
  };
  await persist();
  res.json({ settings: db.settings });
});

/* ------------------------------- Export ---------------------------- */

const csvCell = (value) => {
  const s = String(value ?? "");
  return /[;"\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

app.get("/api/export.csv", (req, res) => {
  const period = String(req.query.period || currentPeriod());
  if (!isPeriod(period)) {
    return res.status(400).json({ error: "Periode tidak valid." });
  }

  const records = db.readings
    .filter((r) => r.period === period)
    .map((r) => ({
      reading: r,
      resident: db.residents.find((x) => x.id === r.residentId),
    }))
    .filter((x) => x.resident)
    .sort((a, b) => a.resident.name.localeCompare(b.resident.name, "id"));

  const headers = [
    "No",
    "Nama",
    "Alamat",
    "No. Meter",
    "Meter Awal",
    "Meter Akhir",
    "Pemakaian (m3)",
    "Tarif per m3",
    "Biaya Beban",
    "Total Tagihan",
    "Status",
    "Tanggal Bayar",
    "Keterangan",
  ];

  const lines = [headers.join(";")];
  records.forEach(({ resident, reading }, index) => {
    lines.push(
      [
        index + 1,
        resident.name,
        resident.address,
        resident.meterNumber,
        reading.meterStart,
        reading.meterEnd,
        reading.usage,
        reading.rate,
        reading.fixedFee,
        reading.amount,
        reading.status === "paid" ? "Lunas" : "Belum lunas",
        reading.paidAt
          ? new Date(reading.paidAt).toLocaleDateString("id-ID")
          : "",
        reading.note,
      ]
        .map(csvCell)
        .join(";"),
    );
  });

  const total = records.reduce((s, x) => s + Number(x.reading.amount || 0), 0);
  lines.push("");
  lines.push(["", "", "", "", "", "", "", "", "TOTAL", total].map(csvCell).join(";"));

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="tagihan-air-${period}.csv"`,
  );
  res.send("\uFEFF" + lines.join("\r\n"));
});

app.get("/api/backup", (_req, res) => {
  const filename = `sumur-backup-${new Date().toISOString().slice(0, 10)}.json`;
  if (USE_TIDB) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(JSON.stringify(db, null, 2));
  }
  res.download(DB_FILE, filename);
});

function rekapHtml(period) {
  const label = monthLabelServer(period).toUpperCase();
  const orgName = db.settings.orgName || "Pemakaian Air Sumur Warga";

  // Hanya warga yang sudah memiliki catatan meter pada periode ini.
  const allRows = db.residents
    .filter((r) =>
      db.readings.some(
        (x) => x.residentId === r.id && x.period === period,
      ),
    )
    .map((resident) => {
      const reading = db.readings.find(
        (x) => x.residentId === resident.id && x.period === period,
      );
      return {
        name: resident.name,
        letter: initialLetter(resident.name),
        address: resident.address || "",
        meterStart: reading.meterStart,
        meterEnd: reading.meterEnd,
        usage: reading.usage,
        amount: reading.amount,
      };
    })
    .sort((a, b) => {
      if (a.letter !== b.letter) {
        if (a.letter === "#") return 1;
        if (b.letter === "#") return -1;
        return a.letter.localeCompare(b.letter);
      }
      return (
        a.name.localeCompare(b.name, "id") ||
        a.address.localeCompare(b.address, "id")
      );
    });

  allRows.forEach((row, index) => {
    row.no = index + 1;
  });

  const totalUsage = allRows.reduce((s, r) => s + r.usage, 0);
  const totalAmount = allRows.reduce((s, r) => s + r.amount, 0);

  const fmtRp = (n) => {
    const v = Number(n) || 0;
    return v.toLocaleString("id-ID");
  };

  const sourceRowsHtml = allRows
    .map((r) => {
      const meterStartStr =
        r.meterStart != null ? String(r.meterStart) : "";
      const meterEndStr = r.meterEnd != null ? String(r.meterEnd) : "";
      return `<tr data-letter="${r.letter}">
        <td class="c-no">${r.no}</td>
        <td class="c-nama">${r.name}</td>
        <td class="c-alamat">${r.address}</td>
        <td class="c-awal">${meterStartStr}</td>
        <td class="c-akhir">${meterEndStr}</td>
        <td class="c-pakai">${r.usage} M³</td>
        <td class="c-bayar"><span class="rp">Rp</span>${fmtRp(r.amount)}</td>
      </tr>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Rekap ${label} — ${orgName}</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body {
    font-family: Arial, Helvetica, sans-serif;
    background: #eee;
    color: #111;
  }

  .toolbar {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 24px;
    background: #1a1a2e;
    color: #fff;
    box-shadow: 0 2px 12px rgba(0,0,0,.25);
  }
  .toolbar h3 { font-size: 15px; font-weight: 600; margin-right: auto; }
  .toolbar button, .toolbar a {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 8px 16px;
    border: none;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    transition: background .15s;
  }
  .btn-pdf { background: #e74c3c; color: #fff; }
  .btn-pdf:hover { background: #c0392b; }
  .btn-jpg { background: #2980b9; color: #fff; }
  .btn-jpg:hover { background: #1f6fa5; }
  .btn-back { background: rgba(255,255,255,.15); color: #fff; }
  .btn-back:hover { background: rgba(255,255,255,.25); }
  .toolbar .sep { width: 1px; height: 24px; background: rgba(255,255,255,.2); }
  .toolbar .info { font-size: 12px; opacity: .7; }

  .pages-container {
    padding: 72px 0 40px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 32px;
  }

  .rekap-page {
    background: #fff;
    width: 1123px;
    height: 794px;
    padding: 28px 28px 20px;
    box-shadow: 0 2px 16px rgba(0,0,0,.12);
    page-break-after: always;
    position: relative;
  }
  .rekap-page:last-child { page-break-after: auto; }

  .rekap-header {
    text-align: center;
    margin-bottom: 10px;
  }
  .rekap-header h1 {
    font-size: 24px;
    font-weight: bold;
    margin-bottom: 2px;
  }
  .rekap-header h2 {
    font-size: 22px;
    font-weight: bold;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 20px;
  }
  th, td {
    border: 2px solid #111;
    padding: 5px 8px;
    text-align: left;
    vertical-align: middle;
  }
  thead th {
    background: #d9d9d9;
    font-weight: bold;
    text-align: center;
    font-size: 20px;
    padding: 6px 8px;
    white-space: nowrap;
  }

  .c-no { text-align: right; white-space: nowrap; }
  .c-nama { font-weight: 600; }
  .c-alamat { text-align: center; }
  .c-awal { text-align: center; background: #d5f5d5; white-space: nowrap; }
  .c-akhir { text-align: center; background: #fde3d5; white-space: nowrap; }
  .c-pakai { text-align: right; background: #ffff00; font-weight: 600; white-space: nowrap; }
  .c-bayar { text-align: right; background: #d0e8ff; font-weight: 600; white-space: nowrap; }
  .c-bayar .rp { float: left; font-weight: 400; }

  thead .c-awal { background: #d5f5d5; }
  thead .c-akhir { background: #fde3d5; }
  thead .c-pakai { background: #ffff00; }
  thead .c-bayar { background: #d0e8ff; }

  .group-row td {
    padding: 4px 8px;
    background: #e6eeec;
    font-size: 11.5px;
    color: #35544e;
  }
  .group-letter {
    font-size: 22px;
    font-weight: bold;
    letter-spacing: 0.08em;
    color: #ff0000ff;
  }
  .group-count {
    float: right;
    padding-top: 3px;
    font-size: 10.5px;
    font-weight: 600;
    color: #55706a;
  }
  #rekapSource {
    position: fixed;
    top: 0;
    left: -10000px;
    width: 1067px;
    visibility: hidden;
    pointer-events: none;
  }
  .total-row { font-weight: bold; font-size: 24px; }
  .total-row .c-total-label {
    text-align: center;
    font-weight: bold;
    font-size: 24px;
    background: #fff;
  }

  .page-label {
    position: absolute;
    bottom: 8px;
    right: 16px;
    font-size: 11px;
    color: #999;
  }

  /* Download overlay */
  .dl-overlay {
    display: none;
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,.6);
    z-index: 200;
    justify-content: center;
    align-items: center;
  }
  .dl-overlay.active { display: flex; }
  .dl-card {
    background: #fff;
    border-radius: 16px;
    padding: 28px 32px;
    max-width: 420px;
    width: 90%;
    box-shadow: 0 8px 40px rgba(0,0,0,.3);
    text-align: center;
  }
  .dl-card h3 { font-size: 18px; margin-bottom: 8px; }
  .dl-card p { font-size: 13px; color: #666; margin-bottom: 18px; }
  .dl-card .progress-bar {
    height: 6px; background: #eee; border-radius: 4px;
    overflow: hidden; margin-bottom: 12px;
  }
  .dl-card .progress-fill {
    height: 100%; background: #2980b9; border-radius: 4px;
    transition: width .3s;
    width: 0%;
  }
  .dl-card .status { font-size: 12px; color: #999; }

  @page { size: A4 landscape; margin: 8mm; }

  @media print {
    .toolbar { display: none !important; }
    .dl-overlay { display: none !important; }
    body { background: #fff; }
    .pages-container { padding: 0; gap: 0; }
    .rekap-page {
      box-shadow: none;
      width: 100%;
      height: auto;
      min-height: 0;
      padding: 0;
    }
    .page-label { display: none; }
  }
</style>
</head>
<body>

<div class="toolbar">
  <a class="btn-back" href="/">← Kembali</a>
  <div class="sep"></div>
  <h3>Rekap ${label}</h3>
  <span class="info" id="pageInfo">${allRows.length} warga</span>
  <div class="sep"></div>
  <a class="btn-pdf" href="/rekap.pdf?period=${period}">📄 Download PDF</a>
  <button class="btn-jpg" onclick="downloadJpg()">🖼️ Download JPG per Halaman</button>
</div>

<div class="pages-container" id="pagesContainer"></div>

<div id="rekapSource">
  <table>
    <thead>
      <tr>
        <th class="c-no">NO</th>
        <th class="c-nama">NAMA</th>
        <th class="c-nama">ALAMAT</th>
        <th class="c-nama">AWAL</th>
        <th class="c-nama">AKHIR</th>
        <th class="c-nama">PEMAKAIAN</th>
        <th class="c-nama">BAYAR</th>
      </tr>
    </thead>
    <tbody>
      ${sourceRowsHtml}
    </tbody>
  </table>
</div>

<div class="dl-overlay" id="dlOverlay">
  <div class="dl-card">
    <h3 id="dlTitle">Menyiapkan file…</h3>
    <p id="dlText">Mohon tunggu sebentar</p>
    <div class="progress-bar"><div class="progress-fill" id="dlProgress"></div></div>
    <div class="status" id="dlStatus"></div>
  </div>
</div>

<script src="/vendor/html2canvas.min.js"></script>
<script>
const PERIOD_LABEL = ${JSON.stringify(label)};
const ORG_NAME = ${JSON.stringify(orgName)};
const ROW_COUNT = ${allRows.length};
const TOTAL_USAGE = ${totalUsage};
const TOTAL_AMOUNT = ${JSON.stringify(fmtRp(totalAmount))};

function showOverlay(title, text) {
  document.getElementById('dlTitle').textContent = title;
  document.getElementById('dlText').textContent = text;
  document.getElementById('dlProgress').style.width = '0%';
  document.getElementById('dlStatus').textContent = '';
  document.getElementById('dlOverlay').classList.add('active');
}
function hideOverlay() {
  document.getElementById('dlOverlay').classList.remove('active');
}
function setProgress(pct, status) {
  document.getElementById('dlProgress').style.width = pct + '%';
  if (status) document.getElementById('dlStatus').textContent = status;
}

function layoutRekap() {
  const container = document.getElementById('pagesContainer');
  const source = document.getElementById('rekapSource');
  const sourceRows = [...source.querySelectorAll('tbody tr')];
  const sourceHead = source.querySelector('thead');
  const measuredWidths = [...sourceHead.querySelectorAll('th')].map(
    (th) => th.getBoundingClientRect().width,
  );
  const measuredTotal = measuredWidths.reduce((sum, width) => sum + width, 0);
  const columnWidths = measuredTotal
    ? measuredWidths.map((width) => (width / measuredTotal) * 1067)
    : [];
  container.innerHTML = '';

  function makePage(isFirst) {
    const page = document.createElement('div');
    page.className = 'rekap-page';

    if (isFirst) {
      const header = document.createElement('div');
      header.className = 'rekap-header';
      const title = document.createElement('h1');
      title.textContent = ORG_NAME;
      const period = document.createElement('h2');
      period.textContent = PERIOD_LABEL;
      header.append(title, period);
      page.appendChild(header);
    }

    const table = document.createElement('table');
    if (columnWidths.length) {
      const colgroup = document.createElement('colgroup');
      for (const width of columnWidths) {
        const col = document.createElement('col');
        col.style.width = width.toFixed(2) + 'px';
        colgroup.appendChild(col);
      }
      table.appendChild(colgroup);
    }
    table.appendChild(sourceHead.cloneNode(true));
    const tbody = document.createElement('tbody');
    table.appendChild(tbody);
    page.appendChild(table);
    container.appendChild(page);
    return { page, table, tbody };
  }

  function fits(page) {
    const pageBottom = page.page.getBoundingClientRect().bottom;
    const tableBottom = page.table.getBoundingClientRect().bottom;
    return tableBottom <= pageBottom - 20;
  }

  function makeGroupRow(letter, continued) {
    const row = document.createElement('tr');
    row.className = 'group-row';
    const cell = document.createElement('td');
    cell.colSpan = 7;
    const label = document.createElement('span');
    label.className = 'group-letter';
    label.textContent = letter;
    cell.appendChild(label);
    if (continued) {
      const marker = document.createElement('span');
      marker.className = 'group-count';
      marker.textContent = 'lanjutan';
      cell.appendChild(marker);
    }
    row.appendChild(cell);
    return row;
  }

  function makeTotalRow() {
    const row = document.createElement('tr');
    row.className = 'total-row';
    const label = document.createElement('td');
    label.colSpan = 5;
    label.className = 'c-total-label';
    label.textContent = 'TOTAL';
    const usage = document.createElement('td');
    usage.className = 'c-pakai';
    usage.textContent = TOTAL_USAGE + ' M³';
    const amount = document.createElement('td');
    amount.className = 'c-bayar';
    const rp = document.createElement('span');
    rp.className = 'rp';
    rp.textContent = 'Rp';
    amount.append(rp, document.createTextNode(TOTAL_AMOUNT));
    row.append(label, usage, amount);
    return row;
  }

  let page = makePage(true);
  let currentLetter = null;
  let pageHasDataForCurrentLetter = false;
  let groupRowOnPage = null;

  function appendGroup(letter, continued) {
    const row = makeGroupRow(letter, continued);
    page.tbody.appendChild(row);
    groupRowOnPage = row;
  }

  for (const sourceRow of sourceRows) {
    const letter = sourceRow.dataset.letter;

    if (letter !== currentLetter) {
      currentLetter = letter;
      pageHasDataForCurrentLetter = false;
      appendGroup(letter, false);
      if (!fits(page)) {
        page.tbody.removeChild(groupRowOnPage);
        page = makePage(false);
        appendGroup(letter, false);
      }
    }

    const row = sourceRow.cloneNode(true);
    page.tbody.appendChild(row);
    if (!fits(page)) {
      page.tbody.removeChild(row);
      if (pageHasDataForCurrentLetter) {
        page = makePage(false);
        appendGroup(currentLetter, true);
      } else {
        if (groupRowOnPage && groupRowOnPage.parentNode === page.tbody) {
          page.tbody.removeChild(groupRowOnPage);
        }
        page = makePage(false);
        appendGroup(currentLetter, false);
      }
      page.tbody.appendChild(row);
    }
    pageHasDataForCurrentLetter = true;
  }

  const totalRow = makeTotalRow();
  page.tbody.appendChild(totalRow);
  if (!fits(page)) {
    page.tbody.removeChild(totalRow);
    page = makePage(false);
    page.tbody.appendChild(totalRow);
  }

  document.getElementById('pageInfo').textContent =
    ROW_COUNT + ' warga · ' + container.children.length + ' halaman';
}

async function capturePages() {
  const pages = document.querySelectorAll('.rekap-page');
  const canvases = [];
  for (let i = 0; i < pages.length; i++) {
    setProgress(Math.round((i / pages.length) * 80), 'Rendering halaman ' + (i+1) + '/' + pages.length + '…');
    const canvas = await html2canvas(pages[i], {
      scale: 2,
      backgroundColor: '#ffffff',
      useCORS: true,
      logging: false,
    });
    canvases.push(canvas);
  }
  return canvases;
}

async function downloadJpg() {
  if (typeof window.html2canvas !== 'function') {
    alert('Library gambar tidak termuat. Muat ulang halaman lalu coba lagi.');
    return;
  }
  showOverlay('Membuat JPG…', 'Merender halaman ke gambar');
  try {
    const canvases = await capturePages();
    setProgress(85, 'Menyimpan gambar…');

    for (let i = 0; i < canvases.length; i++) {
      setProgress(85 + Math.round((i / canvases.length) * 14), 'Mengunduh halaman ' + (i+1) + '…');
      const dataUrl = canvases[i].toDataURL('image/jpeg', 0.95);
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = 'Rekap_' + PERIOD_LABEL.replace(/\\s+/g, '_') + '_Hal_' + (i+1) + '.jpg';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      // Small delay between downloads so browser doesn't block them
      await new Promise(r => setTimeout(r, 400));
    }

    setProgress(100, 'Selesai!');
    setTimeout(hideOverlay, 800);
  } catch (e) {
    console.error(e);
    alert('Gagal membuat JPG: ' + e.message);
    hideOverlay();
  }
}

layoutRekap();
</script>
</body>
</html>`;
}

function rekapPetugasHtml(period) {
  const [year, month] = String(period).split("-").map(Number);
  const label = monthLabelServer(period).toUpperCase(); // "SEPTEMBER 2026" (judul/filename)
  const monthName = MONTH_NAMES[month - 1].toUpperCase(); // "SEPTEMBER" (subjudul halaman, seperti referensi)
  const orgName = db.settings.orgName || "Pemakaian Air Sumur Warga";
  const fmtRp = (n) => {
    const v = Number(n) || 0;
    // Format petugas menggunakan pemisah ribuan koma seperti referensi cetak petugas.
    return v.toLocaleString("id-ID").replace(/\./g, ",");
  };

  // Order petugas = urutan abjad (A–Z, lalu #), sama seperti rekap PDF/JPG utama,
  // hanya warga yang sudah ada catatan meter-nya pada periode yang dipilih.
  const readingById = {};
  for (const r of db.readings) {
    if (r.period === period) readingById[r.residentId] = r;
  }

  const rows = db.residents
    .filter((resident) => readingById[resident.id])
    .map((resident) => {
      const r = readingById[resident.id];
      return {
        name: resident.name,
        letter: initialLetter(resident.name),
        address: resident.address || "",
        meterStart: r.meterStart != null ? String(r.meterStart) : "",
        meterEnd: r.meterEnd != null ? String(r.meterEnd) : "",
        usage: r.usage,
        amount: r.amount,
      };
    })
    .sort((a, b) => {
      if (a.letter !== b.letter) {
        if (a.letter === "#") return 1;
        if (b.letter === "#") return -1;
        return a.letter.localeCompare(b.letter);
      }
      return (
        a.name.localeCompare(b.name, "id") ||
        a.address.localeCompare(b.address, "id")
      );
    });

  let no = 0;
  for (const row of rows) {
    row.no = ++no;
  }

  const totalUsage = rows.reduce((s, r) => s + r.usage, 0);
  const totalAmount = rows.reduce((s, r) => s + r.amount, 0);
  const totalAmount5 = Math.round(totalAmount * 0.05);

  const sourceRowsHtml = rows
    .map(
      (r) => `<tr data-letter="${r.letter}">
      <td class="c-no">${r.no}</td>
      <td class="c-nama">${r.name}</td>
      <td class="c-alamat">${r.address}</td>
      <td class="c-awal">${r.meterStart}</td>
      <td class="c-akhir">${r.meterEnd}</td>
      <td class="c-pakai">${r.usage} M³</td>
      <td class="c-bayar"><span class="rp">Rp</span>${fmtRp(r.amount)}</td>
      <td class="c-ket"></td>
    </tr>`,
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Rekap Petugas ${label} — ${orgName}</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body {
    font-family: Arial, Helvetica, sans-serif;
    background: #eee;
    color: #111;
  }
  .toolbar {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 24px;
    background: #1a1a2e;
    color: #fff;
    box-shadow: 0 2px 12px rgba(0,0,0,.25);
  }
  .toolbar h3 { font-size: 15px; font-weight: 600; margin-right: auto; }
  .toolbar button, .toolbar a {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 8px 16px; border: none; border-radius: 8px;
    font-size: 13px; font-weight: 600; cursor: pointer;
    text-decoration: none; transition: background .15s;
  }
  .btn-pdf { background: #166534; color: #fff; }
  .btn-jpg { background: #0f766e; color: #fff; }
  .btn-back { background: #374151; color: #fff; }
  .pages-container { padding: 68px 20px 20px; display: flex; flex-direction: column; gap: 10px; }
  .petugas-page {
    background: #fff;
    width: 816px;
    height: 1248px;
    padding: 28px 25px 24px;
    box-shadow: 0 2px 16px rgba(0,0,0,.12);
    page-break-after: always;
    position: relative;
    overflow: hidden;
  }
  .petugas-page:last-child { page-break-after: auto; }
  .petugas-header { text-align: center; margin-bottom: 12px; }
  .petugas-header h1 {
    font-size: 17px; font-weight: 700; letter-spacing: 0.2px;
  }
  .petugas-header h2 {
    font-size: 15px; font-weight: 600; margin-top: 4px; color: #374151;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
    table-layout: fixed;
  }
  colgroup col {}
  th, td {
    border: 1px solid #111;
    padding: 4px 6px;
    text-align: left;
    vertical-align: middle;
    white-space: nowrap;
    overflow: hidden;
  }
  thead th {
    background: #d9d9d9;
    font-weight: bold;
    text-align: center;
    font-size: 12px;
  }
  .c-no { text-align: right; }
  .c-nama { font-weight: 600; }
  .c-alamat { text-align: center; }
  .c-awal { text-align: center; background: #d5f5d5; }
  .c-akhir { text-align: center; background: #fde3d5; }
  .c-pakai { text-align: right; background: #ffff00; font-weight: 600; }
  .c-bayar { text-align: right; background: #cfe2f3; font-weight: 600; }
  .c-bayar .rp { float: left; font-weight: 400; }
  .c-ket { text-align: center; }
  .petugas-group-row {
    background: #e3efe8;
    font-weight: 700;
    font-size: 13px;
    color: #c00;
  }
  .petugas-group-row td {
    border: 1px solid #111;
    padding: 4px 6px;
    text-align: left;
  }
  .petugas-group-row .petugas-group-continued {
    margin-left: 8px;
    font-size: 11px;
    font-style: italic;
    font-weight: 400;
    color: #555;
  }
  .total-row { font-weight: bold; font-size: 13px; background: #f3f4f6; }
  .total-row td { border: 1px solid #111; }
  .five-row { font-weight: bold; font-size: 13px; background: #86c27a; color: #fff; }
  .five-row td { border: 1px solid #111; }
  #petugasSource {
    position: fixed;
    top: 0;
    left: -10000px;
    width: 766px;
    visibility: hidden;
    pointer-events: none;
  }
  .dl-overlay {
    position: fixed; inset: 0; z-index: 200; background: rgba(0,0,0,.55);
    display: none; align-items: center; justify-content: center;
  }
  .dl-card {
    background: #fff; padding: 24px 28px; border-radius: 10px;
    text-align: center; min-width: 260px;
  }
  .dl-card h3 { margin: 0 0 10px; font-size: 16px; }
  .dl-card p { margin: 0 0 14px; font-size: 13px; color: #444; }
  .progress-bar {
    width: 100%; height: 8px; background: #e5e7eb; border-radius: 4px;
    margin-bottom: 8px; overflow: hidden;
  }
  .progress-fill { height: 100%; width: 0%; background: #166534; }
  .status { font-size: 12px; color: #666; }
  @media print {
    .toolbar { display: none !important; }
    .dl-overlay { display: none !important; }
    body { background: #fff; }
    .pages-container { padding: 0; gap: 0; }
    .petugas-page {
      box-shadow: none; width: 100%; height: auto; min-height: 0; padding: 0;
      page-break-after: always;
    }
    .petugas-page:last-child { page-break-after: auto; }
  }
</style>
</head>
<body>
<div class="toolbar">
  <a class="btn-back" href="/">← Kembali</a>
  <div class="sep"></div>
  <h3>Rekap Petugas ${label}</h3>
  <span class="info" id="pageInfo">${rows.length} warga</span>
  <div class="sep"></div>
  <a class="btn-pdf" href="/rekap-petugas.pdf?period=${period}">📄 Download PDF</a>
  <button class="btn-jpg" onclick="downloadJpg()">🖼️ Download JPG per Halaman</button>
</div>

<div class="pages-container" id="pagesContainer"></div>

<div id="petugasSource">
  <table>
    <thead>
      <tr>
        <th class="c-no">NO</th>
        <th class="c-nama">NAMA</th>
        <th class="c-alamat">ALAMAT</th>
        <th class="c-nama">AWAL</th>
        <th class="c-nama">AKHIR</th>
        <th class="c-nama">PEMAKAIAN</th>
        <th class="c-nama">BAYAR</th>
        <th class="c-ket">KET</th>
      </tr>
    </thead>
    <tbody>
      ${sourceRowsHtml}
    </tbody>
  </table>
</div>

<div class="dl-overlay" id="dlOverlay">
  <div class="dl-card">
    <h3 id="dlTitle">Menyiapkan file…</h3>
    <p id="dlText">Mohon tunggu sebentar</p>
    <div class="progress-bar"><div class="progress-fill" id="dlProgress"></div></div>
    <div class="status" id="dlStatus"></div>
  </div>
</div>

<script src="/vendor/html2canvas.min.js"></script>
<script>
const PERIOD_LABEL = ${JSON.stringify(label)};
const MONTH_LABEL = ${JSON.stringify(monthName)};
const ORG_NAME = ${JSON.stringify(orgName)};
const ROW_COUNT = ${rows.length};
const TOTAL_USAGE = ${totalUsage};
const TOTAL_AMOUNT = ${JSON.stringify(fmtRp(totalAmount))};
const TOTAL_AMOUNT_RAW = ${totalAmount};
const FIVE_AMOUNT = ${JSON.stringify(fmtRp(totalAmount5))};

function setProgress(pct, status) {
  document.getElementById('dlProgress').style.width = pct + '%';
  if (status) document.getElementById('dlStatus').textContent = status;
}

function layoutPetugas() {
  const container = document.getElementById('pagesContainer');
  const source = document.getElementById('petugasSource');
  const sourceRows = [...source.querySelectorAll('tbody tr')];
  const sourceHead = source.querySelector('thead');
  // Lebar kolom menyesuaikan proporsi referensi cetak petugas (NO sempit,
  // NAMA lebar, enam kolom setelahnya sama), diskalakan ke lebar konten.
  const refWidths = [45, 206, 150, 150, 150, 150, 150, 150];
  const refTotal = refWidths.reduce((sum, w) => sum + w, 0);
  const columnWidths = refWidths.map((w) => (w / refTotal) * 766);
  container.innerHTML = '';

  function makePage() {
    const page = document.createElement('div');
    page.className = 'petugas-page';

    const header = document.createElement('div');
    header.className = 'petugas-header';
    const h1 = document.createElement('h1');
    h1.textContent = ORG_NAME;
    const h2 = document.createElement('h2');
    h2.textContent = MONTH_LABEL;
    header.append(h1, h2);
    page.appendChild(header);

    const table = document.createElement('table');
    if (columnWidths.length) {
      const colgroup = document.createElement('colgroup');
      for (const w of columnWidths) {
        const col = document.createElement('col');
        col.style.width = w.toFixed(2) + 'px';
        colgroup.appendChild(col);
      }
      table.appendChild(colgroup);
    }
    table.appendChild(sourceHead.cloneNode(true));
    const tbody = document.createElement('tbody');
    table.appendChild(tbody);
    page.appendChild(table);
    container.appendChild(page);
    return { page, table, tbody };
  }

  function fits(page) {
    const pageBottom = page.page.getBoundingClientRect().bottom;
    const tableBottom = page.table.getBoundingClientRect().bottom;
    return tableBottom <= pageBottom - 24;
  }

  function makeTotalRow() {
    const row = document.createElement('tr');
    row.className = 'total-row';
    const label = document.createElement('td');
    label.colSpan = 5;
    label.textContent = 'TOTAL';
    const usage = document.createElement('td');
    usage.className = 'c-pakai';
    usage.textContent = TOTAL_USAGE + ' M³';
    const amount = document.createElement('td');
    amount.className = 'c-bayar';
    const rp = document.createElement('span');
    rp.className = 'rp';
    rp.textContent = 'Rp';
    amount.append(rp, document.createTextNode(' ' + TOTAL_AMOUNT));
    const ket = document.createElement('td');
    ket.className = 'c-ket';
    row.append(label, usage, amount, ket);
    return row;
  }

  function makeFiveRow() {
    const row = document.createElement('tr');
    row.className = 'five-row';
    const pct = document.createElement('td');
    pct.colSpan = 3;
    pct.textContent = 'FEE 5%';
    const amount = document.createElement('td');
    amount.colSpan = 2;
    const rp = document.createElement('span');
    rp.className = 'rp';
    rp.textContent = 'Rp';
    amount.append(rp, document.createTextNode(' ' + FIVE_AMOUNT));
    const c1 = document.createElement('td');
    c1.className = 'c-ket';
    const c2 = document.createElement('td');
    c2.className = 'c-ket';
    const c3 = document.createElement('td');
    c3.className = 'c-ket';
    row.append(pct, amount, c1, c2, c3);
    return row;
  }

  let page = makePage();
  let currentLetter = null;
  let pageHasDataForCurrentLetter = false;
  let groupRowOnPage = null;

  function makeGroupRow(letter, continued) {
    const row = document.createElement('tr');
    row.className = 'petugas-group-row';
    const cell = document.createElement('td');
    cell.colSpan = 8;
    cell.textContent = letter;
    if (continued) {
      const marker = document.createElement('span');
      marker.className = 'petugas-group-continued';
      marker.textContent = 'lanjutan';
      cell.appendChild(marker);
    }
    row.appendChild(cell);
    return row;
  }

  function appendGroup(letter, continued) {
    const row = makeGroupRow(letter, continued);
    page.tbody.appendChild(row);
    groupRowOnPage = row;
  }

  for (const sourceRow of sourceRows) {
    const letter = sourceRow.dataset.letter;

    if (letter !== currentLetter) {
      currentLetter = letter;
      pageHasDataForCurrentLetter = false;
      appendGroup(letter, false);
      if (!fits(page)) {
        page.tbody.removeChild(groupRowOnPage);
        page = makePage();
        appendGroup(letter, false);
      }
    }

    const row = sourceRow.cloneNode(true);
    page.tbody.appendChild(row);
    if (!fits(page)) {
      page.tbody.removeChild(row);
      if (pageHasDataForCurrentLetter) {
        // Grup berlanjut ke halaman berikutnya.
        page = makePage();
        appendGroup(currentLetter, true);
      } else {
        // Jangan biarkan baris grup menggantung tanpa data di dasar halaman.
        if (groupRowOnPage && groupRowOnPage.parentNode === page.tbody) {
          page.tbody.removeChild(groupRowOnPage);
        }
        page = makePage();
        appendGroup(currentLetter, false);
      }
      page.tbody.appendChild(row);
    }
    pageHasDataForCurrentLetter = true;
  }

  const totalRow = makeTotalRow();
  page.tbody.appendChild(totalRow);
  if (!fits(page)) {
    page.tbody.removeChild(totalRow);
    page = makePage();
    page.tbody.appendChild(totalRow);
  }

  const fiveRow = makeFiveRow();
  page.tbody.appendChild(fiveRow);
  if (!fits(page)) {
    page.tbody.removeChild(fiveRow);
    page = makePage();
    page.tbody.appendChild(fiveRow);
  }

  document.getElementById('pageInfo').textContent =
    ROW_COUNT + ' warga · ' + container.children.length + ' halaman';
}

async function capturePages() {
  const pages = document.querySelectorAll('.petugas-page');
  const canvases = [];
  for (let i = 0; i < pages.length; i++) {
    setProgress(Math.round((i / pages.length) * 80), 'Rendering halaman ' + (i + 1) + '/' + pages.length + '…');
    const canvas = await html2canvas(pages[i], {
      scale: 2,
      backgroundColor: '#ffffff',
      useCORS: true,
      logging: false,
    });
    canvases.push(canvas);
  }
  return canvases;
}

async function downloadJpg() {
  if (typeof window.html2canvas !== 'function') {
    alert('Library gambar tidak termuat. Muat ulang halaman lalu coba lagi.');
    return;
  }
  showOverlay('Membuat JPG…', 'Merender halaman ke gambar');
  try {
    const canvases = await capturePages();
    setProgress(85, 'Menyimpan gambar…');

    for (let i = 0; i < canvases.length; i++) {
      setProgress(85 + Math.round((i / canvases.length) * 14), 'Mengunduh halaman ' + (i + 1) + '…');
      const dataUrl = canvases[i].toDataURL('image/jpeg', 0.95);
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download =
        'Rekap_Petugas_' + PERIOD_LABEL.replace(/\s+/g, '_') + '_Hal_' + (i + 1) + '.jpg';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      await new Promise((r) => setTimeout(r, 400));
    }

    setProgress(100, 'Selesai!');
    setTimeout(hideOverlay, 800);
  } catch (e) {
    console.error(e);
    alert('Gagal membuat JPG: ' + e.message);
    hideOverlay();
  }
}

function showOverlay(title, text) {
  const overlay = document.getElementById('dlOverlay');
  overlay.style.display = 'flex';
  document.getElementById('dlTitle').textContent = title;
  document.getElementById('dlText').textContent = text;
  document.getElementById('dlProgress').style.width = '0%';
  document.getElementById('dlStatus').textContent = '';
}

function hideOverlay() {
  document.getElementById('dlOverlay').style.display = 'none';
}

layoutPetugas();
</script>
</body>
</html>`;
}

function cetakRekeningHtml(period) {
  const [year, month] = String(period).split("-").map(Number);
  const label = monthLabelServer(period).toUpperCase(); // "SEPTEMBER 2026"
  const monthName = MONTH_NAMES[month - 1].toUpperCase(); // "SEPTEMBER"
  const prevMonthName = MONTH_NAMES[(month + 10) % 12].toUpperCase(); // bulan sebelumnya
  const orgName = db.settings.orgName || "Pemakaian Air Sumur Warga";
  const quotedName = String(orgName).match(/"([^"]+)"/)?.[1];
  const pamdusName = quotedName ? `PAMDUS "${quotedName}"` : orgName;
  const orgAddress = "JETIS WETAN, PACAREJO, SEMANU, GUNUNGKIDUL";
  const esc = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (ch) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[ch],
    );
  const fmtAmount = (n) =>
    (Number(n) || 0).toLocaleString("id-ID").replace(/\./g, ",");
  const fmtMoney = (n) => "RP " + (Number(n) || 0).toLocaleString("id-ID");

  const readingById = new Map();
  for (const r of db.readings) {
    if (r.period === period) readingById.set(r.residentId, r);
  }

  // Urutan abjad nama (A–Z), konsisten dengan rekap utama dan cetak petugas.
  const rows = [];
  for (const resident of db.residents) {
    const r = readingById.get(resident.id);
    if (!r) continue;
    const rate = Number(r.rate ?? db.settings.rate ?? 0);
    const fixedFee = Number(r.fixedFee ?? db.settings.fixedFee ?? 0);
    rows.push({
      no: 0,
      name: resident.name || "",
      address: resident.address || "",
      meterStart: r.meterStart != null ? String(r.meterStart) : "",
      meterEnd: r.meterEnd != null ? String(r.meterEnd) : "",
      usage: r.usage != null ? String(r.usage) : "",
      amount: fmtAmount(
        r.amount != null ? r.amount : computeAmount(r.usage, rate, fixedFee),
      ),
      rate: fmtMoney(rate),
      fixedFee: fmtMoney(fixedFee),
    });
  }

  rows.sort(
    (a, b) =>
      a.name.localeCompare(b.name, "id") ||
      a.address.localeCompare(b.address, "id"),
  );
  rows.forEach((row, index) => {
    row.no = index + 1;
  });

  const receiptRow = (labelText, valueText, valueClass = "") => `
          <div class="receipt-row">
            <span class="label">${esc(labelText)}</span>
            <span class="colon">:</span>
            <span class="value ${valueClass}">${esc(valueText)}</span>
          </div>`;

  const receiptHtml = (r) => `
        <div class="receipt">
          <div class="receipt-header">
            <div class="receipt-title">REKENING PEMBAYARAN TAGIHAN</div>
            <div class="receipt-org">${esc(pamdusName)}</div>
            <div class="receipt-address">${esc(orgAddress)}</div>
          </div>
          <div class="receipt-block">
            ${receiptRow("NO", r.no)}
            ${receiptRow("BULAN", monthName)}
            ${receiptRow("NAMA", r.name, "bold")}
            ${receiptRow("ALAMAT", r.address)}
          </div>
          <div class="receipt-block">
            ${receiptRow("STAND METER", "")}
            ${receiptRow("BULAN " + prevMonthName, r.meterStart + " M³", "num")}
            ${receiptRow("BULAN INI", r.meterEnd + " M³", "num")}
            ${receiptRow("PEMAKAIAN", r.usage + " M³", "num")}
          </div>
          <div class="receipt-block">
            ${receiptRow("HARGA AIR/ M³", r.rate, "num")}
            ${receiptRow("BEBAN PERBULAN", r.fixedFee, "num")}
            <br>
            <div class="receipt-row total">
              <span class="label">JUMLAH TAGIHAN</span>
              <span class="colon">:</span>
              <span class="value"><span>Rp</span><span>${r.amount}</span></span>
            </div>
            
          </div>
        </div>`;

  const perPage = 6;
  const pageChunks = [];
  for (let i = 0; i < rows.length; i += perPage) {
    pageChunks.push(rows.slice(i, i + perPage));
  }
  if (!pageChunks.length) pageChunks.push([]);

  const pagesHtml = pageChunks
    .map(
      (chunk, index) => `
  <div class="rekening-page">
    ${chunk.length
          ? `<div class="receipt-grid">${chunk.map(receiptHtml).join("")}</div>`
          : `<div class="empty-receipt">Belum ada catatan meter untuk periode ini.</div>`
        }
    <div class="page-number">${index + 1}</div>
  </div>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Cetak Rekening ${label} — ${esc(orgName)}</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body {
    font-family: Arial, Helvetica, sans-serif;
    background: #eee;
    color: #111;
  }
  .toolbar {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 24px;
    background: #1a1a2e;
    color: #fff;
    box-shadow: 0 2px 12px rgba(0,0,0,.25);
  }
  .toolbar h3 { font-size: 15px; font-weight: 600; margin-right: auto; }
  .toolbar button, .toolbar a {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 8px 16px; border: none; border-radius: 8px;
    font-size: 13px; font-weight: 600; cursor: pointer;
    text-decoration: none; transition: background .15s;
  }
  .btn-pdf { background: #166534; color: #fff; }
  .btn-jpg { background: #0f766e; color: #fff; }
  .btn-back { background: #374151; color: #fff; }
  .pages-container { padding: 68px 20px 20px; display: flex; flex-direction: column; gap: 10px; }
  .rekening-page {
    background: #fff;
    width: 816px;
    height: 1248px;
    padding: 26px 56px 34px;
    box-shadow: 0 2px 16px rgba(0,0,0,.12);
    page-break-after: always;
    position: relative;
    overflow: hidden;
  }
  .rekening-page:last-child { page-break-after: auto; }
  .receipt-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    grid-template-rows: repeat(3, 1fr);
    height: 100%;
  }
  .receipt {
    padding: 14px 26px 10px;
    border-bottom: 1px solid #111;
    font-size: 13px;
  }
  .receipt:nth-child(odd) { border-right: 1px solid #111; }
  .receipt-header {
    text-align: center;
    border-bottom: 1px solid #111;
    padding-bottom: 8px;
  }
  .receipt-title, .receipt-org {
    font-size: 14px;
    font-weight: 700;
    line-height: 1.35;
  }
  .receipt-address {
    font-size: 11.5px;
    line-height: 1.35;
    margin-top: 2px;
    white-space: nowrap;
  }
  .receipt-block { margin-top: 16px; }
  .receipt-row {
    display: grid;
    grid-template-columns: 45% 15px 1fr;
    align-items: baseline;
    line-height: 1.55;
  }
  .receipt-row .label { white-space: nowrap; }
  .receipt-row .colon { text-align: center; }
  .receipt-row .value { min-width: 0; }
  .receipt-row .value.num { text-align: right; }
  .receipt-row .value.bold { font-weight: 700; }
  .receipt-row.total .label,
  .receipt-row.total .colon,
  .receipt-row.total .value { font-weight: 700; }
  .receipt-row.total {
    grid-template-columns: 42% 1fr;
  }
  .receipt-row.total .colon {
    display: none;
  }
  .receipt-row.total .value {
    font-size: 18px;
    grid-column: 2 / -1;
    display: flex;
    justify-content: flex-end;
    gap: 4px;
  }
  .page-number {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 10px;
    text-align: center;
    font-size: 12px;
  }
  .empty-receipt {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100%;
    font-size: 15px;
    color: #555;
  }
  .dl-overlay {
    position: fixed; inset: 0; z-index: 200; background: rgba(0,0,0,.55);
    display: none; align-items: center; justify-content: center;
  }
  .dl-card {
    background: #fff; padding: 24px 28px; border-radius: 10px;
    text-align: center; min-width: 260px;
  }
  .dl-card h3 { margin: 0 0 10px; font-size: 16px; }
  .dl-card p { margin: 0 0 14px; font-size: 13px; color: #444; }
  .progress-bar {
    width: 100%; height: 8px; background: #e5e7eb; border-radius: 4px;
    margin-bottom: 8px; overflow: hidden;
  }
  .progress-fill { height: 100%; width: 0; background: #16a34a; transition: width .2s; }
  .status { font-size: 12px; color: #666; min-height: 16px; }
  @media print {
    .toolbar { display: none !important; }
    .dl-overlay { display: none !important; }
    body { background: #fff; }
    .pages-container { padding: 0; gap: 0; }
    .rekening-page { box-shadow: none; }
  }
</style>
</head>
<body>
<div class="toolbar">
  <a class="btn-back" href="/">← Kembali</a>
  <div class="sep"></div>
  <h3>Cetak Rekening ${label}</h3>
  <span class="status">${rows.length} warga · ${pageChunks.length} halaman</span>
  <div class="sep"></div>
  <a class="btn-pdf" href="/cetak-rekening.pdf?period=${period}">📄 Download PDF</a>
  <button class="btn-jpg" onclick="downloadJpg()">🖼️ Download JPG per Halaman</button>
</div>

<div class="pages-container" id="pagesContainer">${pagesHtml}
</div>

<div class="dl-overlay" id="dlOverlay">
  <div class="dl-card">
    <h3 id="dlTitle">Menyiapkan file…</h3>
    <p id="dlText">Mohon tunggu sebentar</p>
    <div class="progress-bar"><div class="progress-fill" id="dlProgress"></div></div>
    <div class="status" id="dlStatus"></div>
  </div>
</div>

<script src="/vendor/html2canvas.min.js"></script>
<script>
const PERIOD_LABEL = ${JSON.stringify(label)};

function setProgress(pct, status) {
  document.getElementById('dlProgress').style.width = pct + '%';
  if (status) document.getElementById('dlStatus').textContent = status;
}

function showOverlay(title, text) {
  const overlay = document.getElementById('dlOverlay');
  overlay.style.display = 'flex';
  document.getElementById('dlTitle').textContent = title;
  document.getElementById('dlText').textContent = text;
  document.getElementById('dlProgress').style.width = '0%';
  document.getElementById('dlStatus').textContent = '';
}

function hideOverlay() {
  document.getElementById('dlOverlay').style.display = 'none';
}

async function capturePages() {
  const pages = document.querySelectorAll('.rekening-page');
  const canvases = [];
  for (let i = 0; i < pages.length; i++) {
    setProgress(Math.round((i / pages.length) * 80), 'Rendering halaman ' + (i + 1) + '/' + pages.length + '…');
    const canvas = await html2canvas(pages[i], {
      scale: 2,
      backgroundColor: '#ffffff',
      useCORS: true,
      logging: false,
    });
    canvases.push(canvas);
  }
  return canvases;
}

async function downloadJpg() {
  if (typeof window.html2canvas !== 'function') {
    alert('Library gambar tidak termuat. Muat ulang halaman lalu coba lagi.');
    return;
  }
  showOverlay('Membuat JPG…', 'Merender halaman ke gambar');
  try {
    const canvases = await capturePages();
    setProgress(85, 'Menyimpan gambar…');

    for (let i = 0; i < canvases.length; i++) {
      setProgress(85 + Math.round((i / canvases.length) * 14), 'Mengunduh halaman ' + (i + 1) + '…');
      const dataUrl = canvases[i].toDataURL('image/jpeg', 0.95);
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download =
        'Rekening_' + PERIOD_LABEL.replace(/\\s+/g, '_') + '_Hal_' + (i + 1) + '.jpg';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      await new Promise((r) => setTimeout(r, 400));
    }

    setProgress(100, 'Selesai!');
    setTimeout(hideOverlay, 800);
  } catch (e) {
    console.error(e);
    alert('Gagal membuat JPG: ' + e.message);
    hideOverlay();
  }
}
</script>
</body>
</html>`;
}

/* ------------------------------- PDF ------------------------------- */

const PDF_FONT = "Helvetica";
const PDF_FONT_BOLD = "Helvetica-Bold";

const formatThousands = (value) =>
  (Number(value) || 0).toLocaleString("id-ID");
const formatCommaThousands = (value) =>
  (Number(value) || 0).toLocaleString("id-ID").replace(/\./g, ",");

function pdfSafeText(value) {
  return String(value ?? "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\s+/g, " ")
    .replace(/[^\x00-\xFF]/g, "?");
}

function pdfFitText(doc, text, font, size, maxWidth) {
  const value = pdfSafeText(text);
  doc.font(font).fontSize(size);
  if (doc.widthOfString(value) <= maxWidth) return value;
  let cut = value;
  while (cut.length > 0 && doc.widthOfString(`${cut}...`) > maxWidth) {
    cut = cut.slice(0, -1);
  }
  return cut ? `${cut}...` : "";
}

function pdfCell(doc, options) {
  const {
    x,
    y,
    w,
    h,
    text = "",
    font = PDF_FONT,
    size,
    align = "left",
    fill = null,
    padX = 6,
    padY = 3,
    wrap = false,
    color = "#111",
    lineWidth = 0.75,
  } = options;

  if (fill) doc.rect(x, y, w, h).fill(fill);
  doc.lineWidth(lineWidth).strokeColor("#111").rect(x, y, w, h).stroke();

  const innerWidth = Math.max(0, w - padX * 2);
  doc.font(font).fontSize(size).fillColor(color);

  let value = pdfSafeText(text);
  let textHeight;
  if (wrap) {
    textHeight = doc.heightOfString(value, { width: innerWidth, lineGap: 0 });
  } else {
    value = pdfFitText(doc, value, font, size, innerWidth);
    textHeight = size * 1.2;
  }

  const textY = y + Math.max(padY, (h - textHeight) / 2);
  doc.text(value, x + padX, textY, {
    width: innerWidth,
    height: textHeight + 0.5,
    align,
    lineBreak: wrap,
  });
}

function pdfAmountCell(doc, options) {
  const {
    x,
    y,
    w,
    h,
    amountText,
    fill = null,
    size,
    padX = 6,
    lineWidth = 0.75,
    color = "#111",
    prefix = "Rp",
  } = options;

  if (fill) doc.rect(x, y, w, h).fill(fill);
  doc.lineWidth(lineWidth).strokeColor("#111").rect(x, y, w, h).stroke();

  const textY = y + (h - size * 1.2) / 2;
  doc.font(PDF_FONT).fontSize(size).fillColor(color);
  doc.text(prefix, x + padX, textY, { lineBreak: false });
  doc.font(PDF_FONT_BOLD).fontSize(size).fillColor(color);
  doc.text(amountText, x + padX, textY, {
    width: w - padX * 2,
    align: "right",
    lineBreak: false,
  });
}

function pdfGroupRow(doc, options) {
  const {
    x,
    y,
    w,
    h,
    letter,
    continued = false,
    size,
    lineWidth = 0.75,
  } = options;

  doc.rect(x, y, w, h).fill("#e6eeec");
  doc.lineWidth(lineWidth).strokeColor("#111").rect(x, y, w, h).stroke();

  doc.font(PDF_FONT_BOLD).fontSize(size).fillColor("#ff0000");
  doc.text(letter, x + 6, y + (h - size * 1.2) / 2, { lineBreak: false });

  if (continued) {
    const markerSize = size * 0.7;
    doc.font(PDF_FONT).fontSize(markerSize).fillColor("#55706a");
    doc.text("lanjutan", x, y + (h - markerSize * 1.2) / 2, {
      width: w - 6,
      align: "right",
      lineBreak: false,
    });
  }
}

function pdfDownloadName(prefix, ...parts) {
  const safe = (value) =>
    String(value ?? "")
      .replace(/[^a-zA-Z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "sumur";
  return `${[prefix, ...parts.map(safe)].join("_")}.pdf`;
}

function sendPdf(res, doc, filename) {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "no-store");
  doc.on("error", (err) => {
    console.error("Gagal membuat PDF:", err);
    if (!res.headersSent) {
      res.status(500).end();
    } else {
      res.destroy(err);
    }
  });
  doc.pipe(res);
  doc.end();
}

function buildRekapPdf(period) {
  const label = monthLabelServer(period).toUpperCase();
  const orgName = db.settings.orgName || "Pemakaian Air Sumur Warga";

  const rows = db.residents
    .filter((resident) =>
      db.readings.some(
        (reading) =>
          reading.residentId === resident.id && reading.period === period,
      ),
    )
    .map((resident) => {
      const reading = db.readings.find(
        (item) =>
          item.residentId === resident.id && item.period === period,
      );
      return {
        name: resident.name,
        letter: initialLetter(resident.name),
        address: resident.address || "",
        meterStart: reading.meterStart,
        meterEnd: reading.meterEnd,
        usage: reading.usage,
        amount: reading.amount,
      };
    })
    .sort((a, b) => {
      if (a.letter !== b.letter) {
        if (a.letter === "#") return 1;
        if (b.letter === "#") return -1;
        return a.letter.localeCompare(b.letter);
      }
      return (
        a.name.localeCompare(b.name, "id") ||
        a.address.localeCompare(b.address, "id")
      );
    });

  rows.forEach((row, index) => {
    row.no = index + 1;
  });

  const totalUsage = round3(
    rows.reduce((sum, row) => sum + Number(row.usage || 0), 0),
  );
  const totalAmount = rows.reduce(
    (sum, row) => sum + Number(row.amount || 0),
    0,
  );

  const doc = new PDFDocument({
    size: "A4",
    layout: "landscape",
    margin: 0,
    info: {
      Title: `Rekap ${label} - ${orgName}`,
      Author: orgName,
    },
  });

  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;
  const marginX = 21;
  const marginTop = 21;
  const marginBottom = 21;
  const contentWidth = pageWidth - marginX * 2;

  const weights = [5, 26, 17, 9, 9, 15, 19];
  const weightTotal = weights.reduce((sum, value) => sum + value, 0);
  const columnWidths = weights.map(
    (weight) => (weight / weightTotal) * contentWidth,
  );

  const columns = [
    { label: "NO", align: "right", fill: null },
    { label: "NAMA", align: "left", fill: null, wrap: true },
    { label: "ALAMAT", align: "center", fill: null, wrap: true },
    { label: "AWAL", align: "center", fill: "#d5f5d5" },
    { label: "AKHIR", align: "center", fill: "#fde3d5" },
    { label: "PEMAKAIAN", align: "right", fill: "#ffff00" },
    { label: "BAYAR", align: "right", fill: "#d0e8ff", amount: true },
  ];

  const bodySize = 15;
  const headSize = 15;
  const groupSize = 16.5;
  const totalSize = 18;
  const padX = 6;
  const padY = 4;
  const lineWidth = 1.2;
  const rowHeight = bodySize * 1.2 + padY * 2;
  const headHeight = headSize * 1.2 + padY * 2;
  const groupHeight = groupSize * 1.2 + 6;
  const totalHeight = totalSize * 1.2 + padY * 2;

  function drawPageHeader() {
    let y = marginTop;
    doc.font(PDF_FONT_BOLD).fontSize(18).fillColor("#111");
    const orgHeight = doc.heightOfString(pdfSafeText(orgName), {
      width: contentWidth,
      align: "center",
    });
    doc.text(pdfSafeText(orgName), marginX, y, {
      width: contentWidth,
      align: "center",
    });
    y += orgHeight + 2;

    doc.font(PDF_FONT_BOLD).fontSize(16.5);
    const labelHeight = doc.heightOfString(label, {
      width: contentWidth,
      align: "center",
    });
    doc.text(label, marginX, y, { width: contentWidth, align: "center" });
    return y + labelHeight + 8;
  }

  function drawTableHeader(y) {
    let x = marginX;
    columns.forEach((column, index) => {
      pdfCell(doc, {
        x,
        y,
        w: columnWidths[index],
        h: headHeight,
        text: column.label,
        font: PDF_FONT_BOLD,
        size: headSize,
        align: "center",
        fill: column.fill || "#d9d9d9",
        padX,
        padY,
        lineWidth,
      });
      x += columnWidths[index];
    });
    return y + headHeight;
  }

  function measureRow(row) {
    let height = rowHeight;
    doc.font(PDF_FONT).fontSize(bodySize);
    const nameHeight = doc.heightOfString(pdfSafeText(row.name), {
      width: columnWidths[1] - padX * 2,
      lineGap: 0,
    });
    const addressHeight = doc.heightOfString(pdfSafeText(row.address), {
      width: columnWidths[2] - padX * 2,
      lineGap: 0,
    });
    height = Math.max(
      height,
      nameHeight + padY * 2,
      addressHeight + padY * 2,
    );
    return height;
  }

  function drawRow(row, y, height) {
    let x = marginX;
    const values = [
      String(row.no),
      row.name,
      row.address,
      row.meterStart != null ? String(row.meterStart) : "",
      row.meterEnd != null ? String(row.meterEnd) : "",
      `${row.usage} M³`,
    ];

    columns.forEach((column, index) => {
      if (column.amount) {
        pdfAmountCell(doc, {
          x,
          y,
          w: columnWidths[index],
          h: height,
          amountText: formatThousands(row.amount),
          fill: column.fill,
          size: bodySize,
          padX,
          lineWidth,
        });
      } else {
        pdfCell(doc, {
          x,
          y,
          w: columnWidths[index],
          h: height,
          text: values[index],
          font: PDF_FONT,
          size: bodySize,
          align: column.align,
          fill: column.fill,
          padX,
          padY,
          wrap: column.wrap,
          lineWidth,
        });
      }
      x += columnWidths[index];
    });
  }

  function drawTotalRow(y) {
    const labelWidth = columnWidths
      .slice(0, 5)
      .reduce((sum, width) => sum + width, 0);
    let x = marginX;

    pdfCell(doc, {
      x,
      y,
      w: labelWidth,
      h: totalHeight,
      text: "TOTAL",
      font: PDF_FONT_BOLD,
      size: totalSize,
      align: "center",
      fill: "#ffffff",
      padX,
      padY,
      lineWidth,
    });
    x += labelWidth;

    pdfCell(doc, {
      x,
      y,
      w: columnWidths[5],
      h: totalHeight,
      text: `${totalUsage} M³`,
      font: PDF_FONT_BOLD,
      size: totalSize,
      align: "right",
      fill: "#ffff00",
      padX,
      padY,
      lineWidth,
    });
    x += columnWidths[5];

    pdfAmountCell(doc, {
      x,
      y,
      w: columnWidths[6],
      h: totalHeight,
      amountText: formatThousands(totalAmount),
      fill: "#d0e8ff",
      size: totalSize,
      padX,
      lineWidth,
    });
  }

  let y = drawPageHeader();
  y = drawTableHeader(y);

  let index = 0;
  while (index < rows.length) {
    const letter = rows[index].letter;
    const group = [];
    while (index < rows.length && rows[index].letter === letter) {
      group.push(rows[index]);
      index += 1;
    }

    const firstHeight = measureRow(group[0]);
    if (y + groupHeight + firstHeight > pageHeight - marginBottom) {
      doc.addPage();
      y = drawTableHeader(marginTop);
    }

    pdfGroupRow(doc, {
      x: marginX,
      y,
      w: contentWidth,
      h: groupHeight,
      letter,
      continued: false,
      size: groupSize,
      lineWidth,
    });
    y += groupHeight;

    for (const row of group) {
      const height = measureRow(row);
      if (y + height > pageHeight - marginBottom) {
        doc.addPage();
        y = drawTableHeader(marginTop);
        pdfGroupRow(doc, {
          x: marginX,
          y,
          w: contentWidth,
          h: groupHeight,
          letter,
          continued: true,
          size: groupSize,
          lineWidth,
        });
        y += groupHeight;
      }
      drawRow(row, y, height);
      y += height;
    }
  }

  if (y + totalHeight > pageHeight - marginBottom) {
    doc.addPage();
    y = drawTableHeader(marginTop);
  }
  drawTotalRow(y);

  return doc;
}

function buildRekapPetugasPdf(period) {
  const [, month] = String(period).split("-").map(Number);
  const label = monthLabelServer(period).toUpperCase();
  const monthName = MONTH_NAMES[month - 1].toUpperCase();
  const orgName = db.settings.orgName || "Pemakaian Air Sumur Warga";

  const readingById = {};
  for (const reading of db.readings) {
    if (reading.period === period) readingById[reading.residentId] = reading;
  }

  const rows = db.residents
    .filter((resident) => readingById[resident.id])
    .map((resident) => {
      const reading = readingById[resident.id];
      return {
        name: resident.name,
        letter: initialLetter(resident.name),
        address: resident.address || "",
        meterStart:
          reading.meterStart != null ? String(reading.meterStart) : "",
        meterEnd: reading.meterEnd != null ? String(reading.meterEnd) : "",
        usage: reading.usage,
        amount: reading.amount,
      };
    })
    .sort((a, b) => {
      if (a.letter !== b.letter) {
        if (a.letter === "#") return 1;
        if (b.letter === "#") return -1;
        return a.letter.localeCompare(b.letter);
      }
      return (
        a.name.localeCompare(b.name, "id") ||
        a.address.localeCompare(b.address, "id")
      );
    });

  rows.forEach((row, index) => {
    row.no = index + 1;
  });

  const totalUsage = round3(
    rows.reduce((sum, row) => sum + Number(row.usage || 0), 0),
  );
  const totalAmount = rows.reduce(
    (sum, row) => sum + Number(row.amount || 0),
    0,
  );
  const totalAmount5 = Math.round(totalAmount * 0.05);

  const doc = new PDFDocument({
    size: [612, 936],
    margin: 0,
    info: {
      Title: `Rekap Petugas ${label} - ${orgName}`,
      Author: orgName,
    },
  });

  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;
  const marginX = 18.75;
  const marginTop = 21;
  const marginBottom = 18;
  const contentWidth = pageWidth - marginX * 2;

  const referenceWidths = [45, 206, 150, 150, 150, 150, 150, 150];
  const referenceTotal = referenceWidths.reduce(
    (sum, width) => sum + width,
    0,
  );
  const columnWidths = referenceWidths.map(
    (width) => (width / referenceTotal) * contentWidth,
  );

  const columns = [
    { label: "NO", align: "right", fill: null },
    { label: "NAMA", align: "left", fill: null },
    { label: "ALAMAT", align: "center", fill: null },
    { label: "AWAL", align: "center", fill: "#d5f5d5" },
    { label: "AKHIR", align: "center", fill: "#fde3d5" },
    { label: "PEMAKAIAN", align: "right", fill: "#ffff00" },
    { label: "BAYAR", align: "right", fill: "#cfe2f3", amount: true },
    { label: "KET", align: "center", fill: null },
  ];

  const bodySize = 9.375;
  const headSize = 9;
  const groupSize = 9.75;
  const totalSize = 9.75;
  const padX = 3.5;
  const padY = 3;
  const lineWidth = 0.75;
  const rowHeight = bodySize * 1.2 + padY * 2;
  const headHeight = headSize * 1.2 + padY * 2;
  const groupHeight = groupSize * 1.2 + padY * 2;
  const totalHeight = totalSize * 1.2 + padY * 2;

  function drawPageHeader() {
    let y = marginTop;
    doc.font(PDF_FONT_BOLD).fontSize(12.75).fillColor("#111");
    const orgHeight = doc.heightOfString(pdfSafeText(orgName), {
      width: contentWidth,
      align: "center",
    });
    doc.text(pdfSafeText(orgName), marginX, y, {
      width: contentWidth,
      align: "center",
    });
    y += orgHeight + 3;

    doc.font(PDF_FONT_BOLD).fontSize(11.25);
    const monthHeight = doc.heightOfString(monthName, {
      width: contentWidth,
      align: "center",
    });
    doc.text(monthName, marginX, y, { width: contentWidth, align: "center" });
    return y + monthHeight + 9;
  }

  function drawTableHeader(y) {
    let x = marginX;
    columns.forEach((column, index) => {
      pdfCell(doc, {
        x,
        y,
        w: columnWidths[index],
        h: headHeight,
        text: column.label,
        font: PDF_FONT_BOLD,
        size: headSize,
        align: "center",
        fill: column.fill || "#d9d9d9",
        padX,
        padY,
        lineWidth,
      });
      x += columnWidths[index];
    });
    return y + headHeight;
  }

  function drawRow(row, y) {
    let x = marginX;
    const values = [
      String(row.no),
      row.name,
      row.address,
      row.meterStart,
      row.meterEnd,
      `${row.usage} M³`,
      null,
      "",
    ];

    columns.forEach((column, index) => {
      if (column.amount) {
        pdfAmountCell(doc, {
          x,
          y,
          w: columnWidths[index],
          h: rowHeight,
          amountText: formatCommaThousands(row.amount),
          fill: column.fill,
          size: bodySize,
          padX,
          lineWidth,
        });
      } else {
        pdfCell(doc, {
          x,
          y,
          w: columnWidths[index],
          h: rowHeight,
          text: values[index],
          font: PDF_FONT,
          size: bodySize,
          align: column.align,
          fill: column.fill,
          padX,
          padY,
          lineWidth,
        });
      }
      x += columnWidths[index];
    });
  }

  function drawTotalRow(y) {
    const labelWidth = columnWidths
      .slice(0, 5)
      .reduce((sum, width) => sum + width, 0);
    let x = marginX;

    pdfCell(doc, {
      x,
      y,
      w: labelWidth,
      h: totalHeight,
      text: "TOTAL",
      font: PDF_FONT_BOLD,
      size: totalSize,
      align: "left",
      fill: "#f3f4f6",
      padX,
      padY,
      lineWidth,
    });
    x += labelWidth;

    pdfCell(doc, {
      x,
      y,
      w: columnWidths[5],
      h: totalHeight,
      text: `${totalUsage} M³`,
      font: PDF_FONT_BOLD,
      size: totalSize,
      align: "right",
      fill: "#ffff00",
      padX,
      padY,
      lineWidth,
    });
    x += columnWidths[5];

    pdfAmountCell(doc, {
      x,
      y,
      w: columnWidths[6],
      h: totalHeight,
      amountText: formatCommaThousands(totalAmount),
      fill: "#cfe2f3",
      size: totalSize,
      padX,
      lineWidth,
    });
    x += columnWidths[6];

    pdfCell(doc, {
      x,
      y,
      w: columnWidths[7],
      h: totalHeight,
      text: "",
      font: PDF_FONT_BOLD,
      size: totalSize,
      align: "center",
      fill: "#f3f4f6",
      padX,
      padY,
      lineWidth,
    });
  }

  function drawFeeRow(y) {
    const percentWidth = columnWidths
      .slice(0, 3)
      .reduce((sum, width) => sum + width, 0);
    const amountWidth = columnWidths
      .slice(3, 5)
      .reduce((sum, width) => sum + width, 0);
    let x = marginX;

    pdfCell(doc, {
      x,
      y,
      w: percentWidth,
      h: totalHeight,
      text: "FEE 5%",
      font: PDF_FONT_BOLD,
      size: totalSize,
      align: "left",
      fill: "#86c27a",
      color: "#ffffff",
      padX,
      padY,
      lineWidth,
    });
    x += percentWidth;

    pdfCell(doc, {
      x,
      y,
      w: amountWidth,
      h: totalHeight,
      text: `Rp ${formatCommaThousands(totalAmount5)}`,
      font: PDF_FONT_BOLD,
      size: totalSize,
      align: "left",
      fill: "#86c27a",
      color: "#ffffff",
      padX,
      padY,
      lineWidth,
    });
    x += amountWidth;

    for (let index = 5; index < columns.length; index += 1) {
      pdfCell(doc, {
        x,
        y,
        w: columnWidths[index],
        h: totalHeight,
        text: "",
        font: PDF_FONT_BOLD,
        size: totalSize,
        align: "center",
        fill: "#86c27a",
        color: "#ffffff",
        padX,
        padY,
        lineWidth,
      });
      x += columnWidths[index];
    }
  }

  function startPage() {
    doc.addPage();
    return drawTableHeader(drawPageHeader());
  }

  let y = drawPageHeader();
  y = drawTableHeader(y);

  let index = 0;
  while (index < rows.length) {
    const letter = rows[index].letter;
    const group = [];
    while (index < rows.length && rows[index].letter === letter) {
      group.push(rows[index]);
      index += 1;
    }

    if (y + groupHeight + rowHeight > pageHeight - marginBottom) {
      y = startPage();
    }

    pdfGroupRow(doc, {
      x: marginX,
      y,
      w: contentWidth,
      h: groupHeight,
      letter,
      continued: false,
      size: groupSize,
      lineWidth,
    });
    y += groupHeight;

    for (const row of group) {
      if (y + rowHeight > pageHeight - marginBottom) {
        y = startPage();
        pdfGroupRow(doc, {
          x: marginX,
          y,
          w: contentWidth,
          h: groupHeight,
          letter,
          continued: true,
          size: groupSize,
          lineWidth,
        });
        y += groupHeight;
      }
      drawRow(row, y);
      y += rowHeight;
    }
  }

  if (y + totalHeight > pageHeight - marginBottom) {
    y = startPage();
  }
  drawTotalRow(y);
  y += totalHeight;

  if (y + totalHeight > pageHeight - marginBottom) {
    y = startPage();
  }
  drawFeeRow(y);

  return doc;
}

function buildRekeningPdf(period) {
  const [, month] = String(period).split("-").map(Number);
  const label = monthLabelServer(period).toUpperCase();
  const monthName = MONTH_NAMES[month - 1].toUpperCase();
  const prevMonthName = MONTH_NAMES[(month + 10) % 12].toUpperCase();
  const orgName = db.settings.orgName || "Pemakaian Air Sumur Warga";
  const quotedName = String(orgName).match(/"([^"]+)"/)?.[1];
  const pamdusName = quotedName ? `PAMDUS "${quotedName}"` : orgName;
  const orgAddress = "JETIS WETAN, PACAREJO, SEMANU, GUNUNGKIDUL";

  const readingById = new Map();
  for (const reading of db.readings) {
    if (reading.period === period) readingById.set(reading.residentId, reading);
  }

  const rows = [];
  for (const resident of db.residents) {
    const reading = readingById.get(resident.id);
    if (!reading) continue;
    const rate = Number(reading.rate ?? db.settings.rate ?? 0);
    const fixedFee = Number(reading.fixedFee ?? db.settings.fixedFee ?? 0);
    rows.push({
      name: resident.name || "",
      address: resident.address || "",
      meterStart:
        reading.meterStart != null ? String(reading.meterStart) : "",
      meterEnd: reading.meterEnd != null ? String(reading.meterEnd) : "",
      usage: reading.usage != null ? String(reading.usage) : "",
      amount: formatCommaThousands(
        reading.amount != null
          ? reading.amount
          : computeAmount(reading.usage, rate, fixedFee),
      ),
      rate: "RP " + (Number(rate) || 0).toLocaleString("id-ID"),
      fixedFee: "RP " + (Number(fixedFee) || 0).toLocaleString("id-ID"),
    });
  }

  rows.sort(
    (a, b) =>
      a.name.localeCompare(b.name, "id") ||
      a.address.localeCompare(b.address, "id"),
  );
  rows.forEach((row, index) => {
    row.no = index + 1;
  });

  const doc = new PDFDocument({
    size: [612, 936],
    margin: 0,
    info: {
      Title: `Rekening ${label} - ${orgName}`,
      Author: orgName,
    },
  });

  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;
  const marginX = 42;
  const marginTop = 19.5;
  const marginBottom = 25.5;
  const contentWidth = pageWidth - marginX * 2;
  const contentHeight = pageHeight - marginTop - marginBottom;
  const cellWidth = contentWidth / 2;
  const cellHeight = contentHeight / 3;
  const lineWidth = 0.75;

  const chunks = [];
  for (let index = 0; index < rows.length; index += 6) {
    chunks.push(rows.slice(index, index + 6));
  }
  if (chunks.length === 0) chunks.push([]);

  function drawReceipt(row, x, y, width) {
    const padX = 19.5;
    const padTop = 10.5;
    const innerX = x + padX;
    const innerWidth = width - padX * 2;
    let cursorY = y + padTop;

    doc.font(PDF_FONT_BOLD).fontSize(10.5).fillColor("#111");
    doc.text("REKENING PEMBAYARAN TAGIHAN", innerX, cursorY, {
      width: innerWidth,
      align: "center",
      lineBreak: false,
    });
    cursorY += 10.5 * 1.35;

    doc.text(
      pdfFitText(doc, pamdusName, PDF_FONT_BOLD, 10.5, innerWidth),
      innerX,
      cursorY,
      {
        width: innerWidth,
        align: "center",
        lineBreak: false,
      },
    );
    cursorY += 10.5 * 1.35;

    doc.font(PDF_FONT).fontSize(8.625);
    doc.text(
      pdfFitText(doc, orgAddress, PDF_FONT, 8.625, innerWidth),
      innerX,
      cursorY,
      {
        width: innerWidth,
        align: "center",
        lineBreak: false,
      },
    );
    cursorY += 8.625 * 1.35 + 6;

    doc.lineWidth(lineWidth).strokeColor("#111");
    doc.moveTo(innerX, cursorY).lineTo(innerX + innerWidth, cursorY).stroke();
    cursorY += 12;

    const rowHeight = 9.75 * 1.55;
    const labelWidth = innerWidth * 0.45;
    const colonWidth = 11.25;
    const valueWidth = innerWidth - labelWidth - colonWidth;

    function drawRow(labelText, valueText, options = {}) {
      const { bold = false, align = "left", size = 9.75 } = options;
      const font = bold ? PDF_FONT_BOLD : PDF_FONT;
      const label = pdfFitText(doc, labelText, font, size, labelWidth);
      const value = pdfFitText(doc, valueText, font, size, valueWidth);
      doc.font(font).fontSize(size).fillColor("#111");
      doc.text(label, innerX, cursorY, {
        width: labelWidth,
        lineBreak: false,
      });
      doc.text(":", innerX + labelWidth, cursorY, {
        width: colonWidth,
        align: "center",
        lineBreak: false,
      });
      doc.text(value, innerX + labelWidth + colonWidth, cursorY, {
        width: valueWidth,
        align,
        lineBreak: false,
      });
      cursorY += rowHeight;
    }

    drawRow("NO", row.no);
    drawRow("BULAN", monthName);
    drawRow("NAMA", row.name, { bold: true });
    drawRow("ALAMAT", row.address);
    cursorY += 12;

    drawRow("STAND METER", "");
    drawRow(`BULAN ${prevMonthName}`, `${row.meterStart} M³`, {
      align: "right",
    });
    drawRow("BULAN INI", `${row.meterEnd} M³`, { align: "right" });
    drawRow("PEMAKAIAN", `${row.usage} M³`, { align: "right" });
    cursorY += 12;

    drawRow("HARGA AIR/ M³", row.rate, { align: "right" });
    drawRow("BEBAN PERBULAN", row.fixedFee, { align: "right" });
    cursorY += rowHeight;

    doc.font(PDF_FONT_BOLD).fontSize(9.75).fillColor("#111");
    doc.text("JUMLAH TAGIHAN", innerX, cursorY, {
      width: innerWidth * 0.42,
      lineBreak: false,
    });
    doc.font(PDF_FONT_BOLD).fontSize(13.5);
    doc.text(`Rp ${row.amount}`, innerX + innerWidth * 0.42, cursorY, {
      width: innerWidth * 0.58,
      align: "right",
      lineBreak: false,
    });
  }

  chunks.forEach((chunk, pageIndex) => {
    if (pageIndex > 0) doc.addPage();

    if (chunk.length === 0) {
      doc.font(PDF_FONT).fontSize(11.25).fillColor("#555");
      doc.text(
        "Belum ada catatan meter untuk periode ini.",
        marginX,
        pageHeight / 2 - 10,
        { width: contentWidth, align: "center", lineBreak: false },
      );
    } else {
      for (let index = 0; index < 6; index += 1) {
        const column = index % 2;
        const rowIndex = Math.floor(index / 2);
        const x = marginX + column * cellWidth;
        const y = marginTop + rowIndex * cellHeight;

        doc.lineWidth(lineWidth).strokeColor("#111");
        doc
          .moveTo(x, y + cellHeight)
          .lineTo(x + cellWidth, y + cellHeight)
          .stroke();
        if (column === 0) {
          doc
            .moveTo(x + cellWidth, y)
            .lineTo(x + cellWidth, y + cellHeight)
            .stroke();
        }

        if (chunk[index]) {
          drawReceipt(chunk[index], x, y, cellWidth);
        }
      }
    }

    doc.font(PDF_FONT).fontSize(9).fillColor("#111");
    doc.text(String(pageIndex + 1), marginX, pageHeight - marginBottom + 6, {
      width: contentWidth,
      align: "center",
      lineBreak: false,
    });
  });

  return doc;
}

app.get("/rekap.pdf", (req, res) => {
  const period = String(req.query.period || currentPeriod());
  if (!isPeriod(period)) {
    return res.status(400).send("Periode tidak valid.");
  }
  const label = monthLabelServer(period).toUpperCase();
  const orgName = db.settings.orgName || "Pemakaian Air Sumur Warga";
  const doc = buildRekapPdf(period);
  sendPdf(res, doc, pdfDownloadName("Rekap", orgName, label));
});

app.get("/rekap-petugas.pdf", (req, res) => {
  const period = String(req.query.period || currentPeriod());
  if (!isPeriod(period)) {
    return res.status(400).send("Periode tidak valid.");
  }
  const label = monthLabelServer(period).toUpperCase();
  const orgName = db.settings.orgName || "Pemakaian Air Sumur Warga";
  const doc = buildRekapPetugasPdf(period);
  sendPdf(res, doc, pdfDownloadName("Rekap_Petugas", orgName, label));
});

app.get("/cetak-rekening.pdf", (req, res) => {
  const period = String(req.query.period || currentPeriod());
  if (!isPeriod(period)) {
    return res.status(400).send("Periode tidak valid.");
  }
  const label = monthLabelServer(period).toUpperCase();
  const doc = buildRekeningPdf(period);
  sendPdf(res, doc, pdfDownloadName("Rekening", label));
});

app.get("/rekap-petugas", (req, res) => {
  const period = String(req.query.period || currentPeriod());
  if (!isPeriod(period)) {
    return res.status(400).send("Periode tidak valid.");
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(rekapPetugasHtml(period));
});

app.get("/cetak-rekening", (req, res) => {
  const period = String(req.query.period || currentPeriod());
  if (!isPeriod(period)) {
    return res.status(400).send("Periode tidak valid.");
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(cetakRekeningHtml(period));
});

app.get("/rekap", (req, res) => {
  const period = String(req.query.period || currentPeriod());
  if (!isPeriod(period)) {
    return res.status(400).send("Periode tidak valid.");
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(rekapHtml(period));
});

/* ------------------------------- Static ---------------------------- */

app.use(express.static(path.join(__dirname, "public")));

app.use((err, _req, res, _next) => {
  if (!err.status) console.error(err);
  res
    .status(err.status || 500)
    .json({ error: err.status ? err.message : "Terjadi kesalahan di server." });
});

export default app;

// Di Vercel, server.js di-import oleh api/index.js sebagai serverless
// function sehingga app.listen tidak dijalankan.
if (!process.env.VERCEL) {
  await loadDb();
  app.listen(PORT, HOST, () => {
    console.log(`Sumur berjalan di http://${HOST}:${PORT}`);
    console.log(USE_TIDB ? "Database: TiDB" : `Data: ${DB_FILE}`);
  });
}
