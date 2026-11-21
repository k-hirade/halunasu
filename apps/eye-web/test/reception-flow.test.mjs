// 受付・予約の流れ: 当日受付で今日の予約を見つける、遅れ、通算の待ち、過去の日の表示、通知の文、予約一覧の分け方、絞り込みの条件
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_FILTERS } from "../lib/reception-table.js";
import { rankPatients } from "../components/patient-search.js";
import { activeFilterChips, isEnterInField, lateMinutes, pastDayLabel, rememberedWorkDate, rememberWorkDate, sameDayBooking, savedMessage, shortDayLabel, splitBookings, totalWaitOf } from "../lib/reception-flow.js";

const at = (clock, date = "2026-11-20") => `${date}T${clock}:00.000+09:00`;
const TODAY = "2026-11-20";

test("当日受付で選んだ患者の今日の予約済を見つける（取消・来院済・別の日は見ない）", () => {
  const items = [
    { appointmentId: "a", date: TODAY, time: "14:00", status: "booked" },
    { appointmentId: "b", date: TODAY, time: "09:30", status: "booked" },
    { appointmentId: "c", date: TODAY, time: "08:00", status: "cancelled" },
    { appointmentId: "d", date: TODAY, time: "08:30", status: "checked_in" },
    { appointmentId: "e", date: "2026-11-27", time: "08:00", status: "booked" }
  ];
  assert.equal(sameDayBooking(items, TODAY).appointmentId, "b", "the earliest booking of the day");
  assert.equal(sameDayBooking(items, TODAY, { excludeAppointmentId: "b" }).appointmentId, "a");
  assert.equal(sameDayBooking(items, "2026-11-21"), null);
});

test("予約・受付の通知の文", () => {
  assert.equal(shortDayLabel("2026-11-27"), "11/27(金)");
  assert.equal(savedMessage({ date: "2026-11-27", time: "10:00", patientName: "見本 花子", status: "booked" }), "11/27(金) 10:00 見本 花子さんを予約しました");
  assert.equal(savedMessage({ date: "2026-11-27", time: "", patientName: "見本 花子", status: "booked" }), "11/27(金) 時刻なし 見本 花子さんを予約しました");
  assert.equal(savedMessage({ date: "2026-11-27", time: "10:30", patientName: "見本 花子", status: "booked" }, { edited: true }), "見本 花子さんの予約を 11/27(金) 10:30 に変更しました");
  assert.equal(savedMessage({ date: TODAY, patientName: "試験 一郎", status: "checked_in", queueNumber: 4 }), "試験 一郎さんを受付しました（受付 004）");
});

test("予約時刻を過ぎた今日の予約済は遅れ。来院済・別の日・時刻なしは出さない", () => {
  const now = Date.parse(at("13:40"));
  assert.equal(lateMinutes({ date: TODAY, time: "09:00", status: "booked" }, { now, today: TODAY }), 280);
  assert.equal(lateMinutes({ date: TODAY, time: "14:00", status: "booked" }, { now, today: TODAY }), null);
  assert.equal(lateMinutes({ date: TODAY, time: "09:00", status: "checked_in" }, { now, today: TODAY }), null);
  assert.equal(lateMinutes({ date: TODAY, time: "", status: "booked" }, { now, today: TODAY }), null);
  assert.equal(lateMinutes({ date: "2026-11-19", time: "09:00", status: "booked" }, { now, today: TODAY }), null, "past days show 未来院 instead");
});

test("通算の待ちは来院（受付時刻）から数え、状態を変えても 0 に戻らない", () => {
  const now = Date.parse(at("10:30"));
  const item = { date: TODAY, status: "waiting_doctor", checkedInAt: at("09:00"), statusHistory: [{ status: "checked_in", at: at("09:00") }, { status: "waiting_doctor", at: at("10:25") }] };
  assert.equal(totalWaitOf(item, { now, today: TODAY }), 90);
  const done = { ...item, status: "done", statusHistory: [...item.statusHistory, { status: "checkout", at: at("10:40") }, { status: "done", at: at("10:50") }] };
  assert.equal(totalWaitOf(done, { now: Date.parse(at("12:00")), today: TODAY }), 110, "stops when paid");
  assert.equal(totalWaitOf({ ...item, date: "2026-11-19" }, { now, today: TODAY }), null, "a past day left in the clinic is not counted");
  assert.equal(totalWaitOf({ date: TODAY, status: "booked" }, { now, today: TODAY }), null);
});

test("過去の日の予約済は「未来院」、院内のままは「未会計」と見せる（記録はそのまま）", () => {
  const item = { date: "2026-11-19", status: "booked" };
  assert.equal(pastDayLabel(item, TODAY), "未来院");
  assert.equal(item.status, "booked", "the record is not changed");
  for (const status of ["checked_in", "in_consult", "checkout"]) assert.equal(pastDayLabel({ date: "2026-11-19", status }, TODAY), "未会計");
  assert.equal(pastDayLabel({ date: "2026-11-19", status: "done" }, TODAY), "");
  assert.equal(pastDayLabel({ date: TODAY, status: "booked" }, TODAY), "", "today stays as it is");
});

