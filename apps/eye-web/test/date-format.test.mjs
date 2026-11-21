import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDate, formatDateCompact, formatEraDate, parseDateInput } from "../lib/format.js";

// 画面の日付は 2026/11/21 に、紙は和暦にそろえる（#96・#99）
test("screen dates use one format and never a two-digit year", () => {
  assert.equal(formatDate("2026-08-04"), "2026/08/04");
  assert.equal(formatDateCompact("2026-08-04", "2026-11-21"), "08/04");
  assert.equal(formatDateCompact("2025-08-04", "2026-11-21"), "2025/08/04");
  assert.equal(formatDateCompact("", "2026-11-21"), "");
  assert.doesNotMatch(formatDateCompact("2019-01-02", "2026-11-21"), /^\d{2}\/\d{2}\/\d{2}$/u);
});

test("letters use the Japanese era", () => {
  assert.equal(formatEraDate("2026-11-21"), "令和8年11月21日");
  assert.equal(formatEraDate("1950-01-02"), "昭和25年1月2日");
});

test("a typed date is read in the common forms and checked", () => {
  const today = "2026-11-21";
  for (const text of ["2026/11/21", "2026-11-21", "2026.11.21", "20261121", "2026年11月21日", "２０２６／１１／２１", "11/21", "1121", " 2026/11/21 "]) {
    assert.equal(parseDateInput(text, today), "2026-11-21", text);
  }
  assert.equal(parseDateInput("2026/2/3", today), "2026-02-03");
  assert.equal(parseDateInput("2/3", today), "2026-02-03");
  for (const text of ["", "2026/02/30", "2026/13/01", "11/21/2026", "abc", "202611"]) {
    assert.equal(parseDateInput(text, today), "", text);
  }
});
