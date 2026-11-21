// 施設管理の「診療時間・予約枠」（clinic-config の clinicHours）を、予約状況の表と予約登録で使う形に直す。画面から切り離した純粋な関数。
// 未設定（どの曜日にも時間が無い）なら従来どおり: 8〜18 時台を 30 分ごと、どの枠も予約できる。
// 祝日（国民の祝日・振替休日）は祝日の行（holiday）の時間で判定する（lib/jp-holidays.js の暦）。
import { isActiveAppointmentStatus } from "@halunasu/eye-contracts";
import { holidayName } from "./jp-holidays.js";

export const DEFAULT_SLOT_MINUTES = 30;
export const DEFAULT_FIRST_HOUR = 8;
export const DEFAULT_LAST_HOUR = 18;
const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_KEYS = [...WEEKDAY_KEYS, "holiday"];
const WEEKDAY_NAMES = { sun: "日", mon: "月", tue: "火", wed: "水", thu: "木", fri: "金", sat: "土" };
const SLOT_CHOICES = [10, 15, 20, 30, 60];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/u;

export function minutesOf(time) {
  if (!TIME.test(String(time || ""))) return null;
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

export function timeOf(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function weekdayKeyOf(iso) {
  return WEEKDAY_KEYS[new Date(`${iso}T00:00:00Z`).getUTCDay()];
}

// clinicHours（API の値。無い・読めないときは null）→ { configured, slotMinutes, days }
export function scheduleOf(hours) {
  const days = {};
  for (const key of DAY_KEYS) {
    days[key] = (Array.isArray(hours?.days?.[key]) ? hours.days[key] : [])
      .map((range) => ({ from: minutesOf(range?.from), to: minutesOf(range?.to) }))
      .filter((range) => range.from !== null && range.to !== null && range.to > range.from);
  }
  const configured = Object.values(days).some((ranges) => ranges.length > 0);
  const slotMinutes = configured && SLOT_CHOICES.includes(hours?.slotMinutes) ? hours.slotMinutes : DEFAULT_SLOT_MINUTES;
  return { configured, slotMinutes, days };
}

// その日の診療時間の行（祝日は祝日の行）
function dayKeyOf(iso) {
  return holidayName(iso) ? "holiday" : weekdayKeyOf(iso);
}

function rangesOf(schedule, iso) {
  return schedule.days[dayKeyOf(iso)] || [];
}

export function isClosedDay(schedule, iso) {
  return Boolean(schedule?.configured) && !rangesOf(schedule, iso).length;
}

// その日のその時刻（"HH:MM"）が診療時間の中か。未設定ならいつでも中。
export function isOpenAt(schedule, iso, time) {
  if (!schedule?.configured) return true;
  const minutes = minutesOf(time);
  if (minutes === null) return true;
  return rangesOf(schedule, iso).some((range) => minutes >= range.from && minutes < range.to);
}

// 1 時間の中の枠の始まり（分）。10 分なら 0,10,…,50
export function slotStartsInHour(slotMinutes) {
  return Array.from({ length: Math.max(1, Math.floor(60 / slotMinutes)) }, (_, index) => index * slotMinutes);
}

// 表に出す時間帯（時）。設定があれば一番早い開始〜一番遅い終了、無ければ 8〜18 時。予約がその外にあれば広げる。
export function hoursForGrid(schedule, bookedTimes = []) {
  let first = DEFAULT_FIRST_HOUR;
  let last = DEFAULT_LAST_HOUR;
  if (schedule?.configured) {
    const ranges = Object.values(schedule.days).flat();
    first = Math.floor(Math.min(...ranges.map((range) => range.from)) / 60);
    last = Math.ceil(Math.max(...ranges.map((range) => range.to)) / 60) - 1;
  }
  for (const time of bookedTimes) {
    const minutes = minutesOf(time);
    if (minutes === null) continue;
    first = Math.min(first, Math.floor(minutes / 60));
    last = Math.max(last, Math.floor(minutes / 60));
  }
  return Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => first + index);
}

// 予約の件数を枠ごとに: { "YYYY-MM-DD": { "HH:MM": 件数 } }（取消・不在は数えない。時刻の無い予約は入れない）
export function countBySlot(appointments = [], slotMinutes = DEFAULT_SLOT_MINUTES) {
  const counts = {};
  for (const item of appointments) {
    // 予約なしの当日受付（walkIn）は予約の件数に入れない
    if (!item?.date || item.walkIn || !isActiveAppointmentStatus(item.status)) continue;
    const minutes = minutesOf(item.time);
    if (minutes === null) continue;
    const key = timeOf(Math.floor(minutes / slotMinutes) * slotMinutes);
    counts[item.date] = counts[item.date] || {};
    counts[item.date][key] = (counts[item.date][key] || 0) + 1;
  }
  return counts;
}

// 施設管理の「月〜金に同じ時間」: 月曜の時間を火〜金にも入れる（土日・祝日はそのまま）
export function copyMondayToWeekdays(days = {}) {
  const monday = (days.mon || []).map((range) => ({ ...range }));
  return { ...days, ...Object.fromEntries(["tue", "wed", "thu", "fri"].map((key) => [key, monday.map((range) => ({ ...range }))])) };
}

// 1 つの枠の予約（予約状況で件数のある枠を押したときの一覧）。time が "" なら時刻なしの予約。数え方は countBySlot と同じ
export function appointmentsInSlot(appointments = [], date, time, slotMinutes = DEFAULT_SLOT_MINUTES) {
  return appointments.filter((item) => {
    if (item?.date !== date || item.walkIn || !isActiveAppointmentStatus(item.status)) return false;
    const minutes = minutesOf(item.time);
    if (!time) return minutes === null;
    return minutes !== null && timeOf(Math.floor(minutes / slotMinutes) * slotMinutes) === time;
  }).sort((left, right) => String(left.time || "").localeCompare(String(right.time || "")));
}

// 予約登録の時刻の下に出す注意（予約は止めない）。空なら注意なし。
export function outsideHoursNotice(schedule, iso, time) {
  if (!schedule?.configured || !/^\d{4}-\d{2}-\d{2}$/u.test(String(iso || ""))) return "";
  const key = weekdayKeyOf(iso);
  const holiday = holidayName(iso);
  const dayName = holiday ? `祝日（${holiday}）` : `${WEEKDAY_NAMES[key]}曜`;
  const ranges = rangesOf(schedule, iso);
  if (!ranges.length) return `${dayName}は休診日です（施設管理の診療時間）。`;
  if (!time || isOpenAt(schedule, iso, time)) return "";
  return `診療時間外です（${dayName} ${ranges.map((range) => `${timeOf(range.from)}〜${timeOf(range.to)}`).join("・")}）。`;
}

// 次回の予定などの日付の注意。休診日（設定のあるとき）と祝日を出す。どちらでもなければ空。
export function closedDayNotice(schedule, iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(String(iso || ""))) return "";
  const holiday = holidayName(iso);
  if (isClosedDay(schedule, iso)) return holiday ? `祝日（${holiday}）で休診です` : `${WEEKDAY_NAMES[weekdayKeyOf(iso)]}曜は休診日です`;
  return holiday ? `祝日（${holiday}）です` : "";
}

