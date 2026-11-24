// 経営データ集計の運営の数字（#128）: 実患者数、予約来院率・取消・不在、待ち時間の中央値、曜日・時間帯別、医師別、会計連携の残り。
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildVisitReport, consultStartOf, loadBillingBacklog, median, summarizeBillingBacklog, withBillingBacklog } from "../src/reports.js";

const RANGE = { from: "2026-11-02", to: "2026-11-08", includeMemo: false };

// 受付時刻（UTC）と、状態の記録。JST = UTC+9
function visit(id, { date = "2026-11-02", patientId = id, walkIn = false, status = "done", purpose = "revisit", doctor = "", checkedInAt = `${date}T00:00:00.000Z`, consultAt = null } = {}) {
  const statusHistory = [{ status: walkIn ? "checked_in" : "booked", at: "2026-11-01T00:00:00.000Z" }];
  if (checkedInAt) statusHistory.push({ status: "checked_in", at: checkedInAt });
  if (consultAt) statusHistory.push({ status: "in_consult", at: consultAt });
  return { appointmentId: `a_${id}`, date, time: "09:00", patientId, patientName: `患者${id}`, walkIn, status, purpose, doctorMemberId: doctor, checkedInAt: checkedInAt || "", statusHistory };
}

test("metrics: unique patients, booking rates, wait median with exclusions, weekday/hour and doctor breakdown", () => {
  const appointments = [
    // 11/02（月）: 同じ患者が 2 回（実患者は 1）。待ち 10 分・20 分
    visit("1", { patientId: "p1", doctor: "d1", checkedInAt: "2026-11-02T00:00:00.000Z", consultAt: "2026-11-02T00:10:00.000Z" }),
    visit("2", { patientId: "p1", doctor: "d1", purpose: "initial", checkedInAt: "2026-11-02T05:00:00.000Z", consultAt: "2026-11-02T05:20:00.000Z" }),
    // 11/03（火）: 予約なし来院で診察の記録なし → 待ち時間から除く
    visit("3", { date: "2026-11-03", patientId: "p2", walkIn: true, doctor: "d2", checkedInAt: "2026-11-03T01:30:00.000Z" }),
    // 受付時刻なし（古いデータ）→ 時間帯は不明、待ち時間から除く。担当医なし
    visit("4", { date: "2026-11-03", patientId: "p3", checkedInAt: null }),
    // 診察中の記録が受付より前（取り違え）は使わない
    { ...visit("5", { date: "2026-11-04", patientId: "p4", doctor: "d1", checkedInAt: "2026-11-04T02:00:00.000Z" }), statusHistory: [{ status: "in_consult", at: "2026-11-04T01:00:00.000Z" }] },
    // 取消・不在・予約のまま
    visit("6", { date: "2026-11-05", patientId: "p5", status: "cancelled", checkedInAt: null }),
    visit("7", { date: "2026-11-05", patientId: "p6", status: "no_show", checkedInAt: null }),
    visit("8", { date: "2026-11-06", patientId: "p7", status: "booked", checkedInAt: null }),
    // 期間外は数えない
    visit("9", { date: "2026-11-09", patientId: "p8", checkedInAt: "2026-11-09T00:00:00.000Z", consultAt: "2026-11-09T01:00:00.000Z" })
  ];
  const report = buildVisitReport(appointments, RANGE);
  const { metrics } = report;
  assert.equal(metrics.uniquePatients, 4, "p1 counted once; cancelled/absent/booked not counted");
  assert.deepEqual([metrics.booked, metrics.bookedArrived, metrics.cancelled, metrics.absent], [7, 4, 1, 1]);
  assert.deepEqual(metrics.wait, { medianMinutes: 15, count: 2, excluded: 3 });
  assert.deepEqual(metrics.weekdays.map((item) => [item.label, item.arrived]), [["日", 0], ["月", 2], ["火", 2], ["水", 1], ["木", 0], ["金", 0], ["土", 0]]);
  assert.deepEqual(metrics.hours, [{ hour: 9, arrived: 1 }, { hour: 10, arrived: 1 }, { hour: 11, arrived: 1 }, { hour: 14, arrived: 1 }]);
  assert.equal(metrics.unknownHour, 1);
  assert.deepEqual(metrics.doctors.map((item) => [item.doctorMemberId, item.arrived, item.initial, item.waitMedianMinutes, item.waitExcluded]), [["d1", 3, 1, 15, 1], ["", 1, 0, null, 1], ["d2", 1, 0, null, 1]]);
  // 日別の行にも待ち時間と曜日
  const monday = report.days.find((day) => day.date === "2026-11-02");
  assert.deepEqual([monday.weekday, monday.waitMedianMinutes, monday.waitCount, monday.waitExcluded, monday.bookedArrived], [1, 15, 2, 0, 2]);
  assert.equal(report.days.find((day) => day.date === "2026-11-07").waitMedianMinutes, null);
  // 月別の実患者数と待ち時間
  assert.deepEqual(report.months.map((month) => [month.month, month.uniquePatients, month.booked, month.bookedArrived, month.waitMedianMinutes, month.waitExcluded]), [["2026-11", 4, 7, 4, 15, 3]]);
  // 受診の一覧に診察開始と待ち時間
  assert.equal(report.visits[0].waitMinutes, 10);
  assert.equal(report.visits[0].consultStartedAt, "2026-11-02T00:10:00.000Z");
  assert.equal(report.visits.find((item) => item.patientId === "p2").waitMinutes, null);
  // 既存の合計の形は変えない
  assert.deepEqual(report.totals, { booked: 7, arrived: 5, initial: 1, revisit: 4, walkIn: 1, cancelled: 1, absent: 1 });
});

