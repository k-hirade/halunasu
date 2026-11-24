// replicate-2（admin）: 利用者の役割・仮のパスワード・経営データ集計の CSV・文書の前文の置き換え。
import assert from "node:assert/strict";
import { test } from "node:test";
import { billingBacklogView, csvText, dailyReportRows, doctorReportRows, formatMinutes, formatRate, monthlyReportRows, nextProductRoles, rangeDays, reportRangeFromSearch, reportRangeUrl, reportViewState, setPreamble, stripNewIds, temporaryPassword, visitReportRows } from "../lib/admin.js";
import { parseLetter, setSectionText } from "../lib/letter.js";

test("product roles keep other products and unknown eye roles, and toggle the administrator right", () => {
  const member = { productRoles: { eye: ["doctor", "admin", "beta_tester"], fee: ["clerk"] } };
  assert.deepEqual(nextProductRoles(member, { roles: ["orthoptist", "nurse"], admin: false }), { fee: ["clerk"], eye: ["orthoptist", "nurse", "beta_tester"] });
  assert.deepEqual(nextProductRoles(null, { roles: ["doctor"], admin: true }), { eye: ["doctor", "admin"] });
  assert.deepEqual(nextProductRoles(member, { roles: ["unknown"], admin: true }).eye, ["beta_tester", "admin"]);
});

test("temporary passwords are 14 characters with upper, lower and digits and no confusable letters", () => {
  for (let index = 0; index < 50; index += 1) {
    const password = temporaryPassword();
    assert.equal(password.length, 14);
    assert.match(password, /[A-Z]/u);
    assert.match(password, /[a-z]/u);
    assert.match(password, /\d/u);
    assert.doesNotMatch(password, /[01OIlo]/u);
  }
  assert.equal(temporaryPassword(() => new Uint8Array(14)).length, 14, "fixed bytes still satisfy the rules");
});

test("report CSV has a BOM, escapes cells and neutralises formulas", () => {
  const report = {
    totals: { booked: 2, arrived: 1, initial: 1, revisit: 0, walkIn: 0, cancelled: 1, absent: 0 },
    days: [{ date: "2026-11-01", booked: 2, arrived: 1, initial: 1, revisit: 0, walkIn: 0, cancelled: 1, absent: 0 }],
    months: [{ month: "2026-11", arrived: 1, initial: 1, revisit: 0, cancelled: 1, absent: 0, openDays: 1 }],
    visits: [{ date: "2026-11-01", queueNumber: 1, time: "09:30", checkedInAt: "2026-11-01T00:35:00.000Z", patientNumber: "000123", patientName: "=HYPERLINK(\"x\")", purpose: "初診", walkIn: false, status: "診察待", department: "", doctorMemberId: "m1", receptionMemo: "右眼, かすみ" }]
  };
  const csv = csvText(visitReportRows(report, { doctors: { m1: "院長" }, includeMemo: true }));
  assert.ok(csv.startsWith("﻿日付,受付番号"));
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/u);
  assert.match(csv, /,09:35,/u, "check-in time is shown in Japan time");
  assert.match(csv, /"右眼, かすみ",,\r\n$/u, "new columns (consult start, wait) come after the memo, keeping the old positions");
  assert.match(csv, /,院長,/u);
  assert.equal(csvText([["-3"]]), "﻿-3\r\n", "negative numbers are not treated as formulas");
  assert.deepEqual(dailyReportRows(report).at(-1).slice(0, 8), ["合計", 2, 1, 1, 0, 0, 1, 0]);
  assert.equal(monthlyReportRows(report)[1][0], "2026-11");
  assert.equal(visitReportRows(report)[0].includes("受付メモ"), false, "memo column only when asked");
  assert.equal(rangeDays("2026-01-01", "2026-12-31"), 365);
});

// #128: 既存の列はそのままの位置で、新しい列は右端。待ち時間・会計連携の残り・医師別
const OLD_DAILY = ["日付", "予約", "来院", "初診", "再診ほか", "予約なし来院", "取消", "不在"];
const OLD_MONTHLY = ["月", "来院", "初診", "再診ほか", "取消", "不在", "来院のあった日数"];
const OLD_VISITS = ["日付", "受付番号", "予約時刻", "受付時刻", "患者番号", "氏名", "目的", "予約なし", "状態", "診療科", "医師"];

