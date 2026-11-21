import assert from "node:assert/strict";
import { test } from "node:test";
import { appointmentFor, billingRows, changedFields, countByState, diffChips, diffItems, groupByCategory, itemSummary, receptionStatusOf, selectableRows, sentLabelOf } from "../lib/billing-diff.js";

const exam = (name, extra = {}) => ({ category: "検査", code: name, name, eye: "ou", quantity: 1, unit: "回", days: null, route: "", usage: "", note: "", ...extra });
const drop = (name, extra = {}) => ({ category: "処方", code: "", name, eye: "ou", quantity: 2, unit: "本", days: null, route: "院外", usage: "1日1回", note: "", ...extra });

test("summarises items by category in a fixed order, skipping empty ones", () => {
  assert.equal(itemSummary([drop("A"), exam("B"), exam("C"), { category: "文書", name: "診断書" }]), "検査2 処方1 文書1");
  assert.equal(itemSummary([]), "");
  assert.deepEqual(groupByCategory([drop("A"), exam("B")]).map((group) => group.category), ["検査", "処方"]);
});

test("diffs added, removed, changed and unchanged items without relying on order", () => {
  const previous = [drop("ラタノプロスト"), exam("眼圧検査"), exam("視力検査")];
  const current = [exam("視力検査"), exam("眼圧検査", { eye: "ou", note: "再検" }), drop("チモロール")];
  const rows = diffItems(previous, current);
  assert.deepEqual(rows.map((row) => `${row.kind}:${(row.current || row.previous).name}`), [
    "same:視力検査", "changed:眼圧検査", "added:チモロール", "removed:ラタノプロスト"
  ]);
  assert.deepEqual(diffChips(rows).map((chip) => chip.label), ["変更 眼圧検査", "+チモロール", "−ラタノプロスト"]);
});

test("pairs duplicates of the same drug by exact match first, then counts the rest", () => {
  const previous = [drop("ヒアレイン", { usage: "1日4回" }), drop("ヒアレイン", { usage: "1日2回" })];
  const current = [drop("ヒアレイン", { usage: "1日2回" })];
  const rows = diffItems(previous, current);
  assert.deepEqual(rows.map((row) => `${row.kind}:${(row.current || row.previous).usage}`), ["same:1日2回", "removed:1日4回"]);
  assert.deepEqual(diffItems([], [drop("A")]).map((row) => row.kind), ["added"]);
  assert.deepEqual(diffItems([drop("A", { eye: "od" })], [drop("A", { eye: "os" })]).map((row) => row.kind), ["added", "removed"], "a different eye is a different item");
  assert.deepEqual(diffItems([exam("A", { days: null })], [exam("A", { days: undefined })]).map((row) => row.kind), ["same"]);
});

test("billing rows follow the reception order and know each patient's appointment", () => {
  const appointments = [
    { appointmentId: "a1", patientId: "p1", status: "done", queueNumber: 2, checkedInAt: "2026-11-09T01:00:00Z" },
    { appointmentId: "a2", patientId: "p2", status: "checkout", queueNumber: 1, checkedInAt: "2026-11-09T00:30:00Z" },
    { appointmentId: "a3", patientId: "p2", status: "cancelled", queueNumber: null },
    { appointmentId: "a4", patientId: "p4", status: "absent", queueNumber: 3 }
  ];
  const day = {
    encounters: [
      { encounterId: "e1", patient: { patientId: "p1" }, handoff: { state: "handed_off" }, items: [], finalizedAt: "2026-11-09T02:00:00Z" },
      { encounterId: "e2", patient: { patientId: "p2" }, handoff: { state: "pending" }, items: [], finalizedAt: "2026-11-09T03:00:00Z" },
      { encounterId: "e3", patient: { patientId: "p3" }, handoff: { state: "changed" }, items: [], finalizedAt: "2026-11-09T01:00:00Z" }
    ],
    drafts: [{ encounterId: "e4", patientId: "p4", patientSnapshot: { patientId: "p4" }, updatedAt: "2026-11-09T04:00:00Z" }]
  };
  const rows = billingRows(day, appointments);
  assert.deepEqual(rows.map((row) => row.key), ["e2", "e1", "e3", "e4"], "queue number first, then rows without a visit by time");
  assert.deepEqual(rows.map((row) => row.state), ["pending", "handed_off", "changed", "draft"]);
  assert.equal(rows[0].appointment.appointmentId, "a2", "the waiting-for-checkout visit, not the cancelled one");
  assert.equal(rows[3].appointment, null, "an absent visit is not used");
  assert.deepEqual(countByState(rows), { all: 4, pending: 1, changed: 1, handed_off: 1, draft: 1 });
  assert.equal(appointmentFor("", appointments), null);
  assert.equal(appointmentFor("p1", [...appointments, { appointmentId: "a5", patientId: "p1", status: "checkout" }]).appointmentId, "a5");
  assert.deepEqual(billingRows(null, appointments), []);
});

