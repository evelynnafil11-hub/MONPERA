import { FormEvent, Fragment, useEffect, useRef, useState } from "react";
import * as Sentry from "@sentry/react";
import { FirebaseError } from "firebase/app";
import Papa from "papaparse";
import {
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  linkWithCredential,
  onAuthStateChanged,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  where,
  writeBatch,
  type WriteBatch,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import readXlsxFile from "read-excel-file/browser";
import { ADMIN_UID, auth, db, functions, googleProvider } from "./firebase";

export type Status = "BAYAR" | "MOHON" | "BELUM DIKETAHUI";
export type Jenis = "PB" | "PD" | "LAINNYA";
const STATUS_PROSES_GROUPS = [
  {
    id: "survey",
    label: "Survei & konfirmasi",
    options: [
      "SUDAH SURVEY, SDH DIHUBUNGI, MENUNGGU INFO DR PLG (SLO/NIDI/IJIN TANAM TIANG DSB)",
      "BELUM SURVEY",
      "KONFIRM ULANG, APA SDH TERLAYANI",
    ],
  },
  {
    id: "rab",
    label: "RAB",
    options: [
      "BLM RAB",
      "SUDAH RAB, BLM DIINFOKAN KEMBALI KE PLG",
      "REVISI RAB",
      "RAB ULANG (MOM TRIPARTID)",
    ],
  },
  {
    id: "pembayaran",
    label: "Register & pembayaran",
    options: ["SUDAH KIRIM REGISTER, BELUM BAYAR", "BAYAR", "SUDAH BAYAR"],
  },
  {
    id: "tindakLanjut",
    label: "Menunggu tindak lanjut",
    options: ["MENUNGGU JUSTIFIKASI DARI UP3", "MENUNGGU MATERIAL DARI UP3"],
  },
  {
    id: "khusus",
    label: "Status khusus",
    options: ["MIGRASI LPB", "PLG TM", "BATAL / BLM LOLOS KAJIAN / TIDAK DPT IJIN WARGA"],
  },
] as const;
export type StatusProses = (typeof STATUS_PROSES_GROUPS)[number]["options"][number];
type StatusProsesGroupId = (typeof STATUS_PROSES_GROUPS)[number]["id"];
type StatusProsesByGroup = Partial<Record<StatusProsesGroupId, StatusProses>>;
const STATUS_PROSES_OPTIONS: readonly StatusProses[] = STATUS_PROSES_GROUPS.flatMap(
  (group) => group.options,
);
const FOLLOW_UP_STATUS_PROSES: readonly StatusProses[] = [
  "SUDAH SURVEY, SDH DIHUBUNGI, MENUNGGU INFO DR PLG (SLO/NIDI/IJIN TANAM TIANG DSB)",
  "BELUM SURVEY",
  "KONFIRM ULANG, APA SDH TERLAYANI",
  "BLM RAB",
  "SUDAH RAB, BLM DIINFOKAN KEMBALI KE PLG",
  "REVISI RAB",
  "RAB ULANG (MOM TRIPARTID)",
  "SUDAH KIRIM REGISTER, BELUM BAYAR",
  "MENUNGGU JUSTIFIKASI DARI UP3",
  "MENUNGGU MATERIAL DARI UP3",
];
type Page = "dashboard" | "input" | "pemohon" | "admin";

type Applicant = {
  id: string;
  name: string;
  address: string;
  sequenceNo?: number;
  ownerUid?: string;
};

type ActivityAction = "create" | "update" | "delete" | "import";
type ActivityEntity = "permohonan" | "pemohon";

type ActivityLog = {
  id: string;
  actorUid: string;
  actorEmail: string | null;
  action: ActivityAction;
  entityType: ActivityEntity;
  entityId: string;
  entityLabel: string;
  quantity: number;
  createdAt: Timestamp | null;
};

export type Permohonan = {
  id: number;
  docId?: string;
  ownerUid?: string;
  tanggal: string;
  agenda: string;
  jenis: Jenis;
  pemohon: string;
  pelanggan: string;
  alamat: string;
  perluasan: string;
  tarifLama: string;
  dayaLama: string;
  tarifBaru: string;
  dayaBaru: string;
  fasaBaru?: string;
  idPelanggan: string;
  noHp?: string;
  keperuntukan?: string;
  transaksi?: string;
  rab?: string;
  keterangan?: string;
  statusProses?: StatusProses;
  statusProsesByGroup?: StatusProsesByGroup;
  status: Status;
};

type ImportedPermohonan = Omit<Permohonan, "id" | "docId" | "ownerUid">;
type ImportIssue = { row: number; message: string };
type ParsedImportRow = { row: number; application: ImportedPermohonan };
type AdminAccount = {
  uid: string;
  email: string | null;
  displayName: string | null;
  disabled: boolean;
};
type AdminAccountsPage = { users: AdminAccount[]; nextPageToken: string | null };

const isJenis = (value: unknown): value is Jenis =>
  value === "PB" || value === "PD" || value === "LAINNYA";
const isStatus = (value: unknown): value is Status =>
  value === "BAYAR" || value === "MOHON" || value === "BELUM DIKETAHUI";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function isStatusProsesByGroup(value: unknown): value is StatusProsesByGroup {
  return (
    isRecord(value) &&
    Object.entries(value).every(([groupId, status]) =>
      STATUS_PROSES_GROUPS.some(
        (group) => group.id === groupId && group.options.some((option) => option === status),
      ),
    )
  );
}

function getStatusProsesByGroup(
  application: Pick<Permohonan, "statusProses" | "statusProsesByGroup">,
): StatusProsesByGroup {
  if (application.statusProsesByGroup) return application.statusProsesByGroup;
  const legacyStatus = application.statusProses;
  if (!legacyStatus) return {};

  const group = STATUS_PROSES_GROUPS.find((candidate) =>
    candidate.options.some((option) => option === legacyStatus),
  );
  return group ? { [group.id]: legacyStatus } : {};
}

function getStatusProsesSummary(
  application: Pick<Permohonan, "statusProses" | "statusProsesByGroup">,
) {
  const statuses = getStatusProsesByGroup(application);
  return STATUS_PROSES_GROUPS.flatMap((group) => {
    const status = statuses[group.id];
    return status ? [`${group.label}: ${status}`] : [];
  }).join(" · ");
}

function getFollowUpStatuses(
  application: Pick<Permohonan, "statusProses" | "statusProsesByGroup">,
) {
  const statuses = getStatusProsesByGroup(application);
  return STATUS_PROSES_GROUPS.flatMap((group) => {
    const status = statuses[group.id];
    return status && FOLLOW_UP_STATUS_PROSES.includes(status) ? [status] : [];
  });
}

function isPermohonan(value: unknown): value is Permohonan {
  if (!isRecord(value)) return false;
  const requiredStringFields = [
    "tanggal",
    "agenda",
    "pemohon",
    "pelanggan",
    "alamat",
    "perluasan",
    "tarifLama",
    "dayaLama",
    "tarifBaru",
    "dayaBaru",
    "idPelanggan",
  ];
  const optionalStringFields = [
    "fasaBaru",
    "noHp",
    "keperuntukan",
    "transaksi",
    "rab",
    "keterangan",
  ];
  return (
    typeof value.id === "number" &&
    Number.isSafeInteger(value.id) &&
    isJenis(value.jenis) &&
    isStatus(value.status) &&
    requiredStringFields.every((field) => typeof value[field] === "string") &&
    optionalStringFields.every(
      (field) => value[field] === undefined || typeof value[field] === "string",
    ) &&
    (value.ownerUid === undefined || typeof value.ownerUid === "string") &&
    (value.statusProses === undefined ||
      STATUS_PROSES_OPTIONS.some((option) => option === value.statusProses)) &&
    (value.statusProsesByGroup === undefined || isStatusProsesByGroup(value.statusProsesByGroup))
  );
}

function isApplicant(value: unknown): value is Applicant {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.address === "string" &&
    (value.sequenceNo === undefined || typeof value.sequenceNo === "number") &&
    (value.ownerUid === undefined || typeof value.ownerUid === "string")
  );
}

function addActivityLog(
  batch: WriteBatch,
  user: User,
  activity: Omit<ActivityLog, "id" | "actorUid" | "actorEmail" | "createdAt">,
) {
  batch.set(doc(collection(db, "aktivitas")), {
    ...activity,
    actorUid: user.uid,
    actorEmail: user.email,
    createdAt: serverTimestamp(),
  });
}

async function commitActivityLog(
  user: User,
  activity: Omit<ActivityLog, "id" | "actorUid" | "actorEmail" | "createdAt">,
) {
  const batch = writeBatch(db);
  addActivityLog(batch, user, activity);
  await batch.commit();
}

function isActivityAction(value: unknown): value is ActivityAction {
  return value === "create" || value === "update" || value === "delete" || value === "import";
}

function isActivityEntity(value: unknown): value is ActivityEntity {
  return value === "permohonan" || value === "pemohon";
}

function parseActivityLog(id: string, value: unknown): ActivityLog {
  if (
    !isRecord(value) ||
    typeof value.actorUid !== "string" ||
    (value.actorEmail !== null && typeof value.actorEmail !== "string") ||
    !isActivityAction(value.action) ||
    !isActivityEntity(value.entityType) ||
    typeof value.entityId !== "string" ||
    typeof value.entityLabel !== "string" ||
    typeof value.quantity !== "number" ||
    !Number.isSafeInteger(value.quantity) ||
    !(value.createdAt instanceof Timestamp)
  ) {
    throw new Error(`Dokumen aktivitas ${id} memiliki format yang tidak valid.`);
  }

  return {
    id,
    actorUid: value.actorUid,
    actorEmail: value.actorEmail,
    action: value.action,
    entityType: value.entityType,
    entityId: value.entityId,
    entityLabel: value.entityLabel,
    quantity: value.quantity,
    createdAt: value.createdAt,
  };
}

const TARIF_OPTIONS = [
  "R-1/TR",
  "R-2/TR",
  "R-3/TR",
  "R-3/TM",
  "B-1/TR",
  "B-2/TR",
  "B-3/TM",
  "B-3/TT",
  "I-1/TR",
  "I-2/TR",
  "I-3/TM",
  "I-4/TT",
  "P-1/TR",
  "P-2/TM",
  "P-3/TR",
  "S-1/TR",
  "S-2/TR",
  "S-3/TM",
  "T/TM",
  "T/TT",
  "C/TR",
  "C/TM",
  "C/TT",
  "L/TR",
  "L/TM",
  "L/TT",
] as const;

const DAYA_OPTIONS: Record<string, string[]> = {
  "1 Fasa": ["450 VA", "900 VA", "1.300 VA", "2.200 VA", "3.500 VA", "4.400 VA", "5.500 VA"],
  "3 Fasa": [
    "6.600 VA",
    "7.700 VA",
    "10.600 VA",
    "11.000 VA",
    "13.200 VA",
    "16.500 VA",
    "23.000 VA",
    "33.000 VA",
  ],
};

function getPhaseForDaya(daya: string) {
  return Object.entries(DAYA_OPTIONS).find(([, values]) => values.includes(daya))?.[0] || "";
}

const emptyForm: Omit<Permohonan, "id"> = {
  tanggal: new Date().toISOString().slice(0, 10),
  agenda: "",
  jenis: "PB",
  pemohon: "",
  pelanggan: "",
  alamat: "",
  perluasan: "",
  tarifLama: "",
  dayaLama: "",
  tarifBaru: "",
  dayaBaru: "",
  idPelanggan: "",
  status: "MOHON",
  statusProsesByGroup: {},
};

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