function metricsReport(billing = { status: "ok", unsent: 3, blocked: 1, changed: 1, dates: [{ date: "2026-11-02", unsent: 3, blocked: 1, changed: 1 }] }) {
  return {
    range: { from: "2026-11-02", to: "2026-11-03" },
    totals: { booked: 4, arrived: 3, initial: 1, revisit: 2, walkIn: 1, cancelled: 1, absent: 0 },
    metrics: {
      uniquePatients: 2, booked: 4, bookedArrived: 2, cancelled: 1, absent: 0,
      wait: { medianMinutes: 12.5, count: 2, excluded: 1 },
      weekdays: [], hours: [], unknownHour: 0,
      doctors: [{ doctorMemberId: "m1", arrived: 2, initial: 1, revisit: 1, waitMedianMinutes: 12.5, waitCount: 2, waitExcluded: 0 }, { doctorMemberId: "", arrived: 1, initial: 0, revisit: 1, waitMedianMinutes: null, waitCount: 0, waitExcluded: 1 }, { doctorMemberId: "gone", arrived: 0, initial: 0, revisit: 0, waitMedianMinutes: null, waitCount: 0, waitExcluded: 0 }]
    },
    billing,
    days: [
      { date: "2026-11-02", weekday: 1, booked: 3, arrived: 3, initial: 1, revisit: 2, walkIn: 1, cancelled: 0, absent: 0, waitMedianMinutes: 12.5, waitCount: 2, waitExcluded: 1, unsent: billing.status === "ok" ? 3 : null, billingBlocked: billing.status === "ok" ? 1 : null },
      { date: "2026-11-03", weekday: 2, booked: 1, arrived: 0, initial: 0, revisit: 0, walkIn: 0, cancelled: 1, absent: 0, waitMedianMinutes: null, waitCount: 0, waitExcluded: 0, unsent: billing.status === "ok" ? 0 : null, billingBlocked: billing.status === "ok" ? 0 : null }
    ],
    months: [{ month: "2026-11", arrived: 3, initial: 1, revisit: 2, cancelled: 1, absent: 0, openDays: 1, uniquePatients: 2, booked: 4, bookedArrived: 2, waitMedianMinutes: 12.5 }],
    visits: [{ date: "2026-11-02", queueNumber: 1, time: "09:30", checkedInAt: "2026-11-02T00:35:00.000Z", consultStartedAt: "2026-11-02T00:50:00.000Z", waitMinutes: 15, patientNumber: "1", patientName: "a", purpose: "初診", walkIn: false, status: "会計済", department: "", doctorMemberId: "m1" }]
  };
}

test("report CSVs keep the old columns in place and append the new ones", () => {
  const report = metricsReport();
  const daily = dailyReportRows(report);
  assert.deepEqual(daily[0].slice(0, 8), OLD_DAILY);
  assert.deepEqual(daily[0].slice(8), ["曜日", "待ち時間中央値（分）", "待ち時間の対象", "待ち時間の除外", "会計連携 未送信", "会計連携 連携できない"]);
  assert.deepEqual(daily[1].slice(8), ["月", 12.5, 2, 1, 3, 1]);
  assert.deepEqual(daily[2].slice(8), ["火", "", 0, 0, 0, 0], "no wait samples → empty cell, not 0");
  assert.deepEqual(daily.at(-1).slice(8), ["", 12.5, 2, 1, 3, 1]);
  const monthly = monthlyReportRows(report);
  assert.deepEqual(monthly[0].slice(0, 7), OLD_MONTHLY);
  assert.deepEqual(monthly[0].slice(7), ["実患者数", "予約", "予約来院", "予約来院率（%）", "待ち時間中央値（分）"]);
  assert.deepEqual(monthly[1].slice(7), [2, 4, 2, 50, 12.5]);
  const visits = visitReportRows(report, { doctors: { m1: "院長" } });
  assert.deepEqual(visits[0].slice(0, 11), OLD_VISITS);
  assert.deepEqual(visits[0].slice(11), ["診察開始時刻", "待ち時間（分）"]);
  assert.deepEqual(visits[1].slice(10), ["院長", "09:50", 15]);
  const withMemo = visitReportRows(report, { includeMemo: true });
  assert.deepEqual(withMemo[0].slice(11), ["受付メモ", "診察開始時刻", "待ち時間（分）"], "memo keeps its old position");
  assert.deepEqual(doctorReportRows(report, { doctors: { m1: "院長" } }), [
    ["医師", "来院", "初診", "再診ほか", "待ち時間中央値（分）", "待ち時間の対象", "待ち時間の除外"],
    ["院長", 2, 1, 1, 12.5, 2, 0],
    ["未設定", 1, 0, 1, "", 0, 1],
    ["（一覧にない医師）", 0, 0, 0, "", 0, 0]
  ]);
  // 会計連携の残りを読めなかったときは空（0 と取り違えない）
  const failed = dailyReportRows(metricsReport({ status: "error" }));
  assert.deepEqual(failed[1].slice(12), ["", ""]);
  assert.deepEqual(failed.at(-1).slice(12), ["", ""]);
});