test("empty period gives zero counts and null medians (shown as 0件 / 対象なし, not as an error)", () => {
  const report = withBillingBacklog(buildVisitReport([], RANGE), summarizeBillingBacklog([], []));
  assert.equal(report.metrics.uniquePatients, 0);
  assert.deepEqual(report.metrics.wait, { medianMinutes: null, count: 0, excluded: 0 });
  assert.deepEqual(report.metrics.doctors, []);
  assert.deepEqual(report.metrics.hours, []);
  assert.equal(report.billing.status, "ok");
  assert.deepEqual([report.billing.unsent, report.billing.blocked, report.billing.dates.length], [0, 0, 0]);
  assert.ok(report.days.every((day) => day.unsent === 0));
});

test("billing backlog that could not be read is marked as an error, not as zero", () => {
  const report = withBillingBacklog(buildVisitReport([], RANGE), null);
  assert.deepEqual(report.billing, { status: "error" });
  assert.ok(report.days.every((day) => day.unsent === null));
});

test("median and consult start helpers", () => {
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([1, 9, 3, 7]), 5);
  assert.equal(consultStartOf({ checkedInAt: "", statusHistory: [{ status: "in_consult", at: "2026-11-02T00:00:00Z" }] }), "");
  assert.equal(consultStartOf({ checkedInAt: "2026-11-02T00:00:00Z", statusHistory: [{ status: "in_consult", at: "2026-11-02T00:05:00Z" }, { status: "in_consult", at: "2026-11-02T00:30:00Z" }] }), "2026-11-02T00:05:00Z", "first consult start");
});

function encounter(id, { date = "2026-11-02", status = "finalized", number = "0001", quantity = 1, versionCount = 1 } = {}) {
  return {
    encounterId: id,
    encounterDate: date,
    status,
    patientId: `p_${id}`,
    patientSnapshot: { patientId: `p_${id}`, displayName: `患者${id}`, primaryPatientNumber: number },
    visitType: "revisit",
    versionCount,
    content: { orders: [], prescriptions: [{ rpId: `rp_${id}`, kind: "drop", name: "点眼A", eye: "ou", quantity, unit: "本", timesPerDay: 4 }], diagnoses: [] }
  };
}

function handoffFor(handoffId, date, encounters, extra = {}) {
  return {
    handoffId,
    date,
    createdAt: `${date}T08:00:00.000Z`,
    encounters: encounters.map((item) => ({
      encounterId: item.encounterId,
      version: item.versionCount,
      visitType: item.visitType,
      items: [{ category: "処方", code: "", name: "点眼A", eye: "ou", quantity: 1, unit: "本", days: null, route: "院外", usage: "1日4回", note: "" }]
    })),
    ...extra
  };
}

test("billing backlog counts unsent (pending + changed) and blocked encounters per day", () => {
  const sent = encounter("e1");
  const pending = encounter("e2");
  const noNumber = encounter("e3", { number: "" });
  const changed = encounter("e4", { date: "2026-11-03", quantity: 2, versionCount: 2 });
  const cancelledHandoff = encounter("e5", { date: "2026-11-03" });
  const draft = encounter("e6", { date: "2026-11-03", status: "draft" });
  const handoffs = [
    handoffFor("h1", "2026-11-02", [sent]),
    handoffFor("h2", "2026-11-03", [{ ...changed, versionCount: 1 }]),
    handoffFor("h3", "2026-11-03", [cancelledHandoff], { cancellations: [{ encounterId: "e5", at: "2026-11-03T09:00:00.000Z" }] })
  ];
  const backlog = summarizeBillingBacklog([sent, pending, noNumber, changed, cancelledHandoff, draft], handoffs);
  assert.deepEqual({ ...backlog, dates: undefined }, { finalized: 5, drafts: 1, unsent: 4, changed: 1, blocked: 1, dates: undefined });
  assert.deepEqual(backlog.dates.map((row) => [row.date, row.unsent, row.changed, row.blocked]), [["2026-11-02", 2, 0, 1], ["2026-11-03", 2, 1, 0]]);
  // 患者情報で番号を入れたあとは連携できる（最新の患者情報で見る）
  const fixed = summarizeBillingBacklog([noNumber], [], new Map([["p_e3", { primaryPatientNumber: "0003" }]]));
  assert.equal(fixed.blocked, 0);
  const report = withBillingBacklog(buildVisitReport([], RANGE), backlog);
  assert.deepEqual(report.days.slice(0, 3).map((day) => [day.date, day.unsent, day.billingBlocked]), [["2026-11-02", 2, 1], ["2026-11-03", 2, 0], ["2026-11-04", 0, 0]]);
});

test("loadBillingBacklog reads the range and looks up current patients only for unsent encounters", async () => {
  const lookups = [];
  const eyeStore = {
    listEncountersInRange: async (orgId, from, to) => {
      assert.deepEqual([orgId, from, to], ["org", "2026-11-02", "2026-11-08"]);
      return [encounter("e1"), encounter("e2", { number: "" })];
    },
    listBillingHandoffsInRange: async () => [handoffFor("h1", "2026-11-02", [encounter("e1")])]
  };
  const platformStore = { getPatient: async (orgId, patientId) => { lookups.push(patientId); return { primaryPatientNumber: patientId === "p_e2" ? "0002" : "" }; } };
  const backlog = await loadBillingBacklog({ eyeStore, platformStore, orgId: "org", from: "2026-11-02", to: "2026-11-08" });
  assert.deepEqual([backlog.unsent, backlog.blocked], [1, 0]);
  assert.deepEqual(lookups.sort(), ["p_e1", "p_e2"].sort(), "only patients on days with unsent encounters");
});