test("予約の窓の一覧は今後（早い順）と過去（新しい順）に分け、取消は出さない", () => {
  const { upcoming, past } = splitBookings([
    { appointmentId: "p1", date: "2026-10-01", time: "09:00", status: "done" },
    { appointmentId: "f2", date: "2026-12-10", time: "10:00", status: "booked" },
    { appointmentId: "t", date: TODAY, time: "", status: "checked_in" },
    { appointmentId: "f1", date: "2026-11-27", time: "10:00", status: "booked" },
    { appointmentId: "p2", date: "2026-11-01", time: "09:00", status: "done" },
    { appointmentId: "x", date: "2026-12-01", time: "09:00", status: "cancelled" }
  ], TODAY);
  assert.deepEqual(upcoming.map((item) => item.appointmentId), ["t", "f1", "f2"]);
  assert.deepEqual(past.map((item) => item.appointmentId), ["p2", "p1"]);
});

test("効いている絞り込みの条件をチップにし、1 つずつ外せる", () => {
  const filters = { ...DEFAULT_FILTERS, hiddenStatuses: ["cancelled", "done"], hiddenDoctors: ["m1"], receptionMemo: "視野" };
  const labels = { status: (key) => ({ done: "会計済", cancelled: "取消" })[key], doctor: () => "医師A", department: (name) => name };
  const chips = activeFilterChips(filters, DEFAULT_FILTERS, labels);
  assert.deepEqual(chips.map((chip) => chip.label), ["ステータス: 会計済 を除く", "医師: 医師A を除く", "受付メモ「視野」"]);
  assert.deepEqual(chips[0].clear(filters).hiddenStatuses, ["cancelled"]);
  assert.deepEqual(chips[1].clear(filters).hiddenDoctors, []);
  assert.equal(chips[2].clear(filters).receptionMemo, "");
  assert.deepEqual(activeFilterChips(DEFAULT_FILTERS, DEFAULT_FILTERS, labels), []);
  const showCancelled = activeFilterChips({ ...DEFAULT_FILTERS, hiddenStatuses: [] }, DEFAULT_FILTERS, labels);
  assert.deepEqual(showCancelled.map((chip) => chip.label), ["取消 も表示"]);
  assert.deepEqual(showCancelled[0].clear({ ...DEFAULT_FILTERS, hiddenStatuses: [] }).hiddenStatuses, ["cancelled"]);
});

test("患者登録の入力欄の Enter は登録に使わない（ボタン・日本語入力の確定は別）", () => {
  const input = (type = "text") => ({ tagName: "INPUT", type });
  assert.equal(isEnterInField({ key: "Enter", target: input() }), true);
  assert.equal(isEnterInField({ key: "Enter", target: input("tel") }), true);
  assert.equal(isEnterInField({ key: "Enter", target: { tagName: "SELECT" } }), true);
  assert.equal(isEnterInField({ key: "Enter", target: input("submit") }), false);
  assert.equal(isEnterInField({ key: "Enter", target: { tagName: "BUTTON", type: "submit" } }), false);
  assert.equal(isEnterInField({ key: "Enter", target: { tagName: "TEXTAREA" } }), false);
  assert.equal(isEnterInField({ key: "Enter", isComposing: true, target: input() }), false);
  assert.equal(isEnterInField({ key: "Enter", keyCode: 229, target: input() }), false);
  assert.equal(isEnterInField({ key: "a", target: input() }), false);
});

test("患者検索の番号の検索は、一致の順位の中で番号の小さい順に並べる", () => {
  const patients = [{ primaryPatientNumber: "1003" }, { primaryPatientNumber: "" }, { primaryPatientNumber: "100" }, { primaryPatientNumber: "1001" }, { primaryPatientNumber: "2100" }, { primaryPatientNumber: "10" }];
  assert.deepEqual(rankPatients(patients, "10").map((patient) => patient.primaryPatientNumber), ["10", "100", "1001", "1003", "2100", ""]);
  assert.deepEqual(rankPatients(patients, "見本"), patients, "a name search keeps the server order");
});

test("受付と予約状況で同じ日付を開く（このタブの記憶。読めなければ空）", () => {
  const store = new Map();
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  assert.equal(rememberedWorkDate(storage), "");
  rememberWorkDate("2026-11-27", storage);
  assert.equal(rememberedWorkDate(storage), "2026-11-27");
  rememberWorkDate("bad", storage);
  assert.equal(rememberedWorkDate(storage), "2026-11-27");
  assert.equal(rememberedWorkDate({ getItem: () => { throw new Error("blocked"); } }), "");
});
