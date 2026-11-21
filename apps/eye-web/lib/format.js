import { APPOINTMENT_STATUS_LABELS as CONTRACT_APPOINTMENT_STATUS_LABELS, formatBirthDateJp, formatEraDate } from "@halunasu/eye-contracts";
import { displayDrugName } from "./drug-name.js";

export const EYE_LABELS = { od: "右眼", os: "左眼", ou: "両眼" };
export const EYE_SHORT = { od: "R", os: "L", ou: "両" };
export const SEX_LABELS = { male: "男", female: "女", other: "他", unknown: "不明" };
export const VISIT_TYPE_LABELS = { initial: "初診", revisit: "再診" };
export const PRESCRIPTION_KIND_LABELS = {
  eye_drop: "点眼",
  eye_ointment: "眼軟膏",
  oral: "内服",
  injection: "注射",
  other: "その他"
};
export const IOP_METHOD_LABELS = { nct: "NCT", goldmann: "GAT", icare: "iCare", other: "その他" };
export const DIAGNOSIS_STATUS_LABELS = { active: "", suspected: "疑い", resolved: "治癒" };

export function ageOn(birthDate, onDate = todayIso()) {
  if (!birthDate) return null;
  const [by, bm, bd] = birthDate.split("-").map(Number);
  const [ty, tm, td] = onDate.split("-").map(Number);
  let age = ty - by;
  if (tm < bm || (tm === bm && td < bd)) age -= 1;
  return age;
}

export function todayIso() {
  return new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
}

export function formatDate(iso) {
  if (!iso) return "";
  const [year, month, day] = iso.slice(0, 10).split("-");
  return `${year}/${month}/${day}`;
}

// 画面の日付は formatDate（2026/11/21）にそろえる。紙（紹介状など）は和暦の formatEraDate（令和8年11月21日）。
export { formatEraDate };

// 幅の狭いところ（サムネイル・グラフの目盛り）: 今年は「11/21」、それ以外は「2025/11/21」（年を2桁にしない）。
export function formatDateCompact(iso, today = todayIso()) {
  if (!iso) return "";
  return iso.slice(0, 4) === today.slice(0, 4) ? formatDate(iso).slice(5) : formatDate(iso);
}

// 日付の欄の入力を読む。2026/11/21・2026-11-21・2026.11.21・20261121・2026年11月21日、年を省いた 11/21・1121（今年）。
// 戻り値は YYYY-MM-DD。読めなければ ""。数字は全角でもよい。
export function parseDateInput(value, today = todayIso()) {
  const text = String(value ?? "").normalize("NFKC").trim().replace(/\s+/gu, "");
  if (!text) return "";
  let match = /^(\d{4})(\d{2})(\d{2})$/u.exec(text) || /^(\d{4})[/.\-年](\d{1,2})[/.\-月](\d{1,2})日?$/u.exec(text);
  let parts = match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  if (!parts) {
    match = /^(\d{2})(\d{2})$/u.exec(text) || /^(\d{1,2})[/.\-月](\d{1,2})日?$/u.exec(text);
    if (match) parts = [Number(today.slice(0, 4)), Number(match[1]), Number(match[2])];
  }
  if (!parts) return "";
  const [year, month, day] = parts;
  if (year < 1868 || year > 2200 || month < 1 || month > 12 || day < 1) return "";
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1) return "";
  return date.toISOString().slice(0, 10);
}

