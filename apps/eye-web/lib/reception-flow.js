// 受付・予約の流れの小さな判定（当日受付で今日の予約を見つける、遅れ、通算の待ち、過去の日の表示、通知の文、絞り込みの条件）。
// 画面から切り離した純粋な関数だけを置く。
import { minutesSince } from "./format.js";
import { minutesOf } from "./booking-hours.js";

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
// 院内（来院してまだ会計を済ませていない）状態
const IN_CLINIC = ["checked_in", "in_exam", "in_treatment", "waiting_doctor", "in_consult", "checkout"];

// その日の予約済（まだ来院していない予約）。当日受付で患者を選んだとき、この予約で受付させる。
export function sameDayBooking(appointments = [], date = "", { excludeAppointmentId = "" } = {}) {
  return appointments
    .filter((item) => item.date === date && item.status === "booked" && item.appointmentId !== excludeAppointmentId)
    .sort((left, right) => String(left.time || "99:99").localeCompare(String(right.time || "99:99")))[0] || null;
}

// 「11/27(金)」
export function shortDayLabel(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(String(iso || ""))) return "";
  return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}(${WEEKDAYS[new Date(`${iso}T00:00:00Z`).getUTCDay()]})`;
}

// 予約・受付を登録したあとの通知の文
export function savedMessage(appointment, { edited = false } = {}) {
  const name = `${appointment.patientName || ""}さん`;
  if (appointment.status && appointment.status !== "booked") {
    const queue = appointment.queueNumber ? `（受付 ${String(appointment.queueNumber).padStart(3, "0")}）` : "";
    return edited ? `${name}の受付を保存しました` : `${name}を受付しました${queue}`;
  }
  const when = `${shortDayLabel(appointment.date)} ${appointment.time || "時刻なし"}`;
  return edited ? `${name}の予約を ${when} に変更しました` : `${when} ${name}を予約しました`;
}

// 予約時刻を過ぎても来院していない（今日の予約済）なら、過ぎた分数。そうでなければ null。
export function lateMinutes(appointment, { now = Date.now(), today = "" } = {}) {
  if (appointment?.status !== "booked" || !appointment.time || appointment.date !== today) return null;
  const minutes = minutesOf(appointment.time);
  if (minutes === null) return null;
  const clock = new Date(now + 9 * 3600000);
  const current = clock.getUTCHours() * 60 + clock.getUTCMinutes();
  return current > minutes ? current - minutes : null;
}

// 来院からの通算の待ち（受付時刻から、会計済になった時刻・今まで）。過去の日で院内のまま残った受付は数えない。
export function totalWaitOf(appointment, { now = Date.now(), today = "" } = {}) {
  const since = appointment?.checkedInAt;
  if (!since) return null;
  if (appointment.status === "done") {
    const end = (appointment.statusHistory || []).findLast((entry) => entry.status === "done");
    return end ? minutesSince(since, Date.parse(end.at)) : null;
  }
  if (!IN_CLINIC.includes(appointment.status)) return null;
  if (appointment.date && today && appointment.date < today) return null;
  return minutesSince(since, now);
}

// 過去の日に残った予約・受付の見せ方（記録は書き換えない）: 予約済 → 未来院、院内のまま → 未会計。それ以外は ""
export function pastDayLabel(appointment, today = "") {
  if (!appointment?.date || !today || appointment.date >= today) return "";
  if (appointment.status === "booked") return "未来院";
  if (IN_CLINIC.includes(appointment.status)) return "未会計";
  return "";
}

// 予約の窓の一覧: 今日以降（日付の早い順）と、過去（新しい順）。取消は出さない
export function splitBookings(appointments = [], today = "") {
  const shown = appointments.filter((item) => item.status !== "cancelled");
  const key = (item) => `${item.date} ${item.time || "99:99"}`;
  return {
    upcoming: shown.filter((item) => item.date >= today).sort((left, right) => key(left).localeCompare(key(right))),
    past: shown.filter((item) => item.date < today).sort((left, right) => key(right).localeCompare(key(left)))
  };
}

// 受付の絞り込みで効いている条件を、一覧の上に出すチップにする。clear は外したあとの絞り込みを返す。
// labels: { status(key), doctor(memberId), department(name) } → 画面の名前
export function activeFilterChips(filters, defaults, labels) {
  const chips = [];
  const hiddenStatuses = filters.hiddenStatuses.filter((status) => !defaults.hiddenStatuses.includes(status));
  if (hiddenStatuses.length) chips.push({ key: "status", label: `ステータス: ${hiddenStatuses.map(labels.status).join("・")} を除く`, clear: (current) => ({ ...current, hiddenStatuses: [...defaults.hiddenStatuses] }) });
  const shownDefaults = defaults.hiddenStatuses.filter((status) => !filters.hiddenStatuses.includes(status));
  if (shownDefaults.length) chips.push({ key: "status-shown", label: `${shownDefaults.map(labels.status).join("・")} も表示`, clear: (current) => ({ ...current, hiddenStatuses: [...new Set([...current.hiddenStatuses, ...shownDefaults])] }) });
  if (filters.hiddenDoctors.length) chips.push({ key: "doctor", label: `医師: ${filters.hiddenDoctors.map(labels.doctor).join("・")} を除く`, clear: (current) => ({ ...current, hiddenDoctors: [] }) });
  if (filters.hiddenDepartments.length) chips.push({ key: "department", label: `診療科: ${filters.hiddenDepartments.map(labels.department).join("・")} を除く`, clear: (current) => ({ ...current, hiddenDepartments: [] }) });
  if (filters.patientMemo.trim()) chips.push({ key: "patientMemo", label: `患者メモ「${filters.patientMemo.trim()}」`, clear: (current) => ({ ...current, patientMemo: "" }) });
  if (filters.receptionMemo.trim()) chips.push({ key: "receptionMemo", label: `受付メモ「${filters.receptionMemo.trim()}」`, clear: (current) => ({ ...current, receptionMemo: "" }) });
  return chips;
}

// 患者登録の窓では、入力欄で Enter を押しても登録しない（登録はボタンだけ）。止める Enter なら true
export function isEnterInField(event) {
  if (event?.key !== "Enter" || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return false;
  const target = event.target;
  if (target?.tagName === "SELECT") return true;
  return target?.tagName === "INPUT" && !["submit", "button", "reset", "image"].includes(String(target.type || "").toLowerCase());
}

// 受付と予約状況で同じ日付を開くための記憶（このタブの間だけ）。読めない環境では空
export const WORK_DATE_KEY = "halunasu-eye-reception-date";

export function rememberWorkDate(iso, storage = globalThis.sessionStorage) {
  try {
    if (/^\d{4}-\d{2}-\d{2}$/u.test(String(iso || ""))) storage?.setItem(WORK_DATE_KEY, iso);
  } catch {
    // 記憶できない環境では今回だけ
  }
}

export function rememberedWorkDate(storage = globalThis.sessionStorage) {
  try {
    const value = storage?.getItem(WORK_DATE_KEY) || "";
    return /^\d{4}-\d{2}-\d{2}$/u.test(value) ? value : "";
  } catch {
    return "";
  }
}
