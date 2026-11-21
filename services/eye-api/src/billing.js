import { createHash } from "node:crypto";
import { COMMENT_KIND } from "../../../packages/eye-contracts/src/index.js";
import { groupRps } from "../../../packages/eye-core/src/index.js";

// 会計連携。確定済みカルテから「実施したこと・出したもの」だけを拾い、レセコンへ渡す CSV と連絡票を作る。
// 点数の計算や算定の判断はしない（レセコン側で行う）。

const VISIT_TYPE = { initial: "初診", revisit: "再診" };
const EYE = { od: "右", os: "左", ou: "両" };
const SEX = { male: "男", female: "女", other: "他", unknown: "" };
const OPTICAL = { glasses: "眼鏡処方箋", contact: "コンタクトレンズ指示書" };
const DOCUMENT = { referral: "診療情報提供書", reply: "返書", certificate: "診断書", other: "文書" };

export const BILLING_CSV_COLUMNS = Object.freeze([
  "診療日", "患者番号", "氏名", "フリガナ", "生年月日", "性別", "初再診", "区分", "コード", "名称", "眼",
  "数量", "単位", "日数", "院内外", "用法", "備考", "カルテID", "カルテ版"
]);

export function buildBillingEncounter(encounter, documents = []) {
  const content = encounter.content || {};
  const items = [];
  // Rp（まとまり）ごとに並べる。コメント行は「処方箋・レセプトに載せる」（scope free）もので、同じ Rp に渡す行があるときだけ、
  // その Rp の行のあとに「コメント」として載せる。コードはマスターのコードがあればそれを使う。
  for (const group of groupRps(content.orders || [])) {
    const performed = group.items.filter(({ row }) => row.status === "performed");
    for (const { row: order } of performed) {
      items.push({ category: order.kind === "procedure" ? "処置" : "検査", code: order.procedureCode || order.code, name: order.name, eye: order.eye, quantity: 1, unit: "回", days: null, route: "", usage: "", note: order.note || "" });
    }
    if (performed.length) items.push(...commentItems(group));
  }
  for (const group of groupRps(content.prescriptions || [])) {
    const issued = group.items.filter(({ row }) => row.name && row.issued !== false);
    for (const { row: item } of issued) {
      const category = item.kind === "injection" ? "注射" : "処方";
      items.push({ category, code: item.drugCode || item.presetId || "", name: item.name, eye: item.eye, quantity: item.quantity, unit: item.unit || "", days: item.days, route: item.kind === "injection" ? "" : item.route === "inside" ? "院内" : "院外", usage: [item.timesPerDay ? `1日${item.timesPerDay}回` : "", item.usage].filter(Boolean).join(" "), note: item.note || "" });
    }
    if (issued.length) items.push(...commentItems(group));
  }
  if (content.optical?.issue && content.optical.type) {
    items.push({ category: "文書", code: `optical_${content.optical.type}`, name: OPTICAL[content.optical.type], eye: "ou", quantity: 1, unit: "通", days: null, route: "", usage: "", note: "" });
  }
  for (const document of documents) {
    items.push({ category: "文書", code: `document_${document.type}`, name: DOCUMENT[document.type] || document.title, eye: "", quantity: 1, unit: "通", days: null, route: "", usage: "", note: document.recipient?.institution ? `宛先 ${document.recipient.institution}` : "" });
  }
  return {
    encounterId: encounter.encounterId,
    encounterDate: encounter.encounterDate,
    visitType: encounter.visitType,
    version: encounter.versionCount,
    patient: encounter.patientSnapshot,
    diagnoses: content.diagnoses || [],
    items,
    fingerprint: fingerprintOf(encounter, items),
    itemsFingerprint: itemsFingerprintOf(encounter, items),
    finalizedAt: encounter.finalizedAt || null,
    finalizedBy: encounter.finalizedBy ? { displayName: encounter.finalizedBy.displayName || "" } : null
  };
}

function commentItems(group) {
  return group.comments
    .map(({ row }) => row)
    .filter((row) => row.kind === COMMENT_KIND && row.scope !== "chart" && String(row.text || "").trim())
    .map((row) => ({ category: "コメント", code: "", name: row.text, eye: "", quantity: null, unit: "", days: null, route: "", usage: "", note: "" }));
}

