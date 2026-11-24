import { APPOINTMENT_ARRIVED_STATUSES, APPOINTMENT_STATUS_LABELS } from "../../../packages/eye-contracts/src/index.js";
import { buildBillingEncounter, handoffBlockers, latestHandoffOf } from "./billing.js";

// 経営データの集計（デジカルの「経営データ集計」と「月別受付回数」にあたる）。期間（日本時間の日付・両端を含む・366 日まで）の
// 予約・受付から、日ごと・月ごとの件数と、受診の一覧を作る。金額（点数・負担金）はレセコンで扱うので含めない。
// 運営の数字（metrics）: 実患者数、予約の来院・取消・不在、受付から診察開始までの待ち時間（中央値）、曜日・時間帯別、医師別。
// 待ち時間は受付時刻（checkedInAt）と、状態の記録（statusHistory）で最初に診察中になった時刻の差。どちらかがない受付は除き、除いた件数を返す。

export const REPORT_MAX_DAYS = 366;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const PURPOSE_LABELS = { revisit: "再診", initial: "初診", exam: "検査", injection: "注射", postop: "術後", contact_lens: "コンタクト", other: "その他" };
const ARRIVED = new Set(APPOINTMENT_ARRIVED_STATUSES);
const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"];

export function validateReportRange(params) {
  const from = String(params.get("from") || "");
  const to = String(params.get("to") || "");
  for (const [field, value] of [["from", from], ["to", to]]) {
    if (!DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) throw validationError(`${field} must be YYYY-MM-DD`, field);
  }
  if (to < from) throw validationError("終わりの日は始まりの日以降にしてください。", "to");
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (days > REPORT_MAX_DAYS) throw validationError(`期間は${REPORT_MAX_DAYS}日までです。`, "to");
  return { from, to, days, includeMemo: params.get("includeMemo") === "1" };
}

