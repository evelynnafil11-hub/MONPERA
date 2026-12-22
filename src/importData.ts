import type { Jenis, Permohonan, Status, StatusProses } from "./App";

export type ImportedPermohonan = Omit<Permohonan, "id" | "docId" | "ownerUid">;
export type ImportIssue = { row: number; message: string };
export type ParsedImportRow = { row: number; application: ImportedPermohonan };

const IMPORT_COLUMN_ALIASES: Record<string, keyof ImportedPermohonan> = {
  NO: "agenda",
  "NO AGENDA": "agenda",
  "NOMOR AGENDA": "agenda",
  AGENDA: "agenda",
  "TANGGAL MOHON": "tanggal",
  TANGGAL: "tanggal",
  "TGL PERMOHONAN": "tanggal",
  JENIS: "jenis",
  "NO HP": "noHp",
  "NAMA REKENING": "pelanggan",
  "NAMA PELANGGAN": "pelanggan",
  PELANGGAN: "pelanggan",
  "NAMA PEMOHON": "pemohon",
  PEMOHON: "pemohon",
  KEPERUNTUKAN: "keperuntukan",
  "ID PELANGGAN": "idPelanggan",
  ALAMAT: "alamat",
  TRANSAKSI: "transaksi",
  "TARIF LAMA": "tarifLama",
  "DAYA LAMA": "dayaLama",
  "TARIF BARU": "tarifBaru",
  "DAYA BARU": "dayaBaru",
  "PHASE METER": "fasaBaru",
  "PHASE METER BARU": "fasaBaru",
  "FASA BARU": "fasaBaru",
  "PERLUASAN NON PERLUASAN": "perluasan",
  PERLUASAN: "perluasan",
  "KEBUTUHAN PERLUASAN": "perluasan",
  "RAB SUDAH BELUM": "rab",
  RAB: "rab",
  "STATUS PROSES": "statusProses",
  KETERANGAN: "keterangan",
  "STATUS BAYAR": "status",
  STATUS: "status",
};

const REQUIRED_IMPORT_COLUMNS: Array<[keyof ImportedPermohonan, string]> = [
  ["agenda", "Nomor agenda (kolom NO atau AGENDA)"],
  ["tanggal", "Tanggal permohonan"],
  ["jenis", "Jenis permohonan"],
  ["pemohon", "Nama pemohon"],
  ["pelanggan", "Nama pelanggan/rekening"],
  ["alamat", "Alamat"],
  ["perluasan", "Kebutuhan perluasan"],
  ["tarifBaru", "Tarif baru"],
  ["dayaBaru", "Daya baru"],
  ["fasaBaru", "Phase meter"],
  ["idPelanggan", "ID pelanggan"],
];