test("report view states keep not-yet-run, zero, fetch error and partial billing error apart", () => {
  assert.equal(reportViewState({ result: null, error: "", busy: false }), "idle");
  assert.equal(reportViewState({ result: null, error: "", busy: true }), "busy");
  assert.equal(reportViewState({ result: null, error: "集計を取得できませんでした。", busy: false }), "error");
  const zero = { report: { totals: { booked: 0, arrived: 0, initial: 0, revisit: 0, walkIn: 0, cancelled: 0, absent: 0 } } };
  assert.equal(reportViewState({ result: zero, error: "", busy: false }), "empty");
  assert.equal(reportViewState({ result: { report: metricsReport() }, error: "", busy: false }), "ready");
  assert.deepEqual(billingBacklogView(metricsReport()), { state: "some", text: "3件", unsent: 3, blocked: 1, changed: 1, dates: [{ date: "2026-11-02", unsent: 3, blocked: 1, changed: 1 }], first: "2026-11-02" });
  assert.equal(billingBacklogView(metricsReport({ status: "ok", unsent: 0, blocked: 0, changed: 0, dates: [] })).text, "0件");
  assert.equal(billingBacklogView(metricsReport({ status: "error" })).text, "取得できなかった");
  assert.equal(billingBacklogView(null).state, "error");
  assert.equal(formatRate(2, 4), "50%");
  assert.equal(formatRate(1, 3), "33.3%");
  assert.equal(formatRate(0, 0), "—", "no bookings → no rate, not 0%");
  assert.equal(formatMinutes(null), "—");
  assert.equal(formatMinutes(0), "0分");
});

test("the report period round-trips through the URL so Back restores it", () => {
  assert.deepEqual(reportRangeFromSearch("?from=2026-11-01&to=2026-11-24"), { from: "2026-11-01", to: "2026-11-24" });
  assert.equal(reportRangeFromSearch("?from=2026-11-01"), null);
  assert.equal(reportRangeFromSearch("?from=x&to=2026-11-24"), null);
  assert.equal(reportRangeFromSearch(""), null);
  const url = reportRangeUrl({ pathname: "/settings", search: "?from=2026-10-01&to=2026-10-31&x=1", hash: "#report" }, { from: "2026-11-01", to: "2026-11-24" });
  assert.equal(url, "/settings?from=2026-11-01&to=2026-11-24&x=1#report");
  assert.deepEqual(reportRangeFromSearch(url.slice(url.indexOf("?"), url.indexOf("#"))), { from: "2026-11-01", to: "2026-11-24" });
});

test("new rows lose their temporary id before saving", () => {
  assert.deepEqual(stripNewIds([{ labelId: "new_abc", name: "a" }, { labelId: "erlb_1", name: "b" }], "labelId"), [{ labelId: "", name: "a" }, { labelId: "erlb_1", name: "b" }]);
});

test("field-by-field document editing rewrites only its own part of the body", () => {
  const body = "前文です。\n\n【傷病名】\n・白内障\n\n【紹介目的】\n手術\n\n【既往歴】\nなし";
  const changed = setSectionText(body, "傷病名", "・右眼 白内障\n・左眼 白内障");
  assert.equal(parseLetter(changed).sections[0].text, "・右眼 白内障\n・左眼 白内障");
  assert.equal(parseLetter(changed).sections[2].text, "なし");
  const preamble = setPreamble(changed, "いつもお世話になっております。");
  assert.equal(parseLetter(preamble).preamble, "いつもお世話になっております。");
  assert.equal(parseLetter(preamble).sections.length, 3);
  assert.equal(parseLetter(setPreamble(preamble, "")).preamble, "");
  assert.equal(setPreamble("", "あいさつ"), "あいさつ");
});