export function formatDateTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return date.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function addDays(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function formatRefraction(value = {}) {
  const parts = [];
  if (Number.isFinite(value.sphere)) parts.push(`S${signed(value.sphere)}`);
  if (Number.isFinite(value.cylinder)) parts.push(`C${signed(value.cylinder)}`);
  if (Number.isFinite(value.axis)) parts.push(`Ax${value.axis}°`);
  return parts.join(" ");
}

// onDate を渡すとその日の年齢（受診日・発行日の年齢）にする。省略すると今日の年齢。
export function patientLine(patient = {}, onDate = undefined) {
  const age = ageOn(patient.birthDate, onDate || undefined);
  return [
    patient.primaryPatientNumber ? `患者番号 ${patient.primaryPatientNumber}` : "",
    age === null ? "" : `${age}歳`,
    SEX_LABELS[patient.sex] || ""
  ].filter(Boolean).join(" ・ ");
}

// 本人確認用の 1 行: 生年月日（和暦）・年齢・性別。例「S25.3.4 76歳 女」
export function patientBirthLine(patient = {}) {
  const age = ageOn(patient.birthDate);
  return [
    patient.birthDate ? formatBirthDateJp(patient.birthDate) || formatDate(patient.birthDate) : "生年月日なし",
    age === null ? "" : `${age}歳`,
    patient.sex && patient.sex !== "unknown" ? SEX_LABELS[patient.sex] || "" : ""
  ].filter(Boolean).join(" ");
}

export function diagnosisText(diagnosis = {}) {
  // 疑いは status とは別のフラグ（古いデータは status "suspected"）
  const status = diagnosis.suspected === true && diagnosis.status !== "resolved" ? "疑い" : DIAGNOSIS_STATUS_LABELS[diagnosis.status];
  return `${EYE_LABELS[diagnosis.eye] || ""} ${diagnosis.name}${status ? `（${status}）` : ""}`.trim();
}

export function prescriptionText(item = {}) {
  if (item.kind === "comment") return `※${item.text || ""}`;
  const details = [
    item.route === "inside" && item.kind !== "injection" ? "院内" : "",
    item.eye ? EYE_LABELS[item.eye] : "",
    item.timesPerDay ? `1日${item.timesPerDay}回` : "",
    item.usage || "",
    item.issued === false ? "今回処方なし" : item.quantity ? `${item.quantity}${item.unit || ""}` : "",
    // 注射の days は「回数」
    item.issued !== false && item.days ? (item.kind === "injection" ? `${item.days}回` : `${item.days}日分`) : ""
  ].filter(Boolean);
  // 薬剤名は表示だけ半角にそろえる（公的マスターの全角の数字・％）
  const name = displayDrugName(item.name);
  return details.length ? `${name}（${details.join(" ")}）` : name;
}

export const VA_CORRECTION_TYPE_LABELS = { glasses: "眼鏡", contact: "CL", pinhole: "ピンホール", trial: "試験枠" };

// 視力を眼科の慣習の1行にまとめる: 裸眼(矯正×S-1.00D=C-0.50D Ax180°)。値がなければ空文字。
export function formatVisualAcuityLine(value = {}) {
  const correction = value.correction || {};
  const lens = [
    Number.isFinite(correction.sphere) ? `S${signed(correction.sphere)}D` : "",
    Number.isFinite(correction.cylinder) ? `C${signed(correction.cylinder)}D` : ""
  ].filter(Boolean).join("=");
  const axis = Number.isFinite(correction.axis) ? ` Ax${correction.axis}°` : "";
  const lensText = lens || axis ? `${lens}${axis}`.trim() : "";
  const corrected = value.vaCorrected || "";
  if (!value.vaUncorrected && !corrected && !lensText) return "";
  const inner = corrected || lensText ? `（${corrected}${lensText ? `×${lensText}` : ""}）` : "";
  const type = VA_CORRECTION_TYPE_LABELS[value.vaCorrectionType] ? ` ${VA_CORRECTION_TYPE_LABELS[value.vaCorrectionType]}` : "";
  return `${value.vaUncorrected || "—"}${inner}${inner ? type : ""}`;
}

// 屈折値（S・C）の表示。機器の印字と同じく符号付き・小数2桁（-1 → -1.00、0.5 → +0.50）。保存値は数値のまま。
export function formatDiopter(value) {
  if (!Number.isFinite(value)) return "";
  return value === 0 ? "0.00" : signed(value);
}

// 日付を「11/03(火)」の形で出す。
export function formatShortDate(iso) {
  if (!iso) return "";
  const [, month, day] = iso.slice(0, 10).split("-");
  const weekday = "日月火水木金土"[new Date(`${iso.slice(0, 10)}T00:00:00Z`).getUTCDay()];
  return `${month}/${day}(${weekday})`;
}

function signed(value) {
  const fixed = Number(value).toFixed(2);
  return value > 0 ? `+${fixed}` : fixed;
}

export const APPOINTMENT_PURPOSE_LABELS = {
  revisit: "再診",
  initial: "初診",
  exam: "検査",
  injection: "注射",
  postop: "術後",
  contact_lens: "コンタクト",
  other: "その他"
};
// 受付の状態の表示名はデジカルに合わせた契約側の名前を使う（予約済・受付中・診察待…・再計待・不在・取消）
export const APPOINTMENT_STATUS_LABELS = CONTRACT_APPOINTMENT_STATUS_LABELS;

export function minutesSince(iso, now = Date.now()) {
  if (!iso) return null;
  return Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
}

export const COMMON_USAGES = ["就寝前", "朝", "朝・夕", "1日3回 朝昼夕", "1日4回 毎食後・就寝前", "疼痛時", "かゆい時", "起床時"];
// 定型文の差し込み先。並びは S → O → A → P → その他（設定とカルテの「セット」で同じ順に出す）。
export const PHRASE_TARGET_LABELS = {
  findingsText: "主訴・所見（自由記載）",
  chiefComplaint: "主訴",
  history: "現病歴・経過",
  "findings.anterior": "所見：前眼部",
  "findings.lens": "所見：中間透光体",
  "findings.fundus": "所見：眼底",
  "findings.other": "所見：その他",
  "findings.general": "所見：両眼・全体",
  assessment: "評価",
  plan: "方針",
  "counselling.note": "説明・同意のメモ",
  staffNote: "スタッフメモ"
};
// 差し込み先の SOAP の区分（目印の表示用。空はスタッフメモなど区分なし）
export const PHRASE_TARGET_SOAP = {
  // 主訴・所見の自由記載は S〜P のどれも書くので区分なし（定型文ごとの区分か本文の頭「S)」で分ける。lib/chart-soap.js）
  findingsText: "",
  chiefComplaint: "S",
  history: "S",
  "findings.anterior": "O",
  "findings.lens": "O",
  "findings.fundus": "O",
  "findings.other": "O",
  "findings.general": "O",
  assessment: "A",
  plan: "P",
  "counselling.note": "P",
  staffNote: ""
};
export const SOAP_LABELS = { S: "S 主観（主訴・経過）", O: "O 客観（検査・所見）", A: "A 評価（病名・評価）", P: "P 計画（方針・処方・次回）", "": "その他" };

// 定型文の差し込み先の欄（"findings.general" → ["findings", "general"]）
export function phraseTargetPath(target) {
  return String(target || "").split(".");
}

export function downloadJson(data, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