// 2026-11-21 #73: 変更の印は「変更」。薬の名前は半角。変わった値だけを強調するための項目
test("diff chips say 変更, show drug names half-width, and list only the changed fields", () => {
  const rows = diffItems([drop("チモロール点眼液０．５％", { quantity: 1 })], [drop("チモロール点眼液０．５％", { quantity: 2 }), exam("ＯＣＴ")]);
  assert.deepEqual(diffChips(rows).map((chip) => chip.label), ["変更 チモロール点眼液0.5%", "+ＯＣＴ"], "only drug names are normalised");
  assert.deepEqual(changedFields(rows[0].previous, rows[0].current), ["quantity"]);
  assert.deepEqual(changedFields(drop("A"), drop("A", { usage: "1日2回", note: "" })), ["usage"]);
  assert.deepEqual(changedFields(null, drop("A")), []);
});

// #69 来院前の患者は出さない。#58 再計待は該当のカルテだけ。#54 見えない行・止まる行は選ばない
test("billing rows hide charts of patients not arrived yet, keep 再計待 on the changed chart only, and select only visible rows", () => {
  const appointments = [
    { appointmentId: "a1", patientId: "p1", status: "done", displayStatus: "rebill_waiting", queueNumber: 1, checkedInAt: "2026-11-21T00:00:00Z" },
    { appointmentId: "a2", patientId: "p2", status: "booked", queueNumber: null, time: "15:00" },
    { appointmentId: "a3", patientId: "p3", status: "checkout", queueNumber: 2, checkedInAt: "2026-11-21T00:10:00Z" }
  ];
  const day = {
    encounters: [
      { encounterId: "e1", patient: { patientId: "p1" }, handoff: { state: "changed" }, items: [] },
      { encounterId: "e3", patient: { patientId: "p3" }, handoff: { state: "pending" }, items: [] },
      { encounterId: "e5", patient: { patientId: "p5" }, handoff: { state: "pending" }, items: [], blockers: [{ code: "patient_number_missing" }] }
    ],
    drafts: [
      { encounterId: "e2", patientId: "p2", patientSnapshot: {} },
      { encounterId: "e4", patientId: "p1", patientSnapshot: {}, sheet: { index: 2, total: 2 } }
    ]
  };
  const rows = billingRows(day, appointments);
  assert.deepEqual(rows.map((row) => row.key).sort(), ["e1", "e3", "e4", "e5"], "the booked patient's prepared chart is not listed");
  const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));
  assert.equal(receptionStatusOf(byKey.e1), "rebill_waiting");
  assert.equal(receptionStatusOf(byKey.e4), "done", "the second chart of the same visit shows the plain status");
  assert.equal(receptionStatusOf(byKey.e5), "");
  assert.deepEqual(selectableRows(rows, null).map((row) => row.key), ["e3"], "blocked rows are never selected");
  assert.deepEqual(selectableRows(rows, "changed"), [], "rows hidden by the filter are not selectable");
  const arrived = billingRows(day, [...appointments.slice(0, 1), { ...appointments[1], status: "in_consult", checkedInAt: "2026-11-21T01:00:00Z" }]);
  assert.ok(arrived.some((row) => row.key === "e2"), "once the patient arrives, the chart is listed");
});

// #72 カルテの「送信」は送信済みの時刻を出す
test("the chart's send button says when it was sent", () => {
  assert.equal(sentLabelOf(null).label, "送信");
  assert.equal(sentLabelOf({ state: "pending" }).label, "送信");
  assert.equal(sentLabelOf({ state: "handed_off", at: "2026-11-21T05:17:00.000Z" }).label, "送信済み 14:17");
  assert.deepEqual(sentLabelOf({ state: "handed_off", at: "2026-11-21T05:17:00.000Z" }).lines, ["送信済み", "14:17"], "the narrow tile shows it on two lines");
  assert.equal(sentLabelOf({ state: "changed", at: "2026-11-21T05:17:00.000Z" }).state, "changed");
});
