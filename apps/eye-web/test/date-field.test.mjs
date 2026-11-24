import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkDateText, dateErrorsReducer } from "../lib/date-field.js";

// #114: 読めない日付・今日より後の日付は、黙って元に戻さず、欄の下に直し方を出して親のフォームを止める
const today = "2026-11-24";

test("a readable date inside the range passes", () => {
  assert.deepEqual(checkDateText("2026/11/01", { max: today, today }), { iso: "2026-11-01", error: "" });
  assert.deepEqual(checkDateText("1124", { max: today, today }), { iso: "2026-11-24", error: "" });
  assert.deepEqual(checkDateText("", { today }), { iso: "", error: "" }, "an optional field may be empty");
});

test("an unreadable date is an error with an example", () => {
  for (const text of ["2026/11/0", "abc", "2026/13/01", "2026/02/30"]) {
    const result = checkDateText(text, { max: today, today });
    assert.equal(result.iso, "", text);
    assert.equal(result.error, "日付を読めません（例：2026/11/24）", text);
  }
});

test("a date after max is an error (today, or a given day)", () => {
  assert.deepEqual(checkDateText("2026/12/01", { max: today, today }), { iso: "", error: "今日までの日付にしてください" });
  assert.equal(checkDateText("2026/12/01", { max: "2026-11-30", today }).error, "2026/11/30までの日付にしてください");
  assert.equal(checkDateText("2026/10/01", { min: "2026-11-01", today }).error, "2026/11/01以降の日付にしてください");
});

test("an empty required field is an error", () => {
  assert.equal(checkDateText("  ", { required: true, today }).error, "日付を入れてください");
});

test("the form sees any field that is wrong until it is fixed", () => {
  let state = {};
  state = dateErrorsReducer(state, ["from", "今日までの日付にしてください"]);
  state = dateErrorsReducer(state, ["to", ""]);
  assert.deepEqual(Object.keys(state), ["from"]);
  const same = dateErrorsReducer(state, ["from", "今日までの日付にしてください"]);
  assert.equal(same, state, "no new object when nothing changed (no extra render)");
  state = dateErrorsReducer(state, ["from", ""]);
  assert.deepEqual(state, {});
});

test("the date field keeps the typed text and reports invalid to the form", () => {
  const source = readFileSync(new URL("../components/date-input.js", import.meta.url), "utf8");
  // 欄を離れても、誤りがあれば打った文字を残す（元の値へ戻すのは、誤りが無いときだけ）
  const blur = source.slice(source.indexOf("function blur()"), source.indexOf("function openPicker()"));
  assert.match(blur, /if \(error\) \{[^}]*setShown\(true\);\s*return;/u);
  assert.match(source, /setCustomValidity\(error\)/u);
  assert.match(source, /reportRef\.current\?\.\(error\)/u);
  assert.match(source, /role="alert">\{error\}/u);
  // 集計・予約・文書は、誤りのあいだ送らない
  const report = readFileSync(new URL("../components/settings-report.js", import.meta.url), "utf8");
  assert.match(report, /disabled=\{busy \|\| Boolean\(rangeError\) \|\| dates\.any\}/u);
  assert.match(report, /onInvalidChange=\{dates\.track\("from"\)\}/u);
  const booking = readFileSync(new URL("../components/appointment-dialog.js", import.meta.url), "utf8");
  assert.match(booking, /if \(dates\.any\) return;/u);
  const letter = readFileSync(new URL("../components/document-editor.js", import.meta.url), "utf8");
  assert.match(letter, /code: "issue-date", level: "blocker"/u);
});

test("the date field is wide enough for 10 characters and the calendar mark (#115)", () => {
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.date-input \.date-input-text\.input-date \{\s*width: calc\(10\.5ch \+ 44px\);/u);
});
