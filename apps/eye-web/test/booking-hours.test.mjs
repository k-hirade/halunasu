import assert from "node:assert/strict";
import { test } from "node:test";
import { appointmentsInSlot, breaksOf, closedDayNotice, copyMondayToWeekdays, countBySlot, hoursForGrid, isClosedDay, isOnSlotStep, isOpenAt, outsideHoursNotice, scheduleOf, slotStartsInHour, slotsOfDay } from "../lib/booking-hours.js";
import { holidayName } from "../lib/jp-holidays.js";

const HOURS = {
  slotMinutes: 15,
  days: { mon: [{ from: "09:00", to: "12:30" }, { from: "14:30", to: "18:00" }], tue: [{ from: "09:00", to: "12:30" }], wed: [], thu: [], fri: [], sat: [{ from: "09:00", to: "13:00" }], sun: [], holiday: [] },
  note: ""
};
// 2026-11-09 は月曜、11-11 は水曜、11-14 は土曜
const MONDAY = "2026-11-09";
const WEDNESDAY = "2026-11-11";

test("without clinic hours the grid keeps the old 8-18 o'clock, 30 minute slots and every slot is open", () => {
  for (const hours of [null, undefined, { slotMinutes: 15, days: { mon: [] } }]) {
    const schedule = scheduleOf(hours);
    assert.equal(schedule.configured, false);
    assert.equal(schedule.slotMinutes, 30);
    assert.deepEqual(hoursForGrid(schedule), [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
    assert.equal(isOpenAt(schedule, WEDNESDAY, "07:00"), true);
    assert.equal(isClosedDay(schedule, WEDNESDAY), false);
    assert.equal(outsideHoursNotice(schedule, WEDNESDAY, "22:00"), "");
  }
  assert.deepEqual(slotStartsInHour(30), [0, 30]);
});

test("configured hours set the slot length, the shown hours and the closed days and times", () => {
  const schedule = scheduleOf(HOURS);
  assert.equal(schedule.configured, true);
  assert.equal(schedule.slotMinutes, 15);
  assert.deepEqual(slotStartsInHour(15), [0, 15, 30, 45]);
  assert.deepEqual(hoursForGrid(schedule), [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual(hoursForGrid(schedule, ["19:10", ""]), [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19], "a booking outside the hours widens the grid");
  assert.equal(isOpenAt(schedule, MONDAY, "09:00"), true);
  assert.equal(isOpenAt(schedule, MONDAY, "12:30"), false, "the end time is closed");
  assert.equal(isOpenAt(schedule, MONDAY, "13:00"), false, "the lunch break is closed");
  assert.equal(isOpenAt(schedule, MONDAY, "14:30"), true);
  assert.equal(isClosedDay(schedule, WEDNESDAY), true);
  assert.equal(isOpenAt(schedule, WEDNESDAY, "10:00"), false);
  assert.match(outsideHoursNotice(schedule, WEDNESDAY, ""), /水曜は休診日/u);
  assert.match(outsideHoursNotice(schedule, MONDAY, "13:00"), /診療時間外です（月曜 09:00〜12:30・14:30〜18:00）/u);
  assert.equal(outsideHoursNotice(schedule, MONDAY, "10:00"), "");
  assert.equal(scheduleOf({ ...HOURS, slotMinutes: 7 }).slotMinutes, 30, "an unknown slot length falls back to 30 minutes");
});

test("bookings are counted per configured slot and cancelled or absent ones are not counted", () => {
  const appointments = [
    { date: MONDAY, time: "09:05", status: "booked" },
    { date: MONDAY, time: "09:14", status: "checked_in" },
    { date: MONDAY, time: "09:15", status: "booked" },
    { date: MONDAY, time: "09:20", status: "cancelled" },
    { date: MONDAY, time: "", status: "booked" },
    // 予約なしの当日受付は予約の件数に入れない
    { date: MONDAY, time: "09:10", status: "checked_in", walkIn: true }
  ];
  assert.deepEqual(countBySlot(appointments, 15), { [MONDAY]: { "09:00": 2, "09:15": 1 } });
  assert.deepEqual(countBySlot(appointments, 30), { [MONDAY]: { "09:00": 3 } });
  assert.deepEqual(countBySlot(appointments, 60), { [MONDAY]: { "09:00": 3 } });
  // 件数のある枠を押したときの一覧は、件数と同じ数え方
  assert.deepEqual(appointmentsInSlot(appointments, MONDAY, "09:00", 15).map((item) => item.time), ["09:05", "09:14"]);
  assert.deepEqual(appointmentsInSlot(appointments, MONDAY, "09:15", 15).map((item) => item.time), ["09:15"]);
  assert.deepEqual(appointmentsInSlot(appointments, MONDAY, "", 15).map((item) => item.time), [""]);
  assert.deepEqual(appointmentsInSlot(appointments, WEDNESDAY, "09:00", 15), []);
});

test("国民の祝日・振替休日・国民の休日を規則から出す", () => {
  assert.equal(holidayName("2026-11-23"), "勤労感謝の日");
  assert.equal(holidayName("2026-01-12"), "成人の日", "the second Monday of January");
  assert.equal(holidayName("2026-03-20"), "春分の日");
  assert.equal(holidayName("2026-09-23"), "秋分の日");
  assert.equal(holidayName("2026-09-22"), "国民の休日", "between 敬老の日 and 秋分の日");
  assert.equal(holidayName("2026-05-06"), "振替休日", "5/3 is a Sunday");
  assert.equal(holidayName("2027-02-23"), "天皇誕生日");
  assert.equal(holidayName("2021-07-23"), "スポーツの日", "the 2021 special date");
  assert.equal(holidayName("2026-11-24"), "");
  assert.equal(holidayName("2026-02-13"), "");
});

test("祝日は祝日の行の時間で判定し、休診なら予約の表と次回の注意に出す", () => {
  const schedule = scheduleOf(HOURS);
  // 2026-11-23（月）は勤労感謝の日。月曜は診療だが祝日の行は休診
  assert.equal(isClosedDay(schedule, "2026-11-23"), true);
  assert.equal(isOpenAt(schedule, "2026-11-23", "10:00"), false);
  assert.match(outsideHoursNotice(schedule, "2026-11-23", "10:00"), /祝日（勤労感謝の日）は休診日/u);
  assert.equal(closedDayNotice(schedule, "2026-11-23"), "祝日（勤労感謝の日）で休診です");
  assert.equal(closedDayNotice(schedule, WEDNESDAY), "水曜は休診日です");
  assert.equal(closedDayNotice(schedule, MONDAY), "");
  const openOnHolidays = scheduleOf({ ...HOURS, days: { ...HOURS.days, holiday: [{ from: "09:00", to: "12:00" }] } });
  assert.equal(isClosedDay(openOnHolidays, "2026-11-23"), false);
  // 診療時間が未設定でも、祝日であることは出す
  assert.equal(closedDayNotice(scheduleOf(null), "2026-11-23"), "祝日（勤労感謝の日）です");
  assert.equal(closedDayNotice(scheduleOf(null), WEDNESDAY), "");
});

test("「月〜金に同じ時間」は月曜の時間を火〜金に写し、土日・祝日は変えない", () => {
  const days = copyMondayToWeekdays(HOURS.days);
  for (const key of ["tue", "wed", "thu", "fri"]) assert.deepEqual(days[key], HOURS.days.mon);
  assert.deepEqual(days.sat, HOURS.days.sat);
  assert.deepEqual(days.holiday, []);
  days.tue[0].from = "10:00";
  assert.equal(days.wed[0].from, "09:00", "each day gets its own copy");
  assert.equal(HOURS.days.mon[0].from, "09:00");
});

test("昼休み（診療時間の切れ目）と枠の刻み", () => {
  const schedule = scheduleOf(HOURS);
  assert.deepEqual(breaksOf(schedule, MONDAY), [{ from: 750, to: 870 }]);
  assert.deepEqual(breaksOf(schedule, "2026-11-10"), []);
  assert.deepEqual(breaksOf(scheduleOf(null), MONDAY), []);
  assert.equal(isOnSlotStep("10:00", 30), true);
  assert.equal(isOnSlotStep("10:07", 30), false);
  assert.equal(isOnSlotStep("10:15", 15), true);
  assert.equal(isOnSlotStep("", 30), true);
});

test("予約登録で選ぶ枠: 表と同じ時間帯と刻みに件数を付け、休診の枠も印付きで出す", () => {
  const schedule = scheduleOf(HOURS);
  const slots = slotsOfDay(schedule, MONDAY, { "09:15": 2 });
  assert.equal(slots[0].time, "09:00");
  assert.equal(slots.find((slot) => slot.time === "09:15").count, 2);
  assert.equal(slots.find((slot) => slot.time === "13:00").closed, true, "the lunch break");
  assert.equal(slots.find((slot) => slot.time === "14:30").closed, false);
  assert.equal(slots.some((slot) => slot.time === "09:07"), false);
  assert.ok(slotsOfDay(schedule, MONDAY, {}, "09:07").some((slot) => slot.time === "09:07"), "an old off-step time stays selectable while editing");
  const fallback = slotsOfDay(scheduleOf(null), WEDNESDAY);
  assert.equal(fallback[0].time, "08:00");
  assert.equal(fallback[1].time, "08:30");
  assert.equal(fallback.at(-1).time, "18:30");
});