function normalizeImportHeader(value: unknown) {
  return String(value ?? "")
    .replace(/^\uFEFF/, "")
    .normalize("NFKC")
    .toLocaleUpperCase("id-ID")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function importCellText(value: unknown) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function toImportDate(value: unknown) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  }

  const text = importCellText(value);
  const isoDate = text.match(/^(\d{4}-\d{2}-\d{2})(?:T.*)?$/)?.[1];
  if (isoDate) {
    const [year, month, day] = isoDate.split("-").map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
      ? isoDate
      : "";
  }
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{4}$/.test(text)) {
    const [day, month, year] = text.split(/[/-]/).map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
      ? `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
      : "";
  }
  if (typeof value === "number" && value >= 20000 && value <= 80000) {
    const parsed = new Date(Date.UTC(1899, 11, 30) + value * 24 * 60 * 60 * 1000);
    return `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, "0")}-${String(parsed.getUTCDate()).padStart(2, "0")}`;
  }
  return "";
}

function normalizeImportJenis(value: string): Jenis | null {
  const normalized = normalizeImportHeader(value);
  if (normalized === "PB" || normalized === "PASANG BARU") return "PB";
  if (normalized === "PD" || normalized === "PERUBAHAN DAYA") return "PD";
  if (normalized === "LAINNYA" || normalized === "LAIN LAIN") return "LAINNYA";
  return null;
}

function normalizeImportPhase(value: string) {
  const normalized = normalizeImportHeader(value);
  if (/^(1|1 PHASE|1 PHASA|1 FASA)$/.test(normalized)) return "1 Fasa";
  if (/^(3|3 PHASE|3 PHASA|3 FASA)$/.test(normalized)) return "3 Fasa";
  return "";
}

function normalizeImportStatus(value: string): Status | null {
  const normalized = normalizeImportHeader(value);
  if (["BAYAR", "SUDAH BAYAR", "LUNAS"].includes(normalized)) return "BAYAR";
  if (["MOHON", "BELUM BAYAR", "MENUNGGU PEMBAYARAN"].includes(normalized)) return "MOHON";
  if (["BELUM DIKETAHUI", "TIDAK DIKETAHUI"].includes(normalized)) return "BELUM DIKETAHUI";
  return null;
}

export function parseImportRows(
  matrix: unknown[][],
  statusProcessOptions: readonly StatusProses[],
  getPhaseForPower: (power: string) => string,
) {
  const headerRow = matrix[0];
  if (!headerRow?.length) {
    return {
      rows: [] as ParsedImportRow[],
      issues: [{ row: 1, message: "Baris judul kolom tidak ditemukan." }],
      warnings: [] as ImportIssue[],
    };
  }

  const columns = new Map<keyof ImportedPermohonan, number>();
  const duplicateHeaders: string[] = [];
  headerRow.forEach((value, index) => {
    const header = normalizeImportHeader(value);
    const field = IMPORT_COLUMN_ALIASES[header];
    if (!field) return;
    if (columns.has(field)) {
      duplicateHeaders.push(header);
      return;
    }
    columns.set(field, index);
  });

  const missingHeaders = REQUIRED_IMPORT_COLUMNS.filter(([field]) => !columns.has(field)).map(
    ([, label]) => label,
  );
  if (duplicateHeaders.length || missingHeaders.length) {
    const messages = [
      duplicateHeaders.length
        ? `Kolom berulang/ambigu: ${[...new Set(duplicateHeaders)].join(", ")}.`
        : "",
      missingHeaders.length ? `Kolom wajib belum ditemukan: ${missingHeaders.join(", ")}.` : "",
    ].filter(Boolean);
    return {
      rows: [] as ParsedImportRow[],
      issues: [{ row: 1, message: messages.join(" ") }],
      warnings: [] as ImportIssue[],
    };
  }

  const rows: ParsedImportRow[] = [];
  const issues: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];
  for (let index = 1; index < matrix.length; index += 1) {
    const sourceRow = matrix[index];
    if (!sourceRow?.some((value) => importCellText(value))) continue;
    const rowNumber = index + 1;
    const getValue = (field: keyof ImportedPermohonan) => {
      const column = columns.get(field);
      return column === undefined ? "" : importCellText(sourceRow[column]);
    };
    const rowIssues: string[] = [];
    const dateColumn = columns.get("tanggal");
    const tanggal = dateColumn === undefined ? "" : toImportDate(sourceRow[dateColumn]);
    if (!tanggal) rowIssues.push("Tanggal tidak valid (gunakan YYYY-MM-DD atau DD/MM/YYYY).");

    const agenda = getValue("agenda");
    const jenis = normalizeImportJenis(getValue("jenis"));
    if (!agenda) rowIssues.push("Nomor agenda kosong.");
    if (!jenis) rowIssues.push("Jenis harus PB, PD, atau LAINNYA.");

    const phaseText = getValue("fasaBaru");
    const dayaBaru = getValue("dayaBaru");
    const fasaBaru = normalizeImportPhase(phaseText) || getPhaseForPower(dayaBaru);
    const rowWarnings: string[] = [];
    if (!fasaBaru) rowWarnings.push("Phase meter tidak tersedia atau tidak dapat disimpulkan.");

    const statusText = getValue("status");
    const status = statusText ? normalizeImportStatus(statusText) : "BELUM DIKETAHUI";
    if (!status) rowIssues.push("Status bayar harus BAYAR, MOHON, atau BELUM DIKETAHUI.");

    const statusProsesText = getValue("statusProses");
    const statusProses = statusProsesText
      ? statusProcessOptions.find(
          (option) => normalizeImportHeader(option) === normalizeImportHeader(statusProsesText),
        )
      : undefined;
    if (statusProsesText && !statusProses) {
      rowIssues.push("Status proses tidak cocok dengan pilihan status di aplikasi.");
    }

    const application: ImportedPermohonan = {
      tanggal,
      agenda,
      jenis: jenis || "PB",
      pemohon: getValue("pemohon"),
      pelanggan: getValue("pelanggan"),
      alamat: getValue("alamat"),
      perluasan: getValue("perluasan"),
      tarifLama: getValue("tarifLama"),
      dayaLama: getValue("dayaLama"),
      tarifBaru: getValue("tarifBaru"),
      dayaBaru,
      idPelanggan: getValue("idPelanggan"),
      status: status || "BELUM DIKETAHUI",
      ...(fasaBaru ? { fasaBaru } : {}),
      ...(getValue("noHp") ? { noHp: getValue("noHp") } : {}),
      ...(getValue("keperuntukan") ? { keperuntukan: getValue("keperuntukan") } : {}),
      ...(getValue("transaksi") ? { transaksi: getValue("transaksi") } : {}),
      ...(getValue("rab") ? { rab: getValue("rab") } : {}),
      ...(getValue("keterangan") ? { keterangan: getValue("keterangan") } : {}),
      ...(statusProses ? { statusProses } : {}),
    };

    const missingValues = [
      !application.pemohon ? "Nama pemohon" : "",
      !application.pelanggan ? "Nama pelanggan/rekening" : "",
    ].filter(Boolean);
    if (missingValues.length) rowIssues.push(`Data wajib kosong: ${missingValues.join(", ")}.`);
    const incompleteValues = [
      !application.idPelanggan ? "ID pelanggan" : "",
      !application.alamat ? "Alamat" : "",
      !application.perluasan ? "Kebutuhan perluasan" : "",
      !application.tarifBaru ? "Tarif baru" : "",
      !application.dayaBaru ? "Daya baru" : "",
    ].filter(Boolean);
    if (incompleteValues.length) {
      rowWarnings.push(`Kolom kosong: ${incompleteValues.join(", ")}.`);
    }
    if (rowIssues.length) {
      issues.push({ row: rowNumber, message: rowIssues.join(" ") });
    } else {
      rows.push({ row: rowNumber, application });
    }
    if (rowWarnings.length) warnings.push({ row: rowNumber, message: rowWarnings.join(" ") });
  }

  if (matrix.length <= 1) {
    issues.push({ row: 1, message: "File belum memiliki baris data." });
  }
  return { rows, issues, warnings };
}
