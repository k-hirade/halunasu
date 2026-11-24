// UX 3（カルテ）: ガイドのチップの行き先、処方の束の 1 行表示、見出しの操作を減らしたことの約束。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { groupRps } from "@halunasu/eye-core";
import { chartGuide } from "../lib/chart-guide.js";
import { rpItemLabels, rpNeedsReview, rpSummary } from "../lib/rp-compact.js";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("guide chips say which order category and which field they open", () => {
  const guide = chartGuide({});
  const byId = Object.fromEntries(guide.map((item) => [item.id, item]));
  assert.equal(byId.rx.category, "drug", "処方 → 右は投薬");
  assert.equal(byId.orders.category, "procedure", "処置 → 右は処置");
  assert.equal(byId.plan.field, "plan", "方針 → 評価・方針の欄を開く");
  assert.equal(byId.complaint.category, undefined);
});

test("jumpTo focuses the field and switches the right pane; the guide sits outside the scrolling head", () => {
  const editor = source("../components/encounter-editor.js");
  const jump = editor.slice(editor.indexOf("function jumpTo(item)"), editor.indexOf("function copyFrom("));
  assert.match(jump, /openCategory\(item\.category\)/u);
  assert.match(jump, /openFindingsField\(item\.field\)/u);
  assert.match(jump, /target\.focus\(\)/u);
  // ガイドは .chart-head の外（中央の直下）にあり、CSS で sticky
  const head = editor.slice(editor.indexOf('<div className="chart-head">'), editor.indexOf('<nav aria-label="カルテガイド"'));
  assert.equal((head.match(/<div/gu) || []).length, (head.match(/<\/div>/gu) || []).length, "the guide nav comes after .chart-head closes");
  assert.match(source("../app/styles/chart-main.css"), /\.chart-guide \{[^}]*position: sticky;/u);
  assert.match(source("../components/chart-findings.js"), /export function openFindingsField\(key\)/u);
});

test("the banner opens the 副作用等 and 病名 tabs", () => {
  const banner = source("../components/patient-banner.js");
  assert.match(banner, /onOpenLeft\("allergy"\)/u);
  assert.match(banner, /onOpenLeft\("diagnoses"\)/u);
  assert.match(source("../components/encounter-editor.js"), /onOpenLeft=\{openLeft\}/u);
  assert.match(source("../components/encounter-panels.js"), /\{ id: "allergy", label: "副作用等"/u);
});

const rx = (patch) => ({ kind: "eye_drop", rpId: "rp1", name: "ラタノプロスト点眼液", eye: "ou", timesPerDay: 1, quantity: 1, unit: "本", route: "outside", ...patch });

test("a checked Rp collapses to one line like 両 1日4回 3本 院外", () => {
  const [group] = groupRps([rx({ timesPerDay: 4, quantity: 3 })]);
  assert.equal(rpNeedsReview(group), false);
  assert.equal(rpSummary(group), "両 1日4回 3本 院外");
  assert.deepEqual(rpItemLabels(group), ["ラタノプロスト点眼液"]);
  const [inside] = groupRps([rx({ eye: "od", usage: "就寝前", route: "inside", days: 14 })]);
  assert.equal(rpSummary(inside), "R 1日1回 就寝前 1本 14日 院内");
  // 2 剤の束は名前ごとに数量を出し、まとめには数量を入れない
  const [pair] = groupRps([rx({}), rx({ name: "チモロール点眼液", quantity: 2 }), { kind: "comment", rpId: "rp1", text: "後発品変更不可" }]);
  assert.deepEqual(rpItemLabels(pair), ["ラタノプロスト点眼液 1本", "チモロール点眼液 2本"]);
  assert.equal(rpSummary(pair), "両 1日1回 院外");
  const [injection] = groupRps([{ kind: "injection", rpId: "rp2", name: "アフリベルセプト", eye: "os", days: 1, quantity: 1 }]);
  assert.equal(rpSummary(injection), "L 1回");
  assert.equal(rpNeedsReview(injection), false);
});

test("Rps that still need a check stay open", () => {
  const needs = (patch) => rpNeedsReview(groupRps([rx(patch)])[0]);
  assert.equal(needs({ carriedOver: true }), true, "引継の未確認");
  assert.equal(needs({ timesPerDay: null, usage: "" }), true, "用法なし");
  assert.equal(needs({ quantity: null }), true, "数量なし");
  assert.equal(needs({ eye: "" }), true, "点眼の眼なし");
  assert.equal(needs({ name: "" }), true, "薬剤名なし");
  assert.equal(needs({ kind: "oral", eye: "", quantity: 7 }), false, "内服は眼が無くてよい");
  assert.equal(rpNeedsReview(groupRps([{ kind: "comment", rpId: "c", text: "x" }])[0]), true, "コメントだけの束");
  const chartRp = source("../components/chart-rp.js");
  assert.match(chartRp, /const compact = editable && !open && !needsReview && !justAdded && !selected;/u, "追加したばかり・選択中も開いたまま");
});

test("headings lose A−/A＋ and the trash buttons; one 「＋欄を追加」 menu", () => {
  const findings = source("../components/chart-findings.js");
  assert.doesNotMatch(findings, /A−|A＋|文字を大きく|halunasu-eye-findings-font/u);
  assert.equal((findings.match(/<PlusIcon \/>欄を追加/gu) || []).length, 1);
  assert.doesNotMatch(findings, /className="add-chip" data-open/u, "追加の欄は 1 つずつのチップにしない");
  assert.match(findings, /<ColumnMoreMenu label="主訴・所見のその他の操作">/u);
  const chartRp = source("../components/chart-rp.js");
  assert.match(chartRp, /<ColumnMoreMenu label="処置・行為のその他の操作">/u);
  assert.doesNotMatch(chartRp, /aria-label="処置・行為をすべて消す" className="col-tool"/u);
});

test("次回 is one line; the table, presets and memo sit behind ［検査▾］", () => {
  const chartRp = source("../components/chart-rp.js");
  const plan = chartRp.slice(chartRp.indexOf("export function NextPlan("));
  const head = plan.slice(plan.indexOf('<div className="rp-plan-head">'), plan.indexOf("<CarriedMark"));
  assert.match(head, /plan-exam-toggle/u);
  assert.match(head, /closedNote/u, "休診日の注意は残す");
  assert.match(head, /\{bookAction\}/u, "予約を取るは残す");
  assert.doesNotMatch(head, /plan-presets|plan-table|>採用</u);
  const panel = plan.slice(plan.indexOf("examOpen ? ("));
  for (const part of ["plan-table", "plan-all", "plan-presets", "予定に足す検査", "次回のメモ"]) assert.ok(panel.includes(part), part);
});

test("non-clickable labels in the chart lose the pill frame", () => {
  const css = source("../app/styles/chart-main.css");
  const rule = css.slice(css.indexOf(".chart-head .chart-tab,"), css.indexOf("}", css.indexOf(".chart-head .chart-tab,")));
  for (const selector of [".chart-head .save-state", ".chart-head .tag", ".carried-mark .tag", ".rp-row .rx-carried-tag"]) assert.ok(rule.includes(selector), selector);
  assert.match(rule, /border-color: transparent;/u);
  assert.match(rule, /background: none;/u);
});