export function buildVisitReport(appointments, { from, to, includeMemo }) {
  const days = new Map();
  for (let time = Date.parse(`${from}T00:00:00Z`); time <= Date.parse(`${to}T00:00:00Z`); time += 86400000) {
    const date = new Date(time).toISOString().slice(0, 10);
    days.set(date, { date, weekday: new Date(time).getUTCDay(), booked: 0, arrived: 0, initial: 0, revisit: 0, walkIn: 0, cancelled: 0, absent: 0, bookedArrived: 0, waitMedianMinutes: null, waitCount: 0, waitExcluded: 0 });
  }
  const visits = [];
  const waits = new Map(); // 日付 → 待ち時間（分）の配列
  const patients = new Set();
  const monthPatients = new Map();
  const weekdays = WEEKDAY_LABELS.map((label, weekday) => ({ weekday, label, arrived: 0 }));
  const hours = new Map();
  let unknownHour = 0;
  const doctors = new Map();
  for (const item of appointments) {
    const day = days.get(item.date);
    if (!day) continue;
    const status = item.status === "no_show" ? "absent" : item.status;
    if (!item.walkIn) day.booked += 1;
    if (status === "cancelled") day.cancelled += 1;
    if (status === "absent") day.absent += 1;
    if (!ARRIVED.has(status)) continue;
    day.arrived += 1;
    if (item.walkIn) day.walkIn += 1;
    else day.bookedArrived += 1;
    if (item.purpose === "initial") day.initial += 1;
    else day.revisit += 1;
    // 実患者数。患者の登録がない受付（氏名だけ）は氏名で数える
    const patientKey = item.patientId ? `id:${item.patientId}` : `name:${item.patientSnapshot?.displayName || item.patientName || item.appointmentId || ""}`;
    patients.add(patientKey);
    const month = item.date.slice(0, 7);
    if (!monthPatients.has(month)) monthPatients.set(month, new Set());
    monthPatients.get(month).add(patientKey);
    weekdays[day.weekday].arrived += 1;
    const hour = japanHour(item.checkedInAt);
    if (hour === null) unknownHour += 1;
    else hours.set(hour, (hours.get(hour) || 0) + 1);
    const consultStartedAt = consultStartOf(item);
    const wait = waitMinutes(item.checkedInAt, consultStartedAt);
    if (wait === null) day.waitExcluded += 1;
    else waits.set(item.date, [...(waits.get(item.date) || []), wait]);
    // 医師別は受付の担当医（doctorMemberId）で数える。空は「未設定」
    const doctorId = item.doctorMemberId || "";
    const doctor = doctors.get(doctorId) || { doctorMemberId: doctorId, arrived: 0, initial: 0, revisit: 0, waits: [], waitExcluded: 0 };
    doctor.arrived += 1;
    if (item.purpose === "initial") doctor.initial += 1;
    else doctor.revisit += 1;
    if (wait === null) doctor.waitExcluded += 1;
    else doctor.waits.push(wait);
    doctors.set(doctorId, doctor);
    visits.push({
      date: item.date,
      queueNumber: item.queueNumber ?? "",
      time: item.time || "",
      checkedInAt: item.checkedInAt || "",
      patientId: item.patientId || "",
      patientNumber: item.patientSnapshot?.primaryPatientNumber || "",
      patientName: item.patientSnapshot?.displayName || item.patientName || "",
      purpose: PURPOSE_LABELS[item.purpose] || item.purpose || "",
      walkIn: Boolean(item.walkIn),
      status: APPOINTMENT_STATUS_LABELS[status] || status,
      department: item.department || "",
      doctorMemberId: item.doctorMemberId || "",
      consultStartedAt,
      waitMinutes: wait,
      ...(includeMemo ? { receptionMemo: item.receptionMemo ?? item.note ?? "" } : {})
    });
  }
  const dayRows = [...days.values()];
  for (const day of dayRows) {
    const list = waits.get(day.date) || [];
    day.waitCount = list.length;
    day.waitMedianMinutes = median(list);
  }
  const months = new Map();
  const monthWaits = new Map();
  for (const day of dayRows) {
    const month = day.date.slice(0, 7);
    const current = months.get(month) || { month, arrived: 0, initial: 0, revisit: 0, cancelled: 0, absent: 0, openDays: 0, uniquePatients: 0, booked: 0, bookedArrived: 0, waitMedianMinutes: null, waitCount: 0, waitExcluded: 0 };
    current.arrived += day.arrived;
    current.initial += day.initial;
    current.revisit += day.revisit;
    current.cancelled += day.cancelled;
    current.absent += day.absent;
    current.booked += day.booked;
    current.bookedArrived += day.bookedArrived;
    current.waitExcluded += day.waitExcluded;
    if (day.arrived > 0) current.openDays += 1;
    monthWaits.set(month, [...(monthWaits.get(month) || []), ...(waits.get(day.date) || [])]);
    months.set(month, current);
  }
  for (const current of months.values()) {
    const list = monthWaits.get(current.month) || [];
    current.uniquePatients = monthPatients.get(current.month)?.size || 0;
    current.waitCount = list.length;
    current.waitMedianMinutes = median(list);
  }
  const totals = dayRows.reduce((sum, day) => {
    for (const key of ["booked", "arrived", "initial", "revisit", "walkIn", "cancelled", "absent"]) sum[key] += day[key];
    return sum;
  }, { booked: 0, arrived: 0, initial: 0, revisit: 0, walkIn: 0, cancelled: 0, absent: 0 });
  const allWaits = [...waits.values()].flat();
  const metrics = {
    uniquePatients: patients.size,
    // 予約（予約なし来院を除く）のうち来院・取消・不在。率の分母は予約の件数（booked）
    booked: totals.booked,
    bookedArrived: dayRows.reduce((sum, day) => sum + day.bookedArrived, 0),
    cancelled: totals.cancelled,
    absent: totals.absent,
    wait: { medianMinutes: median(allWaits), count: allWaits.length, excluded: dayRows.reduce((sum, day) => sum + day.waitExcluded, 0) },
    weekdays,
    // 受付時刻（日本時間）の時ごと。受付時刻のない受付は unknownHour に数える
    hours: [...hours].sort((left, right) => left[0] - right[0]).map(([hour, arrived]) => ({ hour, arrived })),
    unknownHour,
    doctors: [...doctors.values()]
      .map(({ waits: list, ...doctor }) => ({ ...doctor, waitMedianMinutes: median(list), waitCount: list.length }))
      .sort((left, right) => right.arrived - left.arrived || left.doctorMemberId.localeCompare(right.doctorMemberId))
  };
  visits.sort((left, right) => left.date.localeCompare(right.date) || String(left.queueNumber).padStart(6, "0").localeCompare(String(right.queueNumber).padStart(6, "0")) || left.time.localeCompare(right.time));
  return { range: { from, to }, totals, metrics, days: dayRows, months: [...months.values()], visits };
}

// 最初に「診察中」になった時刻（受付時刻より前の記録は使わない）。記録がなければ空。
export function consultStartOf(appointment) {
  const checkedIn = Date.parse(appointment.checkedInAt || "");
  if (Number.isNaN(checkedIn)) return "";
  const entry = (appointment.statusHistory || []).find((item) => item.status === "in_consult" && Date.parse(item.at || "") >= checkedIn);
  return entry?.at || "";
}

function waitMinutes(checkedInAt, consultStartedAt) {
  const start = Date.parse(checkedInAt || "");
  const end = Date.parse(consultStartedAt || "");
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return Math.round((end - start) / 6000) / 10;
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return Math.round(value * 10) / 10;
}

function japanHour(iso) {
  const time = Date.parse(iso || "");
  if (Number.isNaN(time)) return null;
  return new Date(time + 9 * 3600000).getUTCHours();
}

