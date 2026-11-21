// ux2-chart: オーダー欄の区分の振り分け、検査依頼の初期選択と項目ごとの眼、眼鏡処方の要約。
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ORDER_CATALOG } from "@halunasu/eye-contracts";
import { examRequestItems, examRequestRows, examRequestSummary, initialExamPicks } from "../lib/exam-request.js";
import { opticalSummaryLines } from "../lib/optical-summary.js";
import { learnedOrderCategory, orderCatalogCategory } from "../lib/order-categories.js";

test("each catalog item shows in exactly one order category, and 硝子体内注射 is under 注射 only", () => {
  const categoriesOf = (item) => ["exam", "procedure", "injection", "surgery", "imaging", "consult"].filter((id) => orderCatalogCategory(item) === id);
  for (const item of DEFAULT_ORDER_CATALOG) assert.equal(categoriesOf(item).length, 1, item.name);
  const ivi = DEFAULT_ORDER_CATALOG.find((item) => item.name === "硝子体内注射");
  assert.equal(orderCatalogCategory(ivi), "injection");
  assert.equal(orderCatalogCategory({ code: "va", kind: "exam" }), "exam");
  assert.equal(orderCatalogCategory({ code: "dilation", kind: "procedure" }), "procedure");
});

test("learning bundles are split by the master section, so 手術・画像・診察 get their frequently used items", () => {
  const sections = { "150263010": "K282", "170011810": "E200", "111000110": "A000", "160072410": "D256", "140000610": "J000", "130003610": "G016" };
  const sectionOf = (code) => sections[code] || "";
  const bundle = (row) => ({ rows: [row, { kind: "comment", text: "x" }] });
  assert.equal(learnedOrderCategory(bundle({ kind: "procedure", name: "水晶体再建術", procedureCode: "150263010" }), { sectionOf }), "surgery");
  assert.equal(learnedOrderCategory(bundle({ kind: "exam", name: "画像診断", procedureCode: "170011810" }), { sectionOf }), "imaging");
  assert.equal(learnedOrderCategory(bundle({ kind: "procedure", name: "再診料", procedureCode: "111000110" }), { sectionOf }), "consult");
  assert.equal(learnedOrderCategory(bundle({ kind: "exam", name: "精密眼底検査", procedureCode: "160072410" }), { sectionOf }), "exam");
  assert.equal(learnedOrderCategory(bundle({ kind: "procedure", name: "硝子体内注射", procedureCode: "130003610" }), { sectionOf }), "injection");
  // 院内カタログの行（コードは va・ivi など）はカタログの区分
  assert.equal(learnedOrderCategory(bundle({ kind: "procedure", name: "硝子体内注射", code: "ivi" }), { catalog: DEFAULT_ORDER_CATALOG }), "injection");
  assert.equal(learnedOrderCategory(bundle({ kind: "exam", name: "視力検査", code: "va" }), { catalog: DEFAULT_ORDER_CATALOG }), "exam");
  // マスターの区分がまだ引けていない行は、行の種類で分ける
  assert.equal(learnedOrderCategory(bundle({ kind: "procedure", name: "不明", procedureCode: "999999999" }), { sectionOf }), "procedure");
  assert.equal(learnedOrderCategory({ rows: [] }), "");
});

test("the exam request starts from the previous chart's exams with their eyes, and each item keeps its own eye", () => {
  const exams = examRequestItems(DEFAULT_ORDER_CATALOG);
  assert.ok(exams.some((item) => item.code === "dilation"), "dilation can be requested");
  assert.ok(!exams.some((item) => item.code === "ivi"));
  const previousOrders = [
    { kind: "exam", code: "va", name: "視力検査", eye: "ou", status: "performed" },
    { kind: "exam", code: "vf_static", name: "静的視野検査", eye: "od", status: "performed" },
    { kind: "exam", code: "oct_disc", name: "OCT（視神経乳頭）", eye: "os", status: "cancelled" },
    { kind: "exam", code: "iop", name: "眼圧検査", eye: "ou", status: "performed" },
    { kind: "comment", rpId: "r", text: "メモ" },
    { kind: "exam", name: "マスターの検査", procedureCode: "160072410", eye: "ou", status: "performed" }
  ];
  const picks = initialExamPicks(exams, previousOrders, new Set(["iop"]));
  assert.deepEqual([...picks], [["va", "ou"], ["vf_static", "od"]], "cancelled, already planned and non-catalog orders are left out");
  picks.set("va", "os");
  const rows = examRequestRows(exams, picks);
  assert.deepEqual(rows.map((row) => [row.code, row.eye]), [["va", "os"], ["vf_static", "od"]]);
  assert.equal(examRequestSummary(rows), "視力検査（左眼）・静的視野検査（右眼）");
  assert.equal(initialExamPicks(exams, null, new Set()).size, 0);
  assert.deepEqual(examRequestRows([{ code: "x", name: "眼を問わない", requiresEye: false }], new Map([["x", "ou"]])).map((row) => row.eye), [""]);
});

test("the glasses prescription column shows one line per eye (the 7-column table opens in a wide dialog)", () => {
  assert.deepEqual(opticalSummaryLines({ type: "glasses", od: { sphere: -2, cylinder: -0.5, axis: 180, add: 2, va: "1.2" }, os: {} }), ["R S-2.00 C-0.50 Ax180 ADD+2.00 VA1.2", "L —"]);
  assert.deepEqual(opticalSummaryLines({ type: "contact", od: { sphere: -3, bc: 8.6, dia: 14.2, product: "ワンデー" }, os: { sphere: 0 } }), ["R S-3.00 BC8.6 DIA14.2 ワンデー", "L S0.00"]);
});