// 連携した回に何を渡したかの写し。差分の表示と、その回の CSV の取り直しに使う。
// Firestore に保存するため undefined は null にそろえ、配列の中に配列を入れない。
export function handoffSnapshotOf(encounter) {
  const patient = encounter.patient || {};
  return {
    encounterId: encounter.encounterId,
    version: encounter.version,
    fingerprint: encounter.fingerprint,
    itemsFingerprint: encounter.itemsFingerprint,
    encounterDate: encounter.encounterDate,
    visitType: encounter.visitType || "",
    patient: {
      primaryPatientNumber: patient.primaryPatientNumber || "",
      displayName: patient.displayName || "",
      displayNameKana: patient.displayNameKana || "",
      birthDate: patient.birthDate || "",
      sex: patient.sex || ""
    },
    items: normalizedItems(encounter.items),
    // 疑いは状態とは別のフラグになったが、写しは従来どおり status "suspected" で残す（差分の表示が同じ形で読めるように）。
    diagnoses: (encounter.diagnoses || []).map((item) => ({ name: item.name || "", eye: item.eye || "", status: item.suspected && item.status !== "resolved" ? "suspected" : item.status || "" }))
  };
}

export function billingCsv(encounters) {
  const rows = [BILLING_CSV_COLUMNS];
  for (const encounter of encounters) {
    const patient = encounter.patient || {};
    const base = [encounter.encounterDate, patient.primaryPatientNumber || "", patient.displayName || "", patient.displayNameKana || "", patient.birthDate || "", SEX[patient.sex] || "", VISIT_TYPE[encounter.visitType] || ""];
    const items = encounter.items.length ? encounter.items : [{ category: "受診", code: "", name: VISIT_TYPE[encounter.visitType] || "受診", eye: "", quantity: null, unit: "", days: null, route: "", usage: "", note: "" }];
    for (const item of items) {
      rows.push([...base, item.category, item.code, item.name, EYE[item.eye] || "", item.quantity ?? "", item.unit, item.days ?? "", item.route, item.usage, item.note, encounter.encounterId, `v${encounter.version}`]);
    }
  }
  return `﻿${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

// この連携でこのカルテを取り消したか（「連携を取り消す」）。取り消した回は、状態と差分の比較に使わない。
export function isHandoffCancelled(handoff, encounterId) {
  return (handoff.cancellations || []).some((item) => item.encounterId === encounterId);
}

// このカルテの最後の連携（取り消した回は除く）。
export function latestHandoffOf(encounterId, handoffs) {
  return handoffs
    .filter((handoff) => handoff.encounters.some((item) => item.encounterId === encounterId) && !isHandoffCancelled(handoff, encounterId))
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))[0] || null;
}

export function handoffStatus(encounter, handoffs) {
  const latest = latestHandoffOf(encounter.encounterId, handoffs);
  if (!latest) return { state: "pending" };
  const entry = latest.encounters.find((item) => item.encounterId === encounter.encounterId);
  // 品目だけの指紋を持つ記録はそれで比べる（所見だけの修正では再連携にしない）。持たない古い記録は版を含む指紋のまま比べる。
  const same = entry.itemsFingerprint
    ? entry.itemsFingerprint === encounter.itemsFingerprint
    : entry.fingerprint === encounter.fingerprint;
  const status = {
    state: same ? "handed_off" : "changed",
    handoffId: latest.handoffId,
    version: entry.version,
    at: latest.createdAt,
    by: latest.createdBy
  };
  if (!same) {
    // 前回の品目の写しがない（この機能より前の連携）ときは null。画面はその旨を出す。
    status.previousItems = Array.isArray(entry.items) ? entry.items : null;
    status.previousDiagnoses = Array.isArray(entry.diagnoses) ? entry.diagnoses : null;
  }
  return status;
}

// 連携の記録を一覧に返すときの形。品目の写しは重いので外し、誰の分かだけを残す。
export function handoffListItem(handoff) {
  return {
    ...handoff,
    encounters: handoff.encounters.map(({ items, diagnoses, ...entry }) => entry),
    hasSnapshot: handoff.encounters.every((entry) => Array.isArray(entry.items) && entry.patient)
  };
}

// 連携を止める理由。レセコンで突き合わせる患者番号がない、処方・注射の数量が空（CSV に空のまま出る）。
// fix はどこで直すか（patient: 患者情報、chart: カルテ）。
export function handoffBlockers(encounter) {
  const blockers = [];
  if (!String(encounter.patient?.primaryPatientNumber || "").trim()) {
    blockers.push({ code: "patient_number_missing", fix: "patient", message: "患者番号が入っていません。患者情報で患者番号を入れてください。" });
  }
  const empty = (encounter.items || []).filter((item) => (item.category === "処方" || item.category === "注射") && (item.quantity === null || item.quantity === undefined || String(item.quantity).trim() === ""));
  if (empty.length) {
    blockers.push({ code: "quantity_missing", fix: "chart", message: `数量が空です（${empty.map((item) => item.name).join("、")}）。カルテで数量を入れて確定し直してください。` });
  }
  return blockers;
}

// 止める理由を 1 つの文にする（API のエラー）。
export function handoffBlockedMessage(encounters) {
  const lines = encounters
    .map((encounter) => ({ encounter, blockers: handoffBlockers(encounter) }))
    .filter((entry) => entry.blockers.length)
    .map(({ encounter, blockers }) => `${encounter.patient?.displayName || "（氏名なし）"}さん: ${blockers.map((item) => item.message).join(" ")}`);
  return lines.length ? `連携できません。${lines.join(" ")}` : "";
}

// 同じ日の同じ患者のカルテが 2 枚以上あるとき、作った順に何枚目か。encounterId → { index, total }
export function sameDaySheets(encounters) {
  const byPatient = new Map();
  for (const encounter of encounters) {
    const key = `${encounter.patientId}|${encounter.encounterDate}`;
    byPatient.set(key, [...(byPatient.get(key) || []), encounter]);
  }
  const sheets = new Map();
  for (const list of byPatient.values()) {
    if (list.length < 2) continue;
    list.sort((left, right) => String(left.createdAt || "").localeCompare(String(right.createdAt || "")) || String(left.encounterId).localeCompare(String(right.encounterId)));
    list.forEach((encounter, index) => sheets.set(encounter.encounterId, { index: index + 1, total: list.length }));
  }
  return sheets;
}

// 連携の CSV のファイル名。1 人分は「受付番号・患者番号・版」、再連携は「再」を付ける。まとめては人数。
// 例: eye-billing-2026-11-21-受付12-患者000123-v3-再.csv
export function billingFileName({ date, entries, again = false, handoffId = "" }) {
  const parts = [`eye-billing-${date}`];
  if (entries.length === 1) {
    const [entry] = entries;
    if (entry.queueNumber) parts.push(`受付${entry.queueNumber}`);
    if (entry.patientNumber) parts.push(`患者${String(entry.patientNumber).replace(/[\\/:*?"<>|\s]/gu, "")}`);
    parts.push(`v${entry.version}`);
  } else {
    parts.push(`まとめ${entries.length}人`, String(handoffId).slice(-6));
  }
  if (again) parts.push("再");
  return `${parts.filter(Boolean).join("-")}.csv`;
}

// ダウンロードの見出し。日本語の名前は filename* で渡し、古いブラウザ向けに英数字だけの名前も付ける。
export function csvDisposition(fileName, fallback) {
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

// 連携した内容の指紋。カルテが修正されて実施内容が変わったら「再連携が必要」と分かるようにする。
function fingerprintOf(encounter, items) {
  return createHash("sha256").update(JSON.stringify([encounter.encounterId, encounter.versionCount, encounter.visitType, items])).digest("hex").slice(0, 32);
}

// 実施内容だけの指紋（版は含めない）。品目の正規化は連携時の写しと同じにする。
function itemsFingerprintOf(encounter, items) {
  return createHash("sha256").update(JSON.stringify([encounter.encounterId, encounter.visitType || "", normalizedItems(items)])).digest("hex").slice(0, 32);
}

const ITEM_FIELDS = ["category", "code", "name", "eye", "quantity", "unit", "days", "route", "usage", "note"];

function normalizedItems(items = []) {
  return items.map((item) => Object.fromEntries(ITEM_FIELDS.map((key) => [key, item[key] ?? null])));
}

function csvCell(value) {
  const text = String(value ?? "");
  // 先頭が数式記号のセルは Excel で式として解釈されないよう、先頭に ' を付ける。
  const safe = /^[=+\-@\t\r]/u.test(text) && !/^-?\d+(\.\d+)?$/u.test(text) ? `'${text}` : text;
  return /[",\r\n]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
}