// 会計連携の残り（期間の確定済みカルテのうち、まだ連携していないもの）。会計連携の画面と同じ決め方:
// - 未送信: 取り消していない連携の記録がない（pending）、または連携のあとで品目が変わった（changed: 再連携が要る）
// - 連携できない: 未送信のうち、患者番号がない・処方の数量が空で連携が止まるもの（会計連携の画面で連携できない行）
// 品目の比較は連携のときの写し（items）で行う。その日に発行した文書の品目は比べない（文書まで読むと期間全体で重くなるため）。
export function summarizeBillingBacklog(encounters, handoffs, currentPatients = new Map()) {
  const byDate = new Map();
  const handoffsByDate = new Map();
  for (const handoff of handoffs) handoffsByDate.set(handoff.date, [...(handoffsByDate.get(handoff.date) || []), handoff]);
  const totals = { finalized: 0, drafts: 0, unsent: 0, changed: 0, blocked: 0 };
  for (const encounter of encounters) {
    const date = encounter.encounterDate;
    const row = byDate.get(date) || { date, finalized: 0, drafts: 0, unsent: 0, changed: 0, blocked: 0 };
    byDate.set(date, row);
    if (encounter.status === "draft") {
      row.drafts += 1;
      totals.drafts += 1;
      continue;
    }
    if (encounter.status !== "finalized") continue;
    row.finalized += 1;
    totals.finalized += 1;
    const current = currentPatients.get(encounter.patientId);
    const number = current ? current.primaryPatientNumber || "" : encounter.patientSnapshot?.primaryPatientNumber || "";
    const built = buildBillingEncounter({ ...encounter, patientSnapshot: { ...encounter.patientSnapshot, primaryPatientNumber: number } }, []);
    const latest = latestHandoffOf(encounter.encounterId, handoffsByDate.get(date) || []);
    let state = "handed_off";
    if (!latest) state = "pending";
    else {
      const entry = latest.encounters.find((item) => item.encounterId === encounter.encounterId);
      const same = Array.isArray(entry.items)
        ? (entry.visitType || "") === (encounter.visitType || "") && sameItems(entry.items, built.items)
        : entry.version === encounter.versionCount;
      if (!same) state = "changed";
    }
    if (state === "handed_off") continue;
    row.unsent += 1;
    totals.unsent += 1;
    if (state === "changed") {
      row.changed += 1;
      totals.changed += 1;
    }
    if (handoffBlockers(built).length) {
      row.blocked += 1;
      totals.blocked += 1;
    }
  }
  return { ...totals, dates: [...byDate.values()].filter((row) => row.unsent > 0).sort((left, right) => left.date.localeCompare(right.date)) };
}

const ITEM_FIELDS = ["category", "code", "name", "eye", "quantity", "unit", "days", "route", "usage", "note"];

function sameItems(left, right) {
  const shape = (items) => JSON.stringify(items
    .filter((item) => !String(item.code || "").startsWith("document_"))
    .map((item) => ITEM_FIELDS.map((key) => item[key] ?? null)));
  return shape(left) === shape(right);
}

// 期間の会計連携の残りを読む。患者番号は最新の患者情報で見る（会計連携の画面と同じ）。読むのは未送信のカルテの患者だけ。
export async function loadBillingBacklog({ eyeStore, platformStore, orgId, from, to }) {
  const [encounters, handoffs] = await Promise.all([
    eyeStore.listEncountersInRange(orgId, from, to),
    eyeStore.listBillingHandoffsInRange(orgId, from, to)
  ]);
  const first = summarizeBillingBacklog(encounters, handoffs);
  if (!first.unsent) return first;
  const unsentDates = new Set(first.dates.map((row) => row.date));
  const patientIds = [...new Set(encounters.filter((item) => item.status === "finalized" && unsentDates.has(item.encounterDate)).map((item) => item.patientId).filter(Boolean))];
  const currentPatients = new Map();
  for (let index = 0; index < patientIds.length; index += 20) {
    const chunk = patientIds.slice(index, index + 20);
    const found = await Promise.all(chunk.map((patientId) => Promise.resolve().then(() => platformStore.getPatient(orgId, patientId)).catch(() => null)));
    chunk.forEach((patientId, position) => {
      if (found[position]) currentPatients.set(patientId, found[position]);
    });
  }
  return summarizeBillingBacklog(encounters, handoffs, currentPatients);
}

// 集計に会計連携の残りを足す。読めなかったとき（backlog が null）は billing.status = "error" にして、0 件とは分ける。
export function withBillingBacklog(report, backlog) {
  if (!backlog) {
    return { ...report, billing: { status: "error" }, days: report.days.map((day) => ({ ...day, unsent: null, billingBlocked: null })) };
  }
  const byDate = new Map(backlog.dates.map((row) => [row.date, row]));
  return {
    ...report,
    billing: { status: "ok", ...backlog },
    days: report.days.map((day) => ({ ...day, unsent: byDate.get(day.date)?.unsent || 0, billingBlocked: byDate.get(day.date)?.blocked || 0 }))
  };
}

function validationError(message, field) {
  const error = new Error(message);
  error.name = "ValidationError";
  error.statusCode = 400;
  error.field = field;
  return error;
}