function parseImportRows(matrix: unknown[][]) {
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
    const rowWarnings: string[] = [];
    const dateColumn = columns.get("tanggal");
    const tanggalRaw = dateColumn === undefined ? "" : importCellText(sourceRow[dateColumn]);
    const tanggal = dateColumn === undefined ? "" : toImportDate(sourceRow[dateColumn]);
    if (tanggalRaw && !tanggal) {
      rowWarnings.push("Tanggal tidak valid, nilai tanggal dikosongkan.");
    } else if (!tanggal) {
      rowWarnings.push("Tanggal kosong.");
    }

    const agenda = getValue("agenda");
    const jenisText = getValue("jenis");
    const jenis = normalizeImportJenis(jenisText);
    if (!agenda) rowWarnings.push("Nomor agenda kosong.");
    if (jenisText && !jenis) {
      rowWarnings.push("Jenis tidak dikenali, diset ke PB.");
    }

    const phaseText = getValue("fasaBaru");
    const dayaBaru = getValue("dayaBaru");
    const fasaBaru = normalizeImportPhase(phaseText) || getPhaseForDaya(dayaBaru);
    if (!fasaBaru) rowWarnings.push("Phase meter tidak tersedia atau tidak dapat disimpulkan.");

    const statusText = getValue("status");
    const status = statusText ? normalizeImportStatus(statusText) : "BELUM DIKETAHUI";
    if (statusText && !status) {
      rowWarnings.push("Status bayar tidak dikenali, diset ke BELUM DIKETAHUI.");
    }

    const statusProsesText = getValue("statusProses");
    const statusProses = statusProsesText
      ? STATUS_PROSES_OPTIONS.find(
          (option) => normalizeImportHeader(option) === normalizeImportHeader(statusProsesText),
        )
      : undefined;
    if (statusProsesText && !statusProses) {
      rowWarnings.push("Status proses tidak cocok, nilai status proses dikosongkan.");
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

    const incompleteValues = [
      !application.pemohon ? "Nama pemohon" : "",
      !application.pelanggan ? "Nama pelanggan/rekening" : "",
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

const iconPaths: Record<string, React.ReactNode> = {
  grid: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="2" />
      <rect x="14" y="3" width="7" height="7" rx="2" />
      <rect x="3" y="14" width="7" height="7" rx="2" />
      <rect x="14" y="14" width="7" height="7" rx="2" />
    </>
  ),
  plus: (
    <>
      <path d="M12 5v14M5 12h14" />
    </>
  ),
  users: (
    <>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
    </>
  ),
  logout: (
    <>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-4-4" />
    </>
  ),
  menu: (
    <>
      <path d="M4 6h16M4 12h16M4 18h16" />
    </>
  ),
  edit: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L8 18l-4 1 1-4Z" />
    </>
  ),
  trash: (
    <>
      <path d="M3 6h18M8 6V4h8v2M19 6l-1 15H6L5 6M10 11v6M14 11v6" />
    </>
  ),
  file: (
    <>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6M8 13h8M8 17h6" />
    </>
  ),
  book: (
    <>
      <path d="M12 7v14m0-14C9.5 5 6.5 4.5 3 6v13c3.5-1.5 6.5-1 9 1m0-13c2.5-2 5.5-2.5 9-1v13c-3.5-1.5-6.5-1-9 1" />
    </>
  ),
  bolt: (
    <>
      <path d="m13 2-9 12h8l-1 8 9-12h-8Z" />
    </>
  ),
  chevron: (
    <>
      <path d="m9 18 6-6-6-6" />
    </>
  ),
  check: (
    <>
      <path d="m5 12 4 4L19 6" />
    </>
  ),
  close: (
    <>
      <path d="M18 6 6 18M6 6l12 12" />
    </>
  ),
};

function Icon({ name, size = 20 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {iconPaths[name]}
    </svg>
  );
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("id-ID", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(new Date(value));
}

function getAuthErrorMessage(error: unknown) {
  if (error instanceof FirebaseError) {
    if (error.code === "auth/operation-not-allowed") {
      return "Login email/password belum diaktifkan. Aktifkan provider Email/Password di Firebase Authentication.";
    }
    if (error.code === "auth/unauthorized-domain") {
      return "Domain aplikasi belum diizinkan. Tambahkan domain ini di Firebase Authentication > Settings > Authorized domains.";
    }
    if (error.code === "auth/popup-blocked") {
      return "Popup login diblokir browser. Izinkan popup lalu coba lagi.";
    }
    if (error.code === "auth/invalid-email") return "Format email tidak valid.";
    if (error.code === "auth/invalid-credential" || error.code === "auth/wrong-password") {
      return "Email atau password salah.";
    }
    if (error.code === "auth/user-not-found") return "Akun dengan email tersebut belum terdaftar.";
    if (error.code === "auth/email-already-in-use") {
      return "Email sudah terdaftar. Masuk menggunakan metode yang sebelumnya dipakai.";
    }
    if (error.code === "auth/credential-already-in-use") {
      return "Email/password ini sudah terhubung ke akun lain. Masuk ke akun tersebut terlebih dahulu.";
    }
    if (error.code === "auth/weak-password") {
      return "Password terlalu lemah. Gunakan sedikitnya 6 karakter.";
    }
    if (error.code === "auth/too-many-requests") {
      return "Terlalu banyak percobaan. Tunggu sebentar lalu coba lagi.";
    }
    if (error.code === "auth/requires-recent-login") {
      return "Untuk keamanan, keluar lalu masuk kembali dengan Google sebelum menautkan password.";
    }
    return `Autentikasi gagal (${error.code}): ${error.message}`;
  }
  return error instanceof Error
    ? error.message
    : "Autentikasi gagal karena terjadi kesalahan yang tidak diketahui.";
}

function getFirestoreErrorMessage(error: unknown) {
  if (error instanceof FirebaseError) {
    if (error.code === "permission-denied") {
      return "Akses Firestore ditolak. Pastikan aturan keamanan sudah dipublikasikan dengan benar.";
    }
    return `Firestore gagal (${error.code}): ${error.message}`;
  }
  return error instanceof Error
    ? error.message
    : "Terjadi kesalahan Firestore yang tidak diketahui.";
}

function Login({
  onLogin,
  onEmailAuth,
  onAdminEmailAuth,
  onPasswordReset,
  isLoading,
  loginError,
}: {
  onLogin: () => void;
  onEmailAuth: (email: string, password: string, createAccount: boolean) => void;
  onAdminEmailAuth: (email: string, password: string) => void;
  onPasswordReset: (email: string) => Promise<boolean>;
  isLoading: boolean;
  loginError: string;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [createAccount, setCreateAccount] = useState(false);
  const [adminLogin, setAdminLogin] = useState(false);
  const [resetMessage, setResetMessage] = useState("");
  const [resetError, setResetError] = useState(false);

  const submitEmailAuth = (event: FormEvent) => {
    event.preventDefault();
    setResetMessage("");
    if (adminLogin) {
      onAdminEmailAuth(email.trim(), password);
    } else {
      onEmailAuth(email.trim(), password, createAccount);
    }
  };

  const resetPassword = async () => {
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setResetError(true);
      setResetMessage("Masukkan email terlebih dahulu untuk menerima tautan reset.");
      return;
    }
    const sent = await onPasswordReset(trimmedEmail);
    setResetError(!sent);
    setResetMessage(
      sent
        ? "Jika email terdaftar, tautan untuk mengatur ulang password akan dikirim."
        : "Email reset belum dapat dikirim. Periksa pesan kesalahan di atas.",
    );
  };

  return (
    <main className="login-page">
      <section className="login-brand">
        <div className="brand-mark">
          <Icon name="bolt" size={28} />
        </div>
        <div className="login-copy">
          <h1>
            MONITORING
            <br />
            PERMOHONAN PB PD
            <br />
            <span>DENGAN PERLUASAN</span>
          </h1>
        </div>
      </section>
      <section className="login-panel">
        <div className="login-card">
          <div className="mobile-brand">
            <div className="brand-mark">
              <Icon name="book" />
            </div>
            <b>MONPERA</b>
          </div>
          <span className="eyebrow">{adminLogin ? "AKSES ADMIN" : "SELAMAT DATANG"}</span>
          <h2>
            {adminLogin ? "Masuk Admin" : createAccount ? "Buat akun baru" : "Masuk ke MONPERA"}
          </h2>
          <p className="muted">
            {adminLogin
              ? "Username Admin adalah email akun Firebase yang sudah ditetapkan."
              : "Gunakan akun Google atau email dan password."}
          </p>
          {loginError && (
            <div className="login-error" role="alert">
              {loginError}
            </div>
          )}
          {!adminLogin && (
            <>
              <button
                className="primary-btn login-btn"
                type="button"
                onClick={onLogin}
                disabled={isLoading}
              >
                {isLoading ? "Menghubungkan..." : "Lanjutkan dengan Google"}
                {!isLoading && <Icon name="chevron" size={18} />}
              </button>
              <div className="divider">ATAU DENGAN EMAIL</div>
            </>
          )}
          <form className="auth-form" onSubmit={submitEmailAuth}>
            <label>
              {adminLogin ? "USERNAME ADMIN (EMAIL)" : "EMAIL"}
              <input
                type="email"
                autoComplete="email"
                placeholder={adminLogin ? "email-admin@example.com" : undefined}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
            </label>
            <PasswordField
              label="PASSWORD"
              autoComplete={createAccount ? "new-password" : "current-password"}
              value={password}
              onChange={setPassword}
            />
            <button className="primary-btn login-btn" type="submit" disabled={isLoading}>
              {isLoading
                ? "Memproses..."
                : adminLogin
                  ? "Masuk ke Panel Admin"
                  : createAccount
                    ? "Daftar dengan email"
                    : "Masuk dengan email"}
            </button>
          </form>
          {/* Tombol sementara untuk tes Sentry — hapus setelah selesai diuji */}
          <button
            className="secondary-btn login-btn"
            type="button"
            onClick={() => {
              throw new Error("Sentry test: tombol diklik");
            }}
          >
            Tes Sentry
          </button>
          {adminLogin ? (
            <div className="auth-secondary-actions">
              <button
                className="text-btn"
                type="button"
                onClick={() => {
                  setAdminLogin(false);
                  setResetMessage("");
                }}
              >
                Kembali ke login utama
              </button>
              <button
                className="text-btn"
                type="button"
                onClick={resetPassword}
                disabled={isLoading}
              >
                Lupa password?
              </button>
            </div>
          ) : (
            <>
              <div className="auth-secondary-actions">
                <button
                  className="text-btn"
                  type="button"
                  onClick={() => {
                    setCreateAccount((current) => !current);
                    setResetMessage("");
                  }}
                >
                  {createAccount ? "Sudah punya akun? Masuk" : "Belum punya akun? Daftar"}
                </button>
                {!createAccount && (
                  <button
                    className="text-btn"
                    type="button"
                    onClick={resetPassword}
                    disabled={isLoading}
                  >
                    Lupa password?
                  </button>
                )}
              </div>
              {!createAccount && (
                <button
                  className="secondary-btn login-btn"
                  type="button"
                  onClick={() => {
                    setAdminLogin(true);
                    setCreateAccount(false);
                    setResetMessage("");
                  }}
                  disabled={isLoading}
                >
                  Masuk Admin <Icon name="chevron" size={18} />
                </button>
              )}
            </>
          )}
          {resetMessage && (
            <p className={resetError ? "login-error" : "muted"} role="status">
              {resetMessage}
            </p>
          )}
          {!adminLogin && (
            <>
              <small>
                Admin memakai akun Firebase yang sudah ditetapkan; tidak ada password default.
              </small>
            </>
          )}
        </div>
      </section>
    </main>
  );
}

function PasswordField({
  label,
  value,
  onChange,
  autoComplete,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
}) {
  const [isVisible, setIsVisible] = useState(false);

  return (
    <label>
      {label}
      <div className="password-wrap">
        <input
          type={isVisible ? "text" : "password"}
          autoComplete={autoComplete}
          minLength={6}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          required
        />
        <button
          type="button"
          onClick={() => setIsVisible((visible) => !visible)}
          aria-label={isVisible ? "Sembunyikan password" : "Tampilkan password"}
          aria-pressed={isVisible}
        >
          {isVisible ? "Sembunyikan" : "Tampilkan"}
        </button>
      </div>
    </label>
  );
}

function LinkPasswordDialog({
  user,
  isLoading,
  error,
  onLink,
  onClose,
}: {
  user: User;
  isLoading: boolean;
  error: string;
  onLink: (password: string) => void;
  onClose: () => void;
}) {
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [validationError, setValidationError] = useState("");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (password !== confirmation) {
      setValidationError("Password dan konfirmasi password belum sama.");
      return;
    }
    setValidationError("");
    onLink(password);
  };

  return (
    <div className="modal-backdrop">
      <section
        className="mini-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="link-password-title"
      >
        <button className="modal-close" type="button" onClick={onClose} aria-label="Tutup">
          <Icon name="close" />
        </button>
        <div className="modal-icon">
          <Icon name="users" />
        </div>
        <h3 id="link-password-title">Tambahkan password ke akun Google</h3>
        <p>
          Password ini akan ditautkan ke <b>{user.email}</b>. Login Google dan email/password akan
          memakai akun serta hak akses yang sama.
        </p>
        {error && (
          <div className="login-error" role="alert">
            {error}
          </div>
        )}
        {validationError && (
          <div className="login-error" role="alert">
            {validationError}
          </div>
        )}
        <form className="auth-form" onSubmit={submit}>
          <PasswordField
            label="PASSWORD BARU"
            autoComplete="new-password"
            value={password}
            onChange={setPassword}
          />
          <PasswordField
            label="ULANGI PASSWORD"
            autoComplete="new-password"
            value={confirmation}
            onChange={setConfirmation}
          />
          <button className="primary-btn" type="submit" disabled={isLoading}>
            {isLoading ? "Menyimpan..." : "Tautkan password"}
          </button>
          <button className="secondary-btn" type="button" onClick={onClose} disabled={isLoading}>
            Batal
          </button>
        </form>
      </section>
    </div>
  );
}

function AuthenticatedNotice({
  user,
  onLogout,
  loginError,
  databaseLoading,
  databaseError,
  onRetry,
}: {
  user: User;
  onLogout: () => void;
  loginError: string;
  databaseLoading: boolean;
  databaseError: string;
  onRetry: () => void;
}) {
  return (
    <main className="login-page">
      <section className="login-brand">
        <div className="brand-mark">
          <Icon name="bolt" size={28} />
        </div>
        <div className="login-copy">
          <span className="eyebrow">AUTENTIKASI FIREBASE</span>
          <h1>
            Akun Google
            <br />
            <span>berhasil terhubung</span>
          </h1>
          <p>{user.email || user.displayName || "Akun Google"}</p>
        </div>
      </section>
      <section className="login-panel">
        <div className="login-card">
          <span className="eyebrow">LANGKAH BERIKUTNYA</span>
          <h2>{databaseLoading ? "Memuat data..." : "Data belum bisa dimuat"}</h2>
          <p className="muted">
            Login berhasil. Data permohonan dimuat dari Firestore sesuai hak akses akun ini; data
            lokal lama tidak dikirim otomatis.
          </p>
          {databaseError && (
            <div className="login-error" role="alert">
              {databaseError}
              <button className="secondary-btn login-btn" type="button" onClick={onRetry}>
                Coba lagi
              </button>
            </div>
          )}
          {loginError && (
            <div className="login-error" role="alert">
              {loginError}
            </div>
          )}
          <button className="secondary-btn login-btn" type="button" onClick={onLogout}>
            Keluar
          </button>
        </div>
      </section>
    </main>
  );
}

function AdminPanel({
  data,
  applicants,
  onNavigate,
  onEdit,
}: {
  data: Permohonan[];
  applicants: Applicant[];
  onNavigate: (page: Page) => void;
  onEdit: (application: Permohonan) => void;
}) {
  const paid = data.filter((item) => item.status === "BAYAR").length;
  const pending = data.filter((item) => item.status === "MOHON").length;
  const followUpItems = data.filter((item) => getFollowUpStatuses(item).length > 0);
  const [activityLogs, setActivityLogs] = useState<ActivityLog[]>([]);
  const [activityLoading, setActivityLoading] = useState(true);
  const [activityError, setActivityError] = useState("");

  useEffect(() => {
    let active = true;
    const activityQuery = query(
      collection(db, "aktivitas"),
      orderBy("createdAt", "desc"),
      limit(20),
    );

    void getDocs(activityQuery)
      .then((snapshot) => {
        const logs = snapshot.docs.map((item) => parseActivityLog(item.id, item.data()));
        if (active) setActivityLogs(logs);
      })
      .catch((error: unknown) => {
        console.error("Activity log load failed.", error);
        Sentry.captureException(error);
        if (active) {
          setActivityError(
            error instanceof FirebaseError && error.code === "permission-denied"
              ? "Aturan Firestore untuk riwayat aktivitas belum dipublikasikan."
              : getFirestoreErrorMessage(error),
          );
        }
      })
      .finally(() => {
        if (active) setActivityLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const activityActionLabels: Record<ActivityAction, string> = {
    create: "Menambahkan",
    update: "Mengubah",
    delete: "Menghapus",
    import: "Mengimpor",
  };
  const activityEntityLabels: Record<ActivityEntity, string> = {
    permohonan: "Permohonan",
    pemohon: "Pemohon",
  };

  return (
    <section className="page-content admin-content">
      <div className="welcome">
        <div>
          <span className="eyebrow">ADMINISTRATOR</span>
          <h2>Panel Admin</h2>
          <p>Ringkasan seluruh data MONPERA yang dapat diakses akun Admin.</p>
        </div>
      </div>
      <section className="kpi-grid">
        <KpiCard
          icon="file"
          label="TOTAL PERMOHONAN"
          value={data.length}
          note="Semua akun"
          tone="blue"
        />
        <KpiCard
          icon="file"
          label="STATUS MOHON"
          value={pending}
          note="Menunggu pembayaran"
          tone="amber"
        />
        <KpiCard icon="check" label="STATUS BAYAR" value={paid} note="Sudah dibayar" tone="green" />
        <KpiCard
          icon="users"
          label="DATA PEMOHON"
          value={applicants.length}
          note="Nama pemohon tersimpan"
          tone="blue"
        />
      </section>
      <section className="table-card admin-followup-card">
        <div className="list-head">
          <div>
            <h3>Perlu tindak lanjut</h3>
            <p>Permohonan dengan status proses yang belum selesai atau masih menunggu.</p>
          </div>
          <span>{followUpItems.length} permohonan</span>
        </div>
        {followUpItems.length === 0 ? (
          <p className="muted admin-followup-empty">
            Belum ada permohonan dengan status yang perlu ditindaklanjuti.
          </p>
        ) : (
          <div className="admin-followup-list">
            {followUpItems.slice(0, 6).map((item) => (
              <article
                className="admin-followup-row"
                key={item.docId || `${item.ownerUid || "unknown"}-${item.id}`}
              >
                <div>
                  <b>{item.pemohon}</b>
                  <span>{getFollowUpStatuses(item).join(" · ")}</span>
                  <small>
                    #{item.id} · {item.pelanggan} · {item.alamat}
                  </small>
                </div>
                <button className="secondary-btn" type="button" onClick={() => onEdit(item)}>
                  Buka
                </button>
              </article>
            ))}
            {followUpItems.length > 6 && (
              <button
                className="secondary-btn admin-followup-more"
                type="button"
                onClick={() => onNavigate("dashboard")}
              >
                Buka Dashboard untuk melihat data lainnya
              </button>
            )}
          </div>
        )}
      </section>
      <section className="table-card admin-activity-card">
        <div className="list-head">
          <div>
            <h3>Riwayat aktivitas data</h3>
            <p>20 aktivitas terbaru. Catatan sederhana dari aplikasi, bukan audit resmi.</p>
          </div>
          <span>{activityLogs.length} aktivitas</span>
        </div>
        {activityError ? (
          <p className="login-error admin-activity-message" role="alert">
            {activityError}
          </p>
        ) : activityLoading ? (
          <p className="muted admin-activity-message" role="status">
            Memuat riwayat aktivitas...
          </p>
        ) : activityLogs.length === 0 ? (
          <p className="muted admin-activity-message">
            Belum ada aktivitas tercatat. Aktivitas baru dicatat setelah fitur ini aktif; aktivitas
            sebelumnya tidak tersedia.
          </p>
        ) : (
          <div className="admin-activity-list">
            {activityLogs.map((activity) => (
              <article className="admin-activity-row" key={activity.id}>
                <div>
                  <b>
                    {activityActionLabels[activity.action]}{" "}
                    {activityEntityLabels[activity.entityType].toLowerCase()}
                    {activity.quantity > 1 ? ` (${activity.quantity})` : ""}
                  </b>
                  <span>{activity.entityLabel}</span>
                  <small>{activity.actorEmail || activity.actorUid}</small>
                </div>
                <time dateTime={activity.createdAt?.toDate().toISOString()}>
                  {activity.createdAt
                    ? activity.createdAt.toDate().toLocaleString("id-ID")
                    : "Waktu tidak tersedia"}
                </time>
              </article>
            ))}
          </div>
        )}
      </section>
    </section>
  );
}

function DashboardImportDialog({
  applications,
  ownerUid,
  onClose,
  onImport,
}: {
  applications: Permohonan[];
  ownerUid: string;
  onClose: () => void;
  onImport: (rows: ImportedPermohonan[]) => Promise<void>;
}) {
  const [fileName, setFileName] = useState("");
  const [rows, setRows] = useState<ParsedImportRow[]>([]);
  const [issues, setIssues] = useState<ImportIssue[]>([]);
  const [warnings, setWarnings] = useState<ImportIssue[]>([]);
  const [fileError, setFileError] = useState("");
  const [parsingFile, setParsingFile] = useState(false);
  const [importError, setImportError] = useState("");
  const [importing, setImporting] = useState(false);
  const [importedCount, setImportedCount] = useState(0);

  const normalizeKeyPart = (value: string) =>
    value.trim().toLocaleLowerCase("id-ID").replace(/\s+/g, " ");
  const ownerApplications = applications.filter(
    (application) => (application.ownerUid || ownerUid) === ownerUid,
  );
  const existingAgendaKeys = new Set(
    ownerApplications.map((application) => normalizeKeyPart(application.agenda)).filter(Boolean),
  );
  const existingIdPelangganKeys = new Set(
    ownerApplications
      .map((application) => normalizeKeyPart(application.idPelanggan))
      .filter(Boolean),
  );
  const existingCompositeKeys = new Set(
    ownerApplications.map((application) =>
      [application.tanggal, application.agenda, application.idPelanggan, application.pemohon]
        .map(normalizeKeyPart)
        .join("|"),
    ),
  );
  const existingNameDateKeys = new Set(
    ownerApplications
      .map((application) =>
        [application.tanggal, application.pemohon, application.idPelanggan]
          .map(normalizeKeyPart)
          .join("|"),
      )
      .filter((key) => key.replace(/\|/g, "").length > 0),
  );
  const existingNameAddressDateKeys = new Set(
    ownerApplications
      .map((application) =>
        [application.tanggal, application.pemohon, application.alamat, application.dayaBaru]
          .map(normalizeKeyPart)
          .join("|"),
      )
      .filter((key) => key.replace(/\|/g, "").length > 0),
  );
  const existingContentKeys = new Set(
    ownerApplications
      .map((application) =>
        [
          application.pemohon,
          application.pelanggan,
          application.alamat,
          application.tarifBaru,
          application.dayaBaru,
          application.idPelanggan,
        ]
          .map(normalizeKeyPart)
          .join("|"),
      )
      .filter((key) => key.replace(/\|/g, "").length > 0),
  );
  const seenAgendaKeys = new Set<string>();
  const seenIdPelangganKeys = new Set<string>();
  const seenCompositeKeys = new Set<string>();
  const seenNameDateKeys = new Set<string>();
  const seenNameAddressDateKeys = new Set<string>();
  const seenContentKeys = new Set<string>();
  const uniqueRows: ParsedImportRow[] = [];
  let duplicateCount = 0;
  for (const row of rows) {
    const agendaKey = normalizeKeyPart(row.application.agenda);
    const idPelangganKey = normalizeKeyPart(row.application.idPelanggan);
    const pemohonKey = normalizeKeyPart(row.application.pemohon);
    const tanggalKey = normalizeKeyPart(row.application.tanggal);
    const compositeKey = [
      row.application.tanggal,
      row.application.agenda,
      row.application.idPelanggan,
      row.application.pemohon,
    ]
      .map(normalizeKeyPart)
      .join("|");
    const nameDateKey = [row.application.tanggal, row.application.pemohon, row.application.idPelanggan]
      .map(normalizeKeyPart)
      .join("|");
    const nameAddressDateKey = [
      row.application.tanggal,
      row.application.pemohon,
      row.application.alamat,
      row.application.dayaBaru,
    ]
      .map(normalizeKeyPart)
      .join("|");
    const contentKey = [
      row.application.pemohon,
      row.application.pelanggan,
      row.application.alamat,
      row.application.tarifBaru,
      row.application.dayaBaru,
      row.application.idPelanggan,
    ]
      .map(normalizeKeyPart)
      .join("|");
    const hasNameDateIdentity =
      pemohonKey !== "" && (tanggalKey !== "" || idPelangganKey !== "");
    const hasNameAddressDateIdentity =
      pemohonKey !== "" && (tanggalKey !== "" || normalizeKeyPart(row.application.alamat) !== "");
    const hasContentIdentity = pemohonKey !== "" && normalizeKeyPart(row.application.alamat) !== "";
    const isDuplicate =
      (agendaKey !== "" && (existingAgendaKeys.has(agendaKey) || seenAgendaKeys.has(agendaKey))) ||
      (idPelangganKey !== "" &&
        (existingIdPelangganKeys.has(idPelangganKey) || seenIdPelangganKeys.has(idPelangganKey))) ||
      existingCompositeKeys.has(compositeKey) ||
      seenCompositeKeys.has(compositeKey) ||
      (hasNameDateIdentity &&
        (existingNameDateKeys.has(nameDateKey) || seenNameDateKeys.has(nameDateKey))) ||
      (hasNameAddressDateIdentity &&
        (existingNameAddressDateKeys.has(nameAddressDateKey) ||
          seenNameAddressDateKeys.has(nameAddressDateKey))) ||
      (hasContentIdentity &&
        (existingContentKeys.has(contentKey) || seenContentKeys.has(contentKey)));
    if (isDuplicate) {
      duplicateCount += 1;
    } else {
      if (agendaKey) seenAgendaKeys.add(agendaKey);
      if (idPelangganKey) seenIdPelangganKeys.add(idPelangganKey);
      seenCompositeKeys.add(compositeKey);
      if (hasNameDateIdentity) seenNameDateKeys.add(nameDateKey);
      if (hasNameAddressDateIdentity) seenNameAddressDateKeys.add(nameAddressDateKey);
      if (hasContentIdentity) seenContentKeys.add(contentKey);
      uniqueRows.push(row);
    }
  }

  const handleFile = async (file: File) => {
    setFileName(file.name);
    setRows([]);
    setIssues([]);
    setWarnings([]);
    setFileError("");
    setImportError("");
    setImportedCount(0);

    if (file.size > 10 * 1024 * 1024) {
      setFileError("Ukuran file maksimal 10 MB.");
      return;
    }

    setParsingFile(true);
    try {
      const extension = file.name.split(".").pop()?.toLocaleLowerCase("id-ID");
      let matrix: unknown[][];
      if (extension === "csv") {
        const parsed = Papa.parse<string[]>(await file.text(), { skipEmptyLines: "greedy" });
        if (parsed.errors.length) {
          const firstError = parsed.errors[0];
          throw new Error(
            `CSV bermasalah di baris ${(firstError.row ?? 0) + 1}: ${firstError.message}`,
          );
        }
        matrix = parsed.data;
      } else if (extension === "xlsx") {
        const sheets = await readXlsxFile(file);
        matrix = sheets[0]?.data ?? [];
      } else {
        throw new Error("Format belum didukung. Pilih file .csv atau .xlsx.");
      }

      const parsed = parseImportRows(matrix);
      if (parsed.rows.length + parsed.issues.length > 499) {
        throw new Error("Maksimal 499 baris data per impor agar penyimpanan tetap atomik.");
      }
      if (parsed.rows.length === 0 && parsed.issues.length === 0) {
        throw new Error("Tidak ada baris data yang dapat dibaca.");
      }
      setRows(parsed.rows);
      setIssues(parsed.issues);
      setWarnings(parsed.warnings);
    } catch (error) {
      console.error("Import file parsing failed.", error);
      Sentry.captureException(error);
      setFileError(
        error instanceof Error ? error.message : "File tidak dapat dibaca dengan benar.",
      );
    } finally {
      setParsingFile(false);
    }
  };

  const handleImport = async () => {
    if (issues.length || uniqueRows.length === 0) return;
    const confirmed = window.confirm(
      `Impor ${uniqueRows.length} permohonan ke dashboard Anda?${duplicateCount ? `\n${duplicateCount} baris duplikat akan dilewati.` : ""}`,
    );
    if (!confirmed) return;

    setImporting(true);
    setImportError("");
    try {
      await onImport(uniqueRows.map((row) => row.application));
      setImportedCount(uniqueRows.length);
    } catch (error) {
      console.error("Dashboard application import failed.", error);
      Sentry.captureException(error);
      setImportError(
        error instanceof Error ? error.message : "Impor gagal. Tidak ada perubahan yang disimpan.",
      );
    } finally {
      setImporting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !importing) onClose();
      }}
    >
      <section className="import-dialog" role="dialog" aria-modal="true" aria-labelledby="dashboard-import-title">
        <header className="import-dialog-header">
          <div>
            <h3 id="dashboard-import-title">Impor data dari Excel/CSV</h3>
            <p>Data yang valid akan ditambahkan ke permohonan Anda setelah pratinjau.</p>
          </div>
          <button type="button" className="modal-close" aria-label="Tutup" onClick={onClose} disabled={importing}>
            <Icon name="close" />
          </button>
        </header>

        <div className="import-dialog-content">
          <label className="import-file-picker">
            File sumber (.csv atau .xlsx)
            <input
              type="file"
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              disabled={importing || parsingFile}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void handleFile(file);
              }}
            />
          </label>
          {fileName && <p className="muted">File: {fileName}</p>}
          {parsingFile && <p className="muted" role="status">Sedang membaca file...</p>}
          <p className="import-format-note">
            Kolom yang dikenali: NO/AGENDA, TANGGAL MOHON, JENIS, NAMA PEMOHON, NAMA REKENING/PELANGGAN, ID PELANGGAN,
            ALAMAT, PERLUASAN, TARIF BARU, DAYA BARU, PHASE METER, STATUS BAYAR (opsional: NO HP, KEPERUNTUKAN, TARIF/DAYA LAMA, RAB, STATUS PROSES, KETERANGAN).
            Impor hanya ditolak bila format file/kolom wajib tidak cocok sama sekali. Kolom kosong atau nilai yang tidak cocok akan dilewati sebagai peringatan.
          </p>
          {fileError && <p className="login-error" role="alert">{fileError}</p>}
          {issues.length > 0 && (
            <div className="import-issues" role="alert">
              <b>Perbaiki kesalahan berikut lalu pilih ulang file. Belum ada data yang disimpan.</b>
              {issues.slice(0, 12).map((issue) => (
                <p key={`${issue.row}-${issue.message}`}>Baris {issue.row}: {issue.message}</p>
              ))}
              {issues.length > 12 && <p>Dan {issues.length - 12} kesalahan lainnya.</p>}
            </div>
          )}
          {warnings.length > 0 && (
            <div className="import-warnings" role="status">
              <b>{warnings.length} baris memiliki kolom kosong/tidak cocok untuk ditinjau (tetap bisa diimpor).</b>
              {warnings.slice(0, 6).map((warning) => (
                <p key={`${warning.row}-${warning.message}`}>Baris {warning.row}: {warning.message}</p>
              ))}
              {warnings.length > 6 && <p>Dan {warnings.length - 6} baris lainnya.</p>}
            </div>
          )}
          {rows.length > 0 && issues.length === 0 && (
            <div className="import-preview">
              <div className="import-preview-summary">
                <b>{uniqueRows.length} permohonan siap diimpor</b>
                {duplicateCount > 0 && <span>{duplicateCount} data duplikat/sudah ada akan dilewati.</span>}
              </div>
              <div className="import-preview-table">
                <table>
                  <thead>
                    <tr>
                      <th>Baris</th>
                      <th>No Agenda</th>
                      <th>Pemohon</th>
                      <th>Tanggal</th>
                      <th>Jenis</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {uniqueRows.slice(0, 8).map((row) => (
                      <tr key={row.row}>
                        <td>{row.row}</td>
                        <td>{row.application.agenda}</td>
                        <td>{row.application.pemohon}</td>
                        <td>{row.application.tanggal}</td>
                        <td>{row.application.jenis}</td>
                        <td>{row.application.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {uniqueRows.length > 8 && <small>Pratinjau menampilkan 8 dari {uniqueRows.length} baris.</small>}
            </div>
          )}
          {importError && <p className="login-error" role="alert">{importError}</p>}
          {importedCount > 0 && (
            <p className="import-success" role="status">
              {importedCount} permohonan berhasil ditambahkan ke dashboard.
            </p>
          )}
        </div>

        <footer className="import-dialog-actions">
          <button className="secondary-btn" type="button" onClick={onClose} disabled={importing}>
            {importedCount ? "Tutup" : "Batal"}
          </button>
          <button
            className="primary-btn"
            type="button"
            onClick={() => void handleImport()}
            disabled={importing || parsingFile || importedCount > 0 || rows.length === 0 || issues.length > 0 || uniqueRows.length === 0}
          >
            {importing ? "Menyimpan..." : `Impor ${uniqueRows.length} data`}
          </button>
        </footer>
      </section>
    </div>
  );
}

function Sidebar({
  page,
  setPage,
  user,
  logout,
  open,
  setOpen,
  onPasswordSetup,
}: {
  page: Page;
  setPage: (p: Page) => void;
  user: User;
  logout: () => void;
  open: boolean;
  setOpen: (v: boolean) => void;
  onPasswordSetup: () => void;
}) {
  const nav = [
    { id: "dashboard" as Page, label: "Dashboard", sub: "Ringkasan & monitoring", icon: "grid" },
    { id: "input" as Page, label: "Input Permohonan", sub: "Tambah data baru", icon: "plus" },
    { id: "pemohon" as Page, label: "Data Pemohon", sub: "Kelola master nama", icon: "users" },
  ];
  if (user.uid === ADMIN_UID) {
    nav.push({
      id: "admin",
      label: "Panel Admin",
      sub: "Kelola akun pengguna",
      icon: "users",
    });
  }
  return (
    <>
      {open && (
        <button
          className="sidebar-overlay"
          aria-label="Tutup menu"
          onClick={() => setOpen(false)}
        />
      )}
      <aside className={`sidebar ${open ? "open" : ""}`}>
        <div className="side-brand">
          <div className="brand-mark">
            <Icon name="book" />
          </div>
          <div>
            <b>MONPERA</b>
            <span>Dengan Perluasan</span>
          </div>
          <button className="side-close" onClick={() => setOpen(false)}>
            <Icon name="close" />
          </button>
        </div>
        <div className="side-label">MENU UTAMA</div>
        <nav>
          {nav.map((item) => (
            <button
              key={item.id}
              className={page === item.id ? "active" : ""}
              onClick={() => {
                setPage(item.id);
                setOpen(false);
              }}
            >
              <span className="nav-icon">
                <Icon name={item.icon} />
              </span>
              <span>
                <b>{item.label}</b>
                <small>{item.sub}</small>
              </span>
            </button>
          ))}
        </nav>
        {user.email &&
          user.providerData.some((provider) => provider.providerId === "google.com") &&
          !user.providerData.some((provider) => provider.providerId === "password") && (
            <button
              type="button"
              className="sidebar-help"
              onClick={onPasswordSetup}
              aria-haspopup="dialog"
            >
              <span>
                <Icon name="users" size={18} />
              </span>
              <div>
                <b>Tambahkan password</b>
                <small>Gunakan email tanpa memisahkan akun</small>
              </div>
            </button>
          )}
        <button className="logout" onClick={logout}>
          <Icon name="logout" />
          <span>
            <b>Keluar</b>
            <small>Akhiri sesi Anda</small>
          </span>
        </button>
      </aside>
    </>
  );
}

function Topbar({
  page,
  setOpen,
  user,
}: {
  page: Page;
  setOpen: (v: boolean) => void;
  user: User;
}) {
  const title =
    page === "dashboard"
      ? ["Dashboard", "Ringkasan & Tabel Monitoring"]
      : page === "input"
        ? ["Input Permohonan", "Buat permohonan baru"]
        : page === "pemohon"
          ? ["Data Pemohon", "Kelola master nama pemohon"]
          : ["Panel Admin", "Kelola akun pengguna"];
  const today = new Intl.DateTimeFormat("id-ID", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date());
  const displayName = user.displayName || user.email?.split("@")[0] || "Pengguna";
  const initials = displayName
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
  return (
    <header className="topbar">
      <button className="menu-btn" onClick={() => setOpen(true)}>
        <Icon name="menu" />
      </button>
      <div className="page-title">
        <h1>{title[0]}</h1>
        <span>{title[1]}</span>
      </div>
      <div className="top-right">
        <div className="today">
          <small>HARI INI</small>
          <b>{today}</b>
        </div>
        <div className="profile">
          <span>{initials}</span>
          <div>
            <b>{displayName}</b>
            <small>{user.uid === ADMIN_UID ? "Administrator" : "Pengguna"}</small>
          </div>
        </div>
      </div>
    </header>
  );
}

function KpiCard({
  icon,
  label,
  value,
  note,
  tone,
}: {
  icon: string;
  label: string;
  value: string | number;
  note: string;
  tone: string;
}) {
  return (
    <article className="kpi-card">
      <div className={`kpi-icon ${tone}`}>
        <Icon name={icon} />
      </div>
      <div className="kpi-label">{label}</div>
      <strong>{value}</strong>
      <div className="kpi-note">
        <span className={tone}>
          <Icon name="check" size={13} />
        </span>
        {note}
      </div>
    </article>
  );
}

function Dashboard({
  data,
  setData,
  onAdd,
  onEdit,
  onImportApplications,
  ownerUid,
}: {
  data: Permohonan[];
  setData: React.Dispatch<React.SetStateAction<Permohonan[]>>;
  onAdd: () => void;
  onEdit: (p: Permohonan) => void;
  onImportApplications: (rows: ImportedPermohonan[]) => Promise<void>;
  ownerUid: string;
}) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("SEMUA");
  const [jenis, setJenis] = useState("SEMUA");
  const [importOpen, setImportOpen] = useState(false);
  const paid = data.filter((d) => d.status === "BAYAR").length;
  const pending = data.filter((d) => d.status === "MOHON").length;
  const unknownStatus = data.filter((d) => d.status === "BELUM DIKETAHUI").length;
  const pb = data.filter((d) => d.jenis === "PB").length;
  const pd = data.filter((d) => d.jenis === "PD").length;
  const otherTypes = data.length - pb - pd;
  const filtered = data.filter(
    (d) =>
      (status === "SEMUA" || d.status === status) &&
      (jenis === "SEMUA" || d.jenis === jenis) &&
      `${Object.values(d)
        .filter((value) => typeof value !== "object")
        .join(" ")} ${getStatusProsesSummary(d)}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const toggleStatus = (id: number) => {
    const application = data.find((item) => item.id === id);
    if (!application) return;
    if (
      application.status === "BELUM DIKETAHUI" &&
      !window.confirm(
        "Status pembayaran tidak tersedia di sumber data. Tetapkan status ini menjadi MOHON?",
      )
    ) {
      return;
    }
    const status =
      application.status === "BELUM DIKETAHUI" || application.status === "BAYAR"
        ? "MOHON"
        : "BAYAR";
    setData((prev) => prev.map((item) => (item.id === id ? { ...item, status } : item)));
  };
  const remove = (id: number) => {
    if (window.confirm("Hapus data permohonan ini?"))
      setData((prev) => prev.filter((d) => d.id !== id));
  };
  const paidPct = data.length ? (paid / data.length) * 100 : 0;
  const pendingPct = data.length ? (pending / data.length) * 100 : 0;
  const pbPct = data.length ? (pb / data.length) * 100 : 0;
  const pdPct = data.length ? (pd / data.length) * 100 : 0;
  const otherPct = data.length ? (otherTypes / data.length) * 100 : 0;
  return (
    <div className="page-content">
      <div className="welcome">
        <div>
          <span className="eyebrow">OVERVIEW</span>
          <h2>Selamat datang kembali</h2>
          <p>Pantau progres permohonan dari satu dashboard.</p>
        </div>
        <div className="welcome-actions">
          <button className="secondary-btn" type="button" onClick={() => setImportOpen(true)}>
            <Icon name="file" size={17} /> Impor Excel
          </button>
          <button className="primary-btn" onClick={onAdd}>
            <Icon name="plus" size={18} /> Input Permohonan
          </button>
        </div>
      </div>
      <section className="kpi-grid">
        <KpiCard
          icon="file"
          label="TOTAL PERMOHONAN"
          value={data.length}
          note="Seluruh data tercatat"
          tone="blue"
        />
        <KpiCard
          icon="file"
          label="STATUS BELUM DIKETAHUI"
          value={unknownStatus}
          note="Status pembayaran tidak ada di sumber"
          tone="amber"
        />
        <KpiCard
          icon="check"
          label="STATUS BAYAR"
          value={paid}
          note={`${paidPct}% telah menyelesaikan bayar`}
          tone="green"
        />
        <KpiCard
          icon="bolt"
          label="RINCIAN TRANSAKSI"
          value={`${pb} / ${pd} / ${otherTypes}`}
          note="Pasang Baru / Perubahan Daya / Lainnya"
          tone="purple"
        />
      </section>
      <section className="chart-grid">
        <article className="chart-card">
          <div className="card-head">
            <div>
              <h3>Status Permohonan</h3>
              <p>Perbandingan status pembayaran</p>
            </div>
            <span className="period">Data 2026</span>
          </div>
          <div className="donut-area">
            <div
              className="donut"
              style={{
                background: `conic-gradient(#10b981 0 ${paidPct}%, #f5b942 ${paidPct}% ${paidPct + pendingPct}%, #dce3ec ${paidPct + pendingPct}% 100%)`,
              }}
            >
              <div>
                <b>{data.length}</b>
                <span>Total</span>
              </div>
            </div>
            <div className="legend">
              <div>
                <span className="dot green-dot" />
                <p>
                  <b>BAYAR</b>
                  <small>Sudah dibayar</small>
                </p>
                <strong>{paid}</strong>
              </div>
              <div>
                <span className="dot amber-dot" />
                <p>
                  <b>MOHON</b>
                  <small>Menunggu pembayaran</small>
                </p>
                <strong>{pending}</strong>
              </div>
              <div>
                <span className="dot" style={{ background: "#a9b5c5" }} />
                <p>
                  <b>BELUM DIKETAHUI</b>
                  <small>Tidak tercatat di sumber</small>
                </p>
                <strong>{unknownStatus}</strong>
              </div>
            </div>
          </div>
        </article>
        <article className="chart-card">
          <div className="card-head">
            <div>
              <h3>Jenis Permohonan</h3>
              <p>Breakdown PB dan PD</p>
            </div>
            <span className="period">Data 2026</span>
          </div>
          <div className="bar-chart">
            <div className="bar-row">
              <div>
                <span>PB</span>
                <small>Pasang Baru</small>
              </div>
              <div className="bar-track">
                <i style={{ width: `${pbPct}%` }} />
              </div>
              <b>{pb}</b>
            </div>
            <div className="bar-row">
              <div>
                <span>PD</span>
                <small>Perubahan Daya</small>
              </div>
              <div className="bar-track pd">
                <i style={{ width: `${pdPct}%` }} />
              </div>
              <b>{pd}</b>
            </div>
            <div className="bar-row">
              <div>
                <span>Lainnya</span>
                <small>Transaksi lain</small>
              </div>
              <div className="bar-track pd">
                <i style={{ width: `${otherPct}%` }} />
              </div>
              <b>{otherTypes}</b>
            </div>
            <div className="chart-insight">
              <Icon name="bolt" size={17} />
              <span>
                {data.length
                  ? `Terdapat ${pb} Pasang Baru, ${pd} Perubahan Daya, dan ${otherTypes} transaksi lainnya pada data 2026.`
                  : "Belum ada data permohonan."}
              </span>
            </div>
          </div>
        </article>
      </section>
      <section className="table-card">
        <div className="table-title">
          <div>
            <h3>Monitoring Permohonan</h3>
            <p>Data dari tab PERMOHONAN 3 PHASA DAN PERLUASA (tahun 2026)</p>
          </div>
          <span>{filtered.length} data ditampilkan</span>
        </div>
        <div className="table-tools">
          <div className="search">
            <Icon name="search" size={18} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Cari agenda, pemohon, alamat..."
            />
          </div>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="SEMUA">Semua Status</option>
            <option>BAYAR</option>
            <option>MOHON</option>
            <option>BELUM DIKETAHUI</option>
          </select>
          <select value={jenis} onChange={(e) => setJenis(e.target.value)}>
            <option value="SEMUA">Semua Jenis</option>
            <option>PB</option>
            <option>PD</option>
            <option>LAINNYA</option>
          </select>
          <button className="primary-btn" onClick={onAdd}>
            <Icon name="plus" size={17} /> Input Permohonan
          </button>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {[
                  "TGL PERMOHONAN",
                  "NO",
                  "NO HP",
                  "TRANSAKSI",
                  "NAMA REKENING",
                  "NAMA PEMOHON",
                  "KEPERUNTUKAN",
                  "ID PELANGGAN",
                  "ALAMAT",
                  "TARIF LAMA",
                  "DAYA LAMA",
                  "TARIF BARU",
                  "DAYA BARU",
                  "PHASE METER",
                  "PERLUASAN",
                  "RAB",
                  "STATUS PROSES",
                  "KETERANGAN",
                  "STATUS BAYAR",
                  "AKSI",
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map((d) => {
                const processStatusSummary = getStatusProsesSummary(d) || "Belum ditentukan";
                return (
                  <tr key={d.id}>
                    <td className="nowrap">{formatDate(d.tanggal)}</td>
                    <td>
                      <b className="agenda">{d.agenda}</b>
                    </td>
                    <td className="mono">{d.noHp || "-"}</td>
                    <td>
                      <span className={`type-badge ${d.jenis.toLowerCase()}`}>
                        {d.transaksi || d.jenis}
                      </span>
                    </td>
                    <td>{d.pelanggan}</td>
                    <td>
                      <b>{d.pemohon}</b>
                    </td>
                    <td>{d.keperuntukan || "-"}</td>
                    <td className="mono">{d.idPelanggan || "-"}</td>
                    <td>{d.alamat}</td>
                    <td>{d.tarifLama || "-"}</td>
                    <td className="nowrap">{d.dayaLama || "-"}</td>
                    <td>{d.tarifBaru || "-"}</td>
                    <td className="nowrap">{d.dayaBaru || "-"}</td>
                    <td className="nowrap">{d.fasaBaru || "-"}</td>
                    <td>{d.perluasan || "-"}</td>
                    <td>{d.rab || "-"}</td>
                    <td>
                      <span className="process-badge" title={processStatusSummary}>
                        {processStatusSummary}
                      </span>
                    </td>
                    <td>{d.keterangan || "-"}</td>
                    <td>
                      <button
                        onClick={() => toggleStatus(d.id)}
                        className={`status-badge ${d.status.toLowerCase().replace(/\s+/g, "-")}`}
                        title="Ubah status secara manual"
                      >
                        <span />
                        {d.status}
                      </button>
                    </td>
                    <td>
                      <div className="actions">
                        <button title="Edit" onClick={() => onEdit(d)}>
                          <Icon name="edit" size={17} />
                        </button>
                        <button title="Hapus" className="danger" onClick={() => remove(d.id)}>
                          <Icon name="trash" size={17} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {filtered.length === 0 && (
            <div className="empty">Tidak ada data yang sesuai dengan pencarian atau filter.</div>
          )}
        </div>
        <div className="scroll-hint">Geser tabel ke samping untuk melihat seluruh kolom</div>
      </section>
      {importOpen && (
        <DashboardImportDialog
          applications={data}
          ownerUid={ownerUid}
          onClose={() => setImportOpen(false)}
          onImport={async (rows) => {
            await onImportApplications(rows);
            setImportOpen(false);
          }}
        />
      )}
    </div>
  );
}

function ApplicationForm({
  applicants,
  setApplicants,
  initial,
  onSave,
  onCancel,
}: {
  applicants: Applicant[];
  setApplicants: React.Dispatch<React.SetStateAction<Applicant[]>>;
  initial?: Permohonan | null;
  onSave: (p: Omit<Permohonan, "id">, id?: number) => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState<Omit<Permohonan, "id">>(() =>
    initial
      ? {
          ...initial,
          statusProsesByGroup: getStatusProsesByGroup(initial),
          fasaBaru: initial.fasaBaru ?? getPhaseForDaya(initial.dayaBaru),
        }
      : { ...emptyForm },
  );
  const [customDaya, setCustomDaya] = useState(() => {
    const dayaStandar = Object.values(DAYA_OPTIONS).flat();
    return Boolean(initial?.dayaBaru && !dayaStandar.includes(initial.dayaBaru));
  });
  const [findName, setFindName] = useState(initial?.pemohon || "");
  const [showNames, setShowNames] = useState(false);
  const [addingName, setAddingName] = useState(false);
  const [newSequenceNo, setNewSequenceNo] = useState("");
  const [newName, setNewName] = useState("");
  const [newAddress, setNewAddress] = useState("");
  const [newNameError, setNewNameError] = useState("");
  const applicantComboRef = useRef<HTMLDivElement>(null);
  const set = (key: keyof typeof form, value: string) => setForm((f) => ({ ...f, [key]: value }));
  const setProcessStatus = (groupId: StatusProsesGroupId, value: string) =>
    setForm((current) => {
      const statuses = { ...(current.statusProsesByGroup ?? {}) };
      if (!value) {
        delete statuses[groupId];
      } else {
        const group = STATUS_PROSES_GROUPS.find((item) => item.id === groupId);
        const status = group?.options.find((option) => option === value);
        if (!status) return current;
        statuses[groupId] = status;
      }
      return { ...current, statusProsesByGroup: statuses };
    });
  const matches = applicants
    .filter((applicant) =>
      `${applicant.sequenceNo || ""} ${applicant.name} ${applicant.address}`
        .toLowerCase()
        .includes(findName.toLowerCase()),
    )
    .slice(0, 8);

  useEffect(() => {
    if (!showNames) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (event.target instanceof Node && !applicantComboRef.current?.contains(event.target)) {
        setShowNames(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowNames(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [showNames]);

  const addName = () => {
    const sequenceNo = Number(newSequenceNo);
    const clean = newName.trim();
    const cleanAddress = newAddress.trim();
    if (!Number.isSafeInteger(sequenceNo) || sequenceNo <= 0 || !clean || !cleanAddress) {
      setNewNameError("Isi Nomor ID angka positif, nama, dan alamat pemohon.");
      return;
    }
    if (applicants.some((applicant) => applicant.sequenceNo === sequenceNo)) {
      setNewNameError(`Nomor ID ${sequenceNo} sudah digunakan. Pilih nomor lain.`);
      return;
    }
    const newApplicant = {
      id: doc(collection(db, "pemohon")).id,
      sequenceNo,
      name: clean,
      address: cleanAddress,
    };
    setApplicants((prev) => [newApplicant, ...prev]);
    set("pemohon", clean);
    if (!form.alamat) set("alamat", cleanAddress);
    setFindName(clean);
    setNewSequenceNo("");
    setNewName("");
    setNewAddress("");
    setNewNameError("");
    setAddingName(false);
    setShowNames(false);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!form.pemohon) {
      setShowNames(true);
      return;
    }
    onSave(form, initial?.id);
  };
  return (
    <div className="page-content form-page">
      <div className="form-heading">
        <div>
          <h2>{initial ? "Edit Permohonan" : "Input Permohonan Baru"}</h2>
          <p>Lengkapi data permohonan secara berurutan. Kolom bertanda * wajib diisi.</p>
        </div>
        <div className="form-heading-actions">
          <span className="form-mode">
            <Icon name="file" size={18} />
            {initial ? "Mode Edit" : "Entri Baru"}
          </span>
          <button type="button" className="back-btn" onClick={onCancel}>
            Kembali ke dashboard
          </button>
        </div>
      </div>
      <form className="application-form" onSubmit={submit}>
        <div className="form-section-title">
          <span>01</span>
          <div>
            <h3>Informasi Permohonan</h3>
            <p>Data dasar dan identitas pemohon</p>
          </div>
        </div>
        <div className="form-grid">
          <Field label="TGL PERMOHONAN *">
            <input
              required
              type="date"
              value={form.tanggal}
              onChange={(e) => set("tanggal", e.target.value)}
            />
          </Field>
          <Field label="NO AGENDA *">
            <input
              required
              value={form.agenda}
              onChange={(e) => set("agenda", e.target.value)}
              placeholder="Contoh: AGD-0624-0001"
            />
          </Field>
          <Field label="JENIS PERMOHONAN *">
            <select value={form.jenis} onChange={(e) => set("jenis", e.target.value)}>
              <option>PB</option>
              <option>PD</option>
              {form.jenis === "LAINNYA" && <option>LAINNYA</option>}
            </select>
          </Field>
          <Field label="NAMA PEMOHON *" wide>
            <div className={showNames ? "combo is-open" : "combo"} ref={applicantComboRef}>
              <input
                value={findName}
                onFocus={() => setShowNames(true)}
                aria-expanded={showNames}
                aria-controls="applicant-options"
                aria-autocomplete="list"
                onChange={(e) => {
                  setFindName(e.target.value);
                  set("pemohon", "");
                  setShowNames(true);
                }}
                placeholder="Cari dan pilih, atau tambahkan pemohon baru..."
              />
              <Icon name="search" size={17} />
              {showNames && (
                <div className="combo-menu" id="applicant-options">
                  {matches.map((applicant) => (
                    <button
                      type="button"
                      key={applicant.id}
                      onClick={() => {
                        set("pemohon", applicant.name);
                        if (!form.alamat && applicant.address) set("alamat", applicant.address);
                        setFindName(applicant.name);
                        setShowNames(false);
                      }}
                    >
                      <span>
                        <b>
                          {applicant.sequenceNo ? `${applicant.sequenceNo} | ` : ""}
                          {applicant.name}
                        </b>
                        <small>{applicant.address || "Alamat belum dilengkapi"}</small>
                      </span>
                      {form.pemohon === applicant.name && <Icon name="check" size={16} />}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              className="text-btn applicant-add-trigger"
              onClick={() => {
                setShowNames(false);
                setNewNameError("");
                setAddingName(true);
              }}
            >
              <Icon name="plus" size={15} /> Tambah pemohon baru dengan Nomor ID
            </button>
          </Field>
          <Field label="NAMA PELANGGAN / REKENING LISTRIK *" wide>
            <input
              required
              value={form.pelanggan}
              onChange={(e) => set("pelanggan", e.target.value)}
              placeholder="Masukkan nama pelanggan / rekening"
            />
          </Field>
          <Field label="ALAMAT *" wide>
            <textarea
              required
              value={form.alamat}
              onChange={(e) => set("alamat", e.target.value)}
              placeholder="Masukkan alamat lengkap"
            />
          </Field>
          <Field label="KEBUTUHAN PERLUASAN *" wide>
            <textarea
              required
              value={form.perluasan}
              onChange={(e) => set("perluasan", e.target.value)}
              placeholder="Contoh: Perluasan JTR 2 tiang, kabel SR 35 meter"
            />
          </Field>
        </div>
        <div className="form-section-title">
          <span>02</span>
          <div>
            <h3>Detail Daya & Tarif</h3>
            <p>Pilih golongan dan phase meter; saran daya bisa disesuaikan manual</p>
          </div>
        </div>
        <div className="form-grid four">
          <Field label="TARIF LAMA">
            <select value={form.tarifLama} onChange={(e) => set("tarifLama", e.target.value)}>
              <option value="">Pilih golongan tarif</option>
              {form.tarifLama && !TARIF_OPTIONS.some((code) => code === form.tarifLama) && (
                <option value={form.tarifLama}>{form.tarifLama} (data lama)</option>
              )}
              {TARIF_OPTIONS.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          </Field>
          <Field label="DAYA LAMA">
            <input
              value={form.dayaLama}
              onChange={(e) => set("dayaLama", e.target.value)}
              placeholder="Contoh: 1.300 VA"
            />
          </Field>
          <Field label="TARIF BARU *">
            <select
              required
              value={form.tarifBaru}
              onChange={(e) => set("tarifBaru", e.target.value)}
            >
              <option value="">Pilih golongan tarif</option>
              {form.tarifBaru && !TARIF_OPTIONS.some((code) => code === form.tarifBaru) && (
                <option value={form.tarifBaru}>{form.tarifBaru} (data lama)</option>
              )}
              {TARIF_OPTIONS.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          </Field>
          <Field label="DAYA BARU *">
            <select
              required
              value={customDaya ? "__custom" : form.dayaBaru}
              onChange={(e) => {
                const value = e.target.value;
                if (value === "__custom") {
                  setCustomDaya(true);
                  set("dayaBaru", "");
                  return;
                }
                setCustomDaya(false);
                set("dayaBaru", value);
                if (value) set("fasaBaru", getPhaseForDaya(value));
              }}
            >
              <option value="">Pilih daya listrik</option>
              {Object.entries(DAYA_OPTIONS).map(([phase, values]) => (
                <optgroup key={phase} label={phase.replace("Fasa", "Phase")}>
                  {values.map((daya) => (
                    <option key={daya} value={daya}>
                      {daya}
                    </option>
                  ))}
                </optgroup>
              ))}
              <option value="__custom">Daya lainnya (isi manual)</option>
            </select>
            {customDaya && (
              <input
                required
                value={form.dayaBaru}
                onChange={(e) => set("dayaBaru", e.target.value)}
                placeholder="Masukkan daya listrik"
              />
            )}
          </Field>
          <Field label="PHASE METER BARU *">
            <select
              required
              value={form.fasaBaru || ""}
              onChange={(e) => {
                const phase = e.target.value;
                set("fasaBaru", phase);
                if (!customDaya && !DAYA_OPTIONS[phase]?.includes(form.dayaBaru)) {
                  set("dayaBaru", "");
                }
              }}
            >
              <option value="">Pilih phase</option>
              <option value="1 Fasa">1 Phase</option>
              <option value="3 Fasa">3 Phase</option>
            </select>
          </Field>
          <Field label="ID PELANGGAN *" wide>
            <input
              required
              value={form.idPelanggan}
              onChange={(e) => set("idPelanggan", e.target.value)}
              placeholder="Masukkan 12 digit ID pelanggan"
            />
          </Field>
        </div>
        <div className="form-section-title">
          <span>03</span>
          <div>
            <h3>Status Proses</h3>
            <p>Pilih status untuk tiap tahap; setiap kategori dapat diisi terpisah</p>
          </div>
        </div>
        <div className="form-grid status-process-grid">
          {STATUS_PROSES_GROUPS.map((group) => (
            <Field label={group.label} key={group.id}>
              <select
                value={form.statusProsesByGroup?.[group.id] || ""}
                onChange={(event) => setProcessStatus(group.id, event.target.value)}
              >
                <option value="">Belum ditentukan</option>
                {group.options.map((status) => (
                  <option key={status} value={status}>
                    {status}
                  </option>
                ))}
              </select>
            </Field>
          ))}
        </div>
        <div className="form-section-title">
          <span>04</span>
          <div>
            <h3>Status Pembayaran</h3>
            <p>Pilih status pembayaran saat ini</p>
          </div>
        </div>
        <div className="status-select">
          <button
            type="button"
            className={form.status === "MOHON" ? "selected mohon" : ""}
            onClick={() => set("status", "MOHON")}
          >
            <span className="radio" />
            <div>
              <b>MOHON</b>
              <small>Permohonan menunggu pembayaran</small>
            </div>
          </button>
          <button
            type="button"
            className={form.status === "BAYAR" ? "selected bayar" : ""}
            onClick={() => set("status", "BAYAR")}
          >
            <span className="radio" />
            <div>
              <b>BAYAR</b>
              <small>Pembayaran telah diselesaikan</small>
            </div>
          </button>
          <button
            type="button"
            className={form.status === "BELUM DIKETAHUI" ? "selected unknown" : ""}
            onClick={() => set("status", "BELUM DIKETAHUI")}
          >
            <span className="radio" />
            <div>
              <b>BELUM DIKETAHUI</b>
              <small>Status pembayaran tidak tercatat</small>
            </div>
          </button>
        </div>
        <div className="form-actions">
          <button type="button" className="secondary-btn" onClick={onCancel}>
            Batal
          </button>
          <button type="submit" className="primary-btn">
            <Icon name="check" size={18} /> {initial ? "Simpan Perubahan" : "Simpan Permohonan"}
          </button>
        </div>
      </form>
      {addingName && (
        <div className="modal-backdrop">
          <div className="mini-modal">
            <button className="modal-close" onClick={() => setAddingName(false)}>
              <Icon name="close" />
            </button>
            <div className="modal-icon">
              <Icon name="users" />
            </div>
            <h3>Tambah Nama Pemohon</h3>
            <p>Alamat digunakan untuk membedakan jika terdapat nama yang sama.</p>
            <label>
              Nomor ID
              <input
                autoFocus
                type="number"
                min="1"
                step="1"
                required
                value={newSequenceNo}
                onChange={(event) => {
                  setNewSequenceNo(event.target.value);
                  setNewNameError("");
                }}
                placeholder="Masukkan nomor ID"
              />
            </label>
            <label>
              Nama Pemohon
              <input
                value={newName}
                onChange={(e) => {
                  setNewName(e.target.value);
                  setNewNameError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addName();
                  }
                }}
                placeholder="Masukkan nama lengkap"
              />
            </label>
            <label>
              Alamat Pemohon
              <textarea
                value={newAddress}
                onChange={(e) => {
                  setNewAddress(e.target.value);
                  setNewNameError("");
                }}
                placeholder="Masukkan alamat pemohon"
              />
            </label>
            {newNameError && (
              <p className="login-error" role="alert">
                {newNameError}
              </p>
            )}
            <div>
              <button type="button" className="secondary-btn" onClick={() => setAddingName(false)}>
                Batal
              </button>
              <button type="button" className="primary-btn" onClick={addName}>
                Tambah Nama
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Field({
  label,
  wide,
  children,
}: {
  label: string;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className={wide ? "wide" : ""}>
      {label}
      {children}
    </label>
  );
}

function Applicants({
  applicants,
  setApplicants,
}: {
  applicants: Applicant[];
  setApplicants: React.Dispatch<React.SetStateAction<Applicant[]>>;
}) {
  const [query, setQuery] = useState("");
  const [newSequenceNo, setNewSequenceNo] = useState("");
  const [newName, setNewName] = useState("");
  const [newAddress, setNewAddress] = useState("");
  const [formError, setFormError] = useState("");
  const visible = applicants.filter((applicant) =>
    `${applicant.sequenceNo || ""} ${applicant.name} ${applicant.address}`
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  const add = (e: FormEvent) => {
    e.preventDefault();
    const sequenceNo = Number(newSequenceNo);
    if (
      !Number.isSafeInteger(sequenceNo) ||
      sequenceNo <= 0 ||
      !newName.trim() ||
      !newAddress.trim()
    ) {
      setFormError("Isi Nomor ID angka positif, nama, dan alamat pemohon.");
      return;
    }
    if (applicants.some((applicant) => applicant.sequenceNo === sequenceNo)) {
      setFormError(`Nomor ID ${sequenceNo} sudah digunakan. Pilih nomor lain.`);
      return;
    }
    setApplicants((p) => [
      {
        id: doc(collection(db, "pemohon")).id,
        sequenceNo,
        name: newName.trim(),
        address: newAddress.trim(),
      },
      ...p,
    ]);
    setNewSequenceNo("");
    setNewName("");
    setNewAddress("");
    setFormError("");
  };
  return (
    <div className="page-content">
      <div className="welcome">
        <div>
          <span className="eyebrow">MASTER DATA</span>
          <h2>Daftar Nama Pemohon</h2>
          <p>Kelola nama pemohon yang tersedia pada form permohonan.</p>
        </div>
      </div>
      <section className="master-grid">
        <form className="add-applicant" onSubmit={add}>
          <div className="modal-icon">
            <Icon name="users" />
          </div>
          <h3>Tambah Pemohon Baru</h3>
          <p>Nomor ID wajib unik; alamat membantu membedakan pemohon dengan nama yang sama.</p>
          <label>
            NOMOR ID
            <input
              type="number"
              min="1"
              step="1"
              required
              value={newSequenceNo}
              onChange={(e) => {
                setNewSequenceNo(e.target.value);
                setFormError("");
              }}
              placeholder="Masukkan nomor ID"
            />
          </label>
          <label>
            NAMA PEMOHON
            <input
              required
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value);
                setFormError("");
              }}
              placeholder="Masukkan nama lengkap"
            />
          </label>
          <label>
            ALAMAT PEMOHON
            <textarea
              required
              value={newAddress}
              onChange={(e) => {
                setNewAddress(e.target.value);
                setFormError("");
              }}
              placeholder="Masukkan alamat lengkap"
            />
          </label>
          {formError && (
            <p className="login-error" role="alert">
              {formError}
            </p>
          )}
          <button className="primary-btn">
            <Icon name="plus" size={18} /> Tambah ke Daftar
          </button>
        </form>
        <div className="applicant-list">
          <div className="list-head">
            <div>
              <h3>Master Nama Pemohon</h3>
              <p>{applicants.length} nama tersimpan</p>
            </div>
            <div className="search">
              <Icon name="search" size={18} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Cari nama atau alamat..."
              />
            </div>
          </div>
          <div className="applicant-directory">
            {visible.map((applicant) => (
              <div className="applicant-card" key={applicant.id}>
                <span className="applicant-avatar">{applicant.name.slice(0, 2).toUpperCase()}</span>
                <div>
                  <b>
                    {applicant.sequenceNo ? `${applicant.sequenceNo} | ` : ""}
                    {applicant.name}
                  </b>
                  <small>{applicant.address || "Alamat belum dilengkapi"}</small>
                </div>
                <button
                  title="Hapus"
                  onClick={() => {
                    if (window.confirm(`Hapus ${applicant.name} dari daftar?`))
                      setApplicants((p) => p.filter((x) => x.id !== applicant.id));
                  }}
                >
                  <Icon name="trash" size={16} />
                </button>
              </div>
            ))}
            {visible.length === 0 && (
              <div className="directory-empty">Tidak ada pemohon yang sesuai pencarian.</div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

export default function App() {
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authPending, setAuthPending] = useState(false);
  const [authError, setAuthError] = useState("");
  const [linkPasswordOpen, setLinkPasswordOpen] = useState(false);
  const [page, setPage] = useState<Page>("dashboard");
  const [sidebar, setSidebar] = useState(false);
  const [editing, setEditing] = useState<Permohonan | null>(null);
  const [data, setData] = useState<Permohonan[]>([]);
  const [applicants, setApplicants] = useState<Applicant[]>([]);
  const [loadedUid, setLoadedUid] = useState<string | null>(null);
  const [databaseError, setDatabaseError] = useState("");
  const [syncError, setSyncError] = useState("");
  const [activityWriteError, setActivityWriteError] = useState("");
  const [pendingWrites, setPendingWrites] = useState(0);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [syncAttempt, setSyncAttempt] = useState(0);
  const applicationSnapshot = useRef(new Map<string, string>());
  const applicantSnapshot = useRef(new Map<string, string>());
  const writeQueue = useRef<Promise<void>>(Promise.resolve());
  const adminLoginGate = useRef(false);
  useEffect(
    () =>
      onAuthStateChanged(
        auth,
        (user) => {
          if (adminLoginGate.current) {
            setAuthLoading(false);
            return;
          }
          setAuthUser(user);
          setAuthLoading(false);
        },
        (error) => {
          console.error("Firebase auth state listener failed.", error);
          Sentry.captureException(error);
          setAuthError(getAuthErrorMessage(error));
          setAuthLoading(false);
        },
      ),
    [],
  );
  useEffect(() => {
    if (authUser && authUser.uid !== ADMIN_UID && page === "admin") {
      setPage("dashboard");
    }
  }, [authUser, page]);
  useEffect(() => {
    if (!authUser) {
      setLoadedUid(null);
      setData([]);
      setApplicants([]);
      applicationSnapshot.current = new Map();
      applicantSnapshot.current = new Map();
      return;
    }

    let active = true;
    setLoadedUid(null);
    setDatabaseError("");
    setSyncError("");

    const loadFirestoreData = async () => {
      const isAdmin = authUser.uid === ADMIN_UID;
      const applicationsReference = collection(db, "permohonan");
      const applicantsReference = collection(db, "pemohon");
      const applicationsQuery = isAdmin
        ? applicationsReference
        : query(applicationsReference, where("ownerUid", "==", authUser.uid));
      const applicantsQuery = isAdmin
        ? applicantsReference
        : query(applicantsReference, where("ownerUid", "==", authUser.uid));
      const [applicationsResult, applicantsResult] = await Promise.all([
        getDocs(applicationsQuery),
        getDocs(applicantsQuery),
      ]);
      const loadedApplications = applicationsResult.docs.map((snapshot) => {
        const value: unknown = snapshot.data();
        if (!isPermohonan(value) || typeof value.ownerUid !== "string") {
          throw new Error(`Dokumen permohonan ${snapshot.id} memiliki format yang tidak valid.`);
        }
        const application = { ...value, docId: snapshot.id };
        return {
          ...application,
          statusProsesByGroup: getStatusProsesByGroup(application),
        };
      });
      const loadedApplicants = applicantsResult.docs.map((snapshot) => {
        const value: unknown = snapshot.data();
        if (!isApplicant(value) || value.id !== snapshot.id || typeof value.ownerUid !== "string") {
          throw new Error(`Dokumen pemohon ${snapshot.id} memiliki format yang tidak valid.`);
        }
        return value;
      });

      const normalizeNameKey = (value: string) =>
        value.trim().toLocaleLowerCase("id-ID").replace(/\s+/g, " ");
      const applicantKeys = new Set(
        loadedApplicants.map(
          (applicant) =>
            `${normalizeNameKey(applicant.name)}|${normalizeNameKey(applicant.address || "")}`,
        ),
      );
      const applicantNames = new Set(
        loadedApplicants.map((applicant) => normalizeNameKey(applicant.name)).filter(Boolean),
      );
      const backfilledApplicants: Applicant[] = [];
      for (const application of loadedApplications) {
        const name = (application.pemohon || "").trim();
        if (!name) continue;
        const address = (application.alamat || "").trim();
        const nameKey = normalizeNameKey(name);
        const key = `${nameKey}|${normalizeNameKey(address)}`;
        if (applicantKeys.has(key) || applicantNames.has(nameKey)) continue;
        applicantKeys.add(key);
        applicantNames.add(nameKey);
        backfilledApplicants.push({
          id: doc(collection(db, "pemohon")).id,
          name,
          address,
          ownerUid: application.ownerUid || authUser.uid,
        });
      }
      const mergedApplicants = [...backfilledApplicants, ...loadedApplicants];

      if (!active) return;
      applicationSnapshot.current = new Map(
        loadedApplications.map((item) => [item.docId || String(item.id), JSON.stringify(item)]),
      );
      applicantSnapshot.current = new Map(
        loadedApplicants.map((item) => [item.id, JSON.stringify(item)]),
      );
      setData(loadedApplications);
      setApplicants(mergedApplicants);
      setLoadedUid(authUser.uid);
    };

    void loadFirestoreData().catch((error: unknown) => {
      console.error("Firestore data load failed.", error);
      Sentry.captureException(error);
      if (active) setDatabaseError(getFirestoreErrorMessage(error));
    });

    return () => {
      active = false;
    };
  }, [authUser, loadAttempt]);

  useEffect(() => {
    if (!authUser || loadedUid !== authUser.uid) return;

    const activityErrors: string[] = [];
    const recordActivity = async (
      activity: Omit<ActivityLog, "id" | "actorUid" | "actorEmail" | "createdAt">,
    ) => {
      try {
        await commitActivityLog(authUser, activity);
        setActivityWriteError("");
      } catch (error) {
        console.error("Activity log save failed.", error);
        Sentry.captureException(error);
        activityErrors.push(getFirestoreErrorMessage(error));
      }
    };

    const nextApplications = new Map(
      data.map((item) => [item.docId || String(item.id), JSON.stringify(item)]),
    );
    const nextApplicants = new Map(applicants.map((item) => [item.id, JSON.stringify(item)]));
    const operations: Array<() => Promise<unknown>> = [];

    for (const item of data) {
      const documentId = item.docId || String(item.id);
      if (applicationSnapshot.current.get(documentId) === JSON.stringify(item)) continue;
      const { docId: _docId, statusProses: _legacyStatusProses, ...documentData } = item;
      const action: ActivityAction = applicationSnapshot.current.has(documentId)
        ? "update"
        : "create";
      operations.push(async () => {
        if (auth.currentUser?.uid !== authUser.uid) {
          throw new Error("Sesi login berubah sebelum data sempat disimpan.");
        }
        await setDoc(doc(db, "permohonan", documentId), {
          ...documentData,
          ownerUid: item.ownerUid || authUser.uid,
        });
        applicationSnapshot.current.set(documentId, JSON.stringify(item));
        await recordActivity({
          action,
          entityType: "permohonan",
          entityId: documentId,
          entityLabel: `#${item.id} ${item.pemohon}`,
          quantity: 1,
        });
      });
    }
    for (const documentId of applicationSnapshot.current.keys()) {
      if (nextApplications.has(documentId)) continue;
      operations.push(async () => {
        if (auth.currentUser?.uid !== authUser.uid) {
          throw new Error("Sesi login berubah sebelum data sempat dihapus.");
        }
        await deleteDoc(doc(db, "permohonan", documentId));
        applicationSnapshot.current.delete(documentId);
        await recordActivity({
          action: "delete",
          entityType: "permohonan",
          entityId: documentId,
          entityLabel: `Permohonan ${documentId}`,
          quantity: 1,
        });
      });
    }
    for (const item of applicants) {
      if (applicantSnapshot.current.get(item.id) === JSON.stringify(item)) continue;
      const action: ActivityAction = applicantSnapshot.current.has(item.id) ? "update" : "create";
      operations.push(async () => {
        if (auth.currentUser?.uid !== authUser.uid) {
          throw new Error("Sesi login berubah sebelum data sempat disimpan.");
        }
        await setDoc(doc(db, "pemohon", item.id), {
          ...item,
          ownerUid: item.ownerUid || authUser.uid,
        });
        applicantSnapshot.current.set(item.id, JSON.stringify(item));
        await recordActivity({
          action,
          entityType: "pemohon",
          entityId: item.id,
          entityLabel: item.name,
          quantity: 1,
        });
      });
    }
    for (const documentId of applicantSnapshot.current.keys()) {
      if (nextApplicants.has(documentId)) continue;
      operations.push(async () => {
        if (auth.currentUser?.uid !== authUser.uid) {
          throw new Error("Sesi login berubah sebelum data sempat dihapus.");
        }
        await deleteDoc(doc(db, "pemohon", documentId));
        applicantSnapshot.current.delete(documentId);
        await recordActivity({
          action: "delete",
          entityType: "pemohon",
          entityId: documentId,
          entityLabel: `Pemohon ${documentId}`,
          quantity: 1,
        });
      });
    }

    if (operations.length === 0) return;
    setSyncError("");
    setPendingWrites((count) => count + 1);
    const queuedWrite = writeQueue.current.then(async () => {
      try {
        for (const operation of operations) {
          await operation();
        }
        applicationSnapshot.current = nextApplications;
        applicantSnapshot.current = nextApplicants;
        setSyncError("");
      } finally {
        setActivityWriteError([...new Set(activityErrors)].join(" "));
      }
    });
    writeQueue.current = queuedWrite
      .catch((error: unknown) => {
        console.error("Firestore data save failed.", error);
        Sentry.captureException(error);
        setSyncError(getFirestoreErrorMessage(error));
      })
      .finally(() => setPendingWrites((count) => Math.max(0, count - 1)));
  }, [authUser, applicants, data, loadedUid, syncAttempt]);
  const login = async () => {
    setAuthError("");
    setAuthPending(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      console.error("Google sign-in failed.", error);
      Sentry.captureException(error);
      setAuthError(getAuthErrorMessage(error));
    } finally {
      setAuthPending(false);
    }
  };
  const emailAuth = async (email: string, password: string, createAccount: boolean) => {
    setAuthError("");
    setAuthPending(true);
    try {
      if (createAccount) {
        await createUserWithEmailAndPassword(auth, email, password);
      } else {
        await signInWithEmailAndPassword(auth, email, password);
      }
    } catch (error) {
      console.error("Email/password authentication failed.", error);
      Sentry.captureException(error);
      setAuthError(getAuthErrorMessage(error));
    } finally {
      setAuthPending(false);
    }
  };
  const adminEmailAuth = async (email: string, password: string) => {
    setAuthError("");
    setAuthPending(true);
    adminLoginGate.current = true;
    try {
      const credential = await signInWithEmailAndPassword(auth, email, password);
      if (credential.user.uid !== ADMIN_UID) {
        await signOut(auth);
        throw new Error("Akun ini tidak memiliki akses Admin. Periksa email yang digunakan.");
      }
      setAuthUser(credential.user);
    } catch (error) {
      console.error("Admin email sign-in failed.", error);
      Sentry.captureException(error);
      setAuthUser(null);
      setAuthError(getAuthErrorMessage(error));
    } finally {
      adminLoginGate.current = false;
      setAuthLoading(false);
      setAuthPending(false);
    }
  };
  const resetPassword = async (email: string) => {
    setAuthError("");
    setAuthPending(true);
    try {
      await sendPasswordResetEmail(auth, email);
      return true;
    } catch (error) {
      console.error("Password reset email failed.", error);
      Sentry.captureException(error);
      setAuthError(getAuthErrorMessage(error));
      return false;
    } finally {
      setAuthPending(false);
    }
  };
  const linkPassword = async (password: string) => {
    setAuthError("");
    setAuthPending(true);
    try {
      const currentUser = auth.currentUser;
      if (!currentUser || currentUser.uid !== authUser?.uid || !currentUser.email) {
        throw new Error("Sesi Google tidak tersedia. Keluar lalu masuk kembali dengan Google.");
      }
      const credential = EmailAuthProvider.credential(currentUser.email, password);
      const result = await linkWithCredential(currentUser, credential);
      setAuthUser(result.user);
      setLinkPasswordOpen(false);
    } catch (error) {
      console.error("Linking password to Google account failed.", error);
      Sentry.captureException(error);
      setAuthError(getAuthErrorMessage(error));
    } finally {
      setAuthPending(false);
    }
  };
  const logout = async () => {
    setAuthError("");
    setAuthPending(true);
    try {
      await signOut(auth);
    } catch (error) {
      console.error("Firebase sign-out failed.", error);
      Sentry.captureException(error);
      setAuthError(getAuthErrorMessage(error));
    } finally {
      setAuthPending(false);
    }
  };
  const save = (payload: Omit<Permohonan, "id">, id?: number) => {
    if (!authUser) return;
    if (id) {
      setData((previous) =>
        previous.map((item) =>
          item.id === id
            ? {
                ...payload,
                id,
                docId: item.docId,
                ownerUid: item.ownerUid || authUser.uid,
              }
            : item,
        ),
      );
    } else {
      setData((previous) => [
        {
          ...payload,
          id: Date.now(),
          docId: doc(collection(db, "permohonan")).id,
          ownerUid: authUser.uid,
        },
        ...previous,
      ]);
    }
    setEditing(null);
    setPage("dashboard");
  };
  const importApplications = async (
    rows: ImportedPermohonan[],
    ownerUid: string,
  ) => {
    if (!authUser) {
      throw new Error("Anda harus masuk sebelum mengimpor data.");
    }
    const isAdmin = authUser.uid === ADMIN_UID;
    const targetOwnerUid = isAdmin ? ownerUid : authUser.uid;
    if (isAdmin && !ownerUid) {
      throw new Error("Pilih akun tujuan terlebih dahulu.");
    }
    if (!isAdmin && ownerUid && ownerUid !== authUser.uid) {
      throw new Error("Anda hanya dapat mengimpor data ke akun sendiri.");
    }
    if (rows.length === 0 || rows.length > 499) {
      throw new Error("Data impor tidak valid. Maksimal 499 baris per impor.");
    }

    setPendingWrites((count) => count + 1);
    const importTask = writeQueue.current.then(async () => {
      if (auth.currentUser?.uid !== authUser.uid) {
        throw new Error("Sesi login berubah sebelum data sempat disimpan.");
      }

      let nextId = data.reduce((maximum, item) => Math.max(maximum, item.id + 1), Date.now());
      const importedApplications: Array<Permohonan & { docId: string; ownerUid: string }> =
        rows.map((row) => ({
          ...row,
          statusProsesByGroup: getStatusProsesByGroup(row),
          id: nextId++,
          docId: doc(collection(db, "permohonan")).id,
          ownerUid: targetOwnerUid,
        }));

      const normalizeNameKey = (value: string) =>
        value.trim().toLocaleLowerCase("id-ID").replace(/\s+/g, " ");
      const existingApplicantKeys = new Set(
        applicants.map((applicant) =>
          `${normalizeNameKey(applicant.name)}|${normalizeNameKey(applicant.address || "")}`,
        ),
      );
      const existingApplicantNames = new Set(
        applicants.map((applicant) => normalizeNameKey(applicant.name)).filter(Boolean),
      );
      const importedApplicants: Array<Applicant & { ownerUid: string }> = [];
      const seenApplicantKeys = new Set<string>();
      for (const row of rows) {
        const name = row.pemohon.trim();
        if (!name) continue;
        const address = row.alamat.trim();
        const nameKey = normalizeNameKey(name);
        const key = `${nameKey}|${normalizeNameKey(address)}`;
        if (
          existingApplicantKeys.has(key) ||
          existingApplicantNames.has(nameKey) ||
          seenApplicantKeys.has(key)
        ) {
          continue;
        }
        seenApplicantKeys.add(key);
        existingApplicantNames.add(nameKey);
        importedApplicants.push({
          id: doc(collection(db, "pemohon")).id,
          name,
          address,
          ownerUid: targetOwnerUid,
        });
      }

      const maxApplicants = Math.max(0, 499 - importedApplications.length);
      const applicantsToSave = importedApplicants.slice(0, maxApplicants);

      const batch = writeBatch(db);
      for (const item of importedApplications) {
        const { docId, statusProses: _legacyStatusProses, ...documentData } = item;
        batch.set(doc(db, "permohonan", docId), documentData);
      }
      for (const applicant of applicantsToSave) {
        batch.set(doc(db, "pemohon", applicant.id), applicant);
      }
      addActivityLog(batch, authUser, {
        action: "import",
        entityType: "permohonan",
        entityId: targetOwnerUid,
        entityLabel: isAdmin
          ? `Impor ${importedApplications.length} permohonan ke akun tujuan`
          : `Impor ${importedApplications.length} permohonan dari Excel`,
        quantity: importedApplications.length,
      });
      await batch.commit();

      const updatedSnapshot = new Map(applicationSnapshot.current);
      for (const item of importedApplications) {
        updatedSnapshot.set(item.docId, JSON.stringify(item));
      }
      applicationSnapshot.current = updatedSnapshot;
      if (applicantsToSave.length > 0) {
        const updatedApplicantSnapshot = new Map(applicantSnapshot.current);
        for (const applicant of applicantsToSave) {
          updatedApplicantSnapshot.set(applicant.id, JSON.stringify(applicant));
        }
        applicantSnapshot.current = updatedApplicantSnapshot;
        setApplicants((current) => [...applicantsToSave, ...current]);
      }
      setData((current) => [...importedApplications, ...current]);
      setSyncError("");
      setActivityWriteError("");
    });
    writeQueue.current = importTask
      .catch((error: unknown) => {
        console.error("Bulk application import failed.", error);
        Sentry.captureException(error);
        setSyncError(getFirestoreErrorMessage(error));
      })
      .finally(() => setPendingWrites((count) => Math.max(0, count - 1)));
    await importTask;
  };
  if (authLoading) {
    return (
      <main className="login-page" aria-live="polite">
        <section className="login-panel">
          <p className="muted">Memeriksa status login...</p>
        </section>
      </main>
    );
  }
  if (!authUser) {
    return (
      <Login
        onLogin={login}
        onEmailAuth={emailAuth}
        onAdminEmailAuth={adminEmailAuth}
        onPasswordReset={resetPassword}
        isLoading={authPending}
        loginError={authError}
      />
    );
  }
  if (loadedUid !== authUser.uid) {
    return (
      <AuthenticatedNotice
        user={authUser}
        onLogout={logout}
        loginError={authError}
        databaseLoading={!databaseError}
        databaseError={databaseError}
        onRetry={() => setLoadAttempt((attempt) => attempt + 1)}
      />
    );
  }

  return (
    <div className="app-shell">
      <Sidebar
        page={page}
        setPage={(p) => {
          setEditing(null);
          setPage(p);
        }}
        user={authUser}
        logout={logout}
        open={sidebar}
        setOpen={setSidebar}
        onPasswordSetup={() => {
          setAuthError("");
          setLinkPasswordOpen(true);
        }}
      />
      <main className="main-area">
        {syncError && (
          <div className="login-error" role="alert">
            {syncError}
            <button
              className="secondary-btn"
              type="button"
              onClick={() => setSyncAttempt((attempt) => attempt + 1)}
            >
              Coba simpan lagi
            </button>
          </div>
        )}
        {activityWriteError && (
          <div className="login-error" role="alert">
            Perubahan data tersimpan, tetapi riwayat aktivitas gagal dicatat. Pastikan aturan
            Firestore terbaru sudah dipublikasikan. {activityWriteError}
          </div>
        )}
        {pendingWrites > 0 && (
          <p className="muted" role="status">
            Menyimpan perubahan ke Firestore...
          </p>
        )}
        <Topbar page={page} setOpen={setSidebar} user={authUser} />
        {page === "dashboard" && (
          <Dashboard
            data={data}
            setData={setData}
            onAdd={() => {
              setEditing(null);
              setPage("input");
            }}
            onEdit={(p) => {
              setEditing(p);
              setPage("input");
            }}
            onImportApplications={(rows) => importApplications(rows, authUser.uid)}
            ownerUid={authUser.uid}
          />
        )}
        {page === "input" && (
          <ApplicationForm
            applicants={applicants}
            setApplicants={setApplicants}
            initial={editing}
            onSave={save}
            onCancel={() => {
              setEditing(null);
              setPage("dashboard");
            }}
          />
        )}
        {page === "pemohon" && <Applicants applicants={applicants} setApplicants={setApplicants} />}
        {page === "admin" && authUser.uid === ADMIN_UID && (
          <AdminPanel
            data={data}
            applicants={applicants}
            onNavigate={setPage}
            onEdit={(application) => {
              setEditing(application);
              setPage("input");
            }}
          />
        )}
      </main>
      {linkPasswordOpen && (
        <LinkPasswordDialog
          user={authUser}
          isLoading={authPending}
          error={authError}
          onLink={linkPassword}
          onClose={() => setLinkPasswordOpen(false)}
        />
      )}
    </div>
  );
}