// 昼休みなど、その日の診療時間の切れ目（前の終わり〜次の始まり）。表の「昼休み」の印に使う
export function breaksOf(schedule, iso) {
  if (!schedule?.configured) return [];
  const ranges = [...rangesOf(schedule, iso)].sort((left, right) => left.from - right.from);
  return ranges.slice(1).map((range, index) => ({ from: ranges[index].to, to: range.from })).filter((gap) => gap.to > gap.from);
}

// 予約の時刻が枠の刻みにのっているか（空欄はのっているとみなす）
export function isOnSlotStep(time, slotMinutes = DEFAULT_SLOT_MINUTES) {
  if (!time) return true;
  const minutes = minutesOf(time);
  return minutes !== null && minutes % slotMinutes === 0;
}

// 予約登録で選ぶ、その日の枠（表と同じ時間帯・刻み）と件数。休診の枠も選べる（選ぶと注意が出る）。
// 返り値: [{ time, count, closed }]。今の値が枠にのっていなければ、その時刻も足す（古い予約の編集）
export function slotsOfDay(schedule, iso, counts = {}, current = "") {
  const slotMinutes = schedule?.slotMinutes || DEFAULT_SLOT_MINUTES;
  const hours = hoursForGrid(schedule, Object.keys(counts));
  const slots = hours.flatMap((hour) => slotStartsInHour(slotMinutes).map((minute) => timeOf(hour * 60 + minute)));
  if (current && minutesOf(current) !== null && !slots.includes(current)) slots.push(current);
  return slots.sort().map((time) => ({ time, count: counts[time] || 0, closed: !isOpenAt(schedule, iso, time) }));
}
