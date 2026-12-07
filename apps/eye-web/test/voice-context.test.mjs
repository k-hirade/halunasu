import { strict as assert } from "node:assert";
import test from "node:test";
import { ageBand, buildVoiceContext, CONTEXT_FIELD_MAX, examContext, prescriptionHint } from "../lib/voice-context.js";
import { checkVoiceNumbers } from "@halunasu/eye-core";
import {
  applyVoiceDraft, doctorEditBase, doctorEditText, draftField, draftText, effectiveDraft, evidenceLines, hasNewerDraft, importableFields, numberWarningText, unchangedFields
} from "../lib/voice-draft.js";

const content = {
  chiefComplaint: "右眼のかすみ",
  history: "",
  findingsText: "前回と著変なし",
  assessment: "緑内障 経過観察",
  plan: "点眼継続",
  counselling: { note: "点眼の仕方を説明" },
  nextVisit: { intervalWeeks: 4, note: "視野検査" },
  prescriptions: [
    { kind: "eye_drop", name: "キサラタン点眼液０．００５％", eye: "ou", timesPerDay: 1, usage: "就寝前", quantity: 1, unit: "本", days: 28 },
    { kind: "comment", text: "※メモ" }
  ],
  exam: {
    od: { vaUncorrected: "0.7", vaCorrected: "1.2", iop: 22, refraction: { sphere: -1.5, cylinder: -0.5, axis: 180 } },
    os: { vaUncorrected: "1.0", iop: 16 }
  }
};
const previous = {
  chiefComplaint: "定期", findingsText: "前回と著変なし", plan: "点眼継続", nextVisit: { intervalWeeks: 8 },
  prescriptions: [{ kind: "eye_drop", name: "チモプトール", eye: "od", timesPerDay: 2 }]
};

test("カルテの中身: 欄ごとの current / previous、薬・病名・検査の値・年代・性別。氏名・番号・生年月日は入れない", () => {
  const patient = { displayName: "山田 太郎", primaryPatientNumber: "12345", birthDate: "1952-05-01", sex: "male", address: "東京都" };
  const context = buildVoiceContext({
    content, previous, patient, encounterDate: "2026-12-07",
    diagnoses: [{ name: "緑内障", eye: "ou", status: "active" }, { name: "結膜炎", eye: "os", status: "resolved" }, { name: "白内障" }]
  });
  assert.deepEqual(Object.keys(context.fields), ["chiefComplaint", "history", "findings", "assessment", "plan", "counselling", "nextVisit"]);
  assert.deepEqual(context.fields.chiefComplaint, { current: "右眼のかすみ", previous: "定期" });
  assert.deepEqual(context.fields.findings, { current: "前回と著変なし", previous: "前回と著変なし" });
  assert.deepEqual(context.fields.counselling, { current: "点眼の仕方を説明", previous: "" });
  assert.deepEqual(context.fields.nextVisit, { current: "4週後 視野検査", previous: "8週後" });
  assert.deepEqual(context.prescriptions, ["キサラタン点眼液0.005% 両眼 1日1回 就寝前", "チモプトール 右眼 1日2回"]);
  assert.deepEqual(context.diagnoses, ["緑内障（両眼）", "白内障"]);
  assert.deepEqual(context.exam.iop, { R: "22", L: "16" });
  assert.equal(context.exam.va.R, "0.7（1.2）");
  assert.equal(context.exam.refraction.R, "S-1.50 C-0.50 Ax180°");
  assert.equal(context.exam.refraction.L, "");
  assert.equal(context.ageBand, "70代");
  assert.equal(context.sex, "male");
  const text = JSON.stringify(context);
  for (const secret of ["山田", "12345", "1952", "東京都"]) assert.ok(!text.includes(secret), `no identifier ${secret}`);
});

test("カルテの中身: 空でも形はそろう。長い欄は切り詰める", () => {
  const context = buildVoiceContext({});
  assert.deepEqual(context.fields.plan, { current: "", previous: "" });
  assert.deepEqual(context.prescriptions, []);
  assert.deepEqual(context.exam, { va: { R: "", L: "" }, iop: { R: "", L: "" }, refraction: { R: "", L: "" } });
  assert.equal(context.ageBand, "");
  assert.equal(context.sex, "");
  const long = buildVoiceContext({ content: { plan: "あ".repeat(5000) } });
  assert.equal(long.fields.plan.current.length, CONTEXT_FIELD_MAX);
  assert.equal(ageBand("2020-01-01", "2026-12-07"), "10歳未満");
  assert.equal(ageBand("1930-01-01", "2026-12-07"), "90代");
  assert.equal(prescriptionHint({ kind: "comment", name: "x" }), "");
  assert.deepEqual(examContext({ od: { iop: 0 } }).iop, { R: "0", L: "" });
});

const exam = { va: { R: "0.7（1.2）", L: "1.0" }, iop: { R: "22", L: "16" }, refraction: { R: "S-1.50 C-0.50 Ax180°", L: "" } };

test("数値の照合（@halunasu/eye-core）: 画面が作る検査の値（examContext）とつないで使える", () => {
  const fromChart = buildVoiceContext({ content }).exam;
  assert.deepEqual(checkVoiceNumbers("眼圧 右22 左16 mmHg。視力 右0.7（1.2）", fromChart), []);
  const [iop] = checkVoiceNumbers("眼圧 右21 左16", fromChart);
  assert.equal(iop.status, "mismatch");
  assert.equal(iop.eye, "R");
  assert.equal(iop.examValue, "22");
  assert.equal(numberWarningText(iop), "「右 21」検査の値と違います（検査：右 22）");
  const [missing] = checkVoiceNumbers("左 S-2.00", exam);
  assert.equal(missing.status, "missing");
  assert.equal(numberWarningText(missing), "「左 S-2.00」検査の欄に記録がありません");
  assert.deepEqual(checkVoiceNumbers("点眼は1日4回、4週後に再診", exam), [], "other numbers are not checked");
});

test("下書きの欄: 新しい形（add・conflicts・unchanged・evidence）と前の形（文字列）を同じに読む", () => {
  const draft = {
    chiefComplaint: { add: "右眼のかすみ", conflicts: [], unchanged: false, evidence: [1] },
    findings: { add: "", conflicts: [{ text: "左眼の充血", reason: "メモは右眼" }, "単なる文"], unchanged: false, evidence: [3] },
    assessment: { add: "", conflicts: [], unchanged: true, evidence: [] },
    plan: { add: "  点眼継続  ", unchanged: false }
  };
  assert.deepEqual(draftField(draft, "findings").conflicts, [{ text: "左眼の充血", reason: "メモは右眼" }, { text: "単なる文", reason: "" }]);
  assert.equal(draftText(draft, "plan"), "点眼継続");
  assert.deepEqual(importableFields(draft), ["chiefComplaint", "plan"]);
  assert.deepEqual(unchangedFields(draft), ["assessment"]);
  const session = { transcript: [{ i: 1, text: "a" }, { i: 3, text: "c" }], draft };
  assert.deepEqual(evidenceLines(session, "findings").map((line) => line.i), [3]);
  const legacy = { chiefComplaint: "右眼のかすみ", plan: "", evidence: { chiefComplaint: [1] } };
  assert.deepEqual(draftField(legacy, "chiefComplaint"), { add: "右眼のかすみ", conflicts: [], unchanged: false, evidence: [1] });
  assert.deepEqual(importableFields(legacy), ["chiefComplaint"]);
  assert.deepEqual(evidenceLines({ transcript: session.transcript, draft: legacy }, "chiefComplaint").map((line) => line.i), [1]);
  assert.deepEqual(unchangedFields(legacy), []);
  // 取り込みは直した文で
  const flat = effectiveDraft(draft, { chiefComplaint: "右眼のかすみ（夜間）" });
  assert.equal(flat.chiefComplaint, "右眼のかすみ（夜間）");
  assert.equal(flat.plan, "点眼継続");
  const result = applyVoiceDraft({ chiefComplaint: "" }, flat, ["chiefComplaint"]);
  assert.equal(result.content.chiefComplaint, "右眼のかすみ（夜間）");
});

test("医師の直し・新しい内容の知らせ・数値の警告の文", () => {
  assert.equal(doctorEditText({ doctorEdits: { plan: { text: "A", editedAt: "x" } } }, "plan"), "A");
  assert.equal(doctorEditText({ doctorEdits: { plan: "B" } }, "plan"), "B");
  assert.equal(doctorEditText({}, "plan"), null);
  assert.equal(doctorEditBase({ doctorEdits: { plan: { text: "A", aiText: "AI の文" } } }, "plan"), "AI の文");
  assert.equal(doctorEditBase({ doctorEdits: { plan: "B" } }, "plan"), null);
  assert.equal(hasNewerDraft({ touched: true, base: "古い", add: "新しい" }), true);
  assert.equal(hasNewerDraft({ touched: true, base: "同じ", add: "同じ" }), false);
  assert.equal(hasNewerDraft({ touched: false, base: "古い", add: "新しい" }), false, "untouched fields simply follow the AI text");
  assert.equal(hasNewerDraft({ touched: true, base: "古い", add: "" }), false);
  assert.equal(numberWarningText({ text: "21", eye: "R", examValue: "22", status: "mismatch" }), "「右 21」検査の値と違います（検査：右 22）");
  assert.equal(numberWarningText({ text: "18", eye: null, examValue: null, status: "missing" }), "「18」検査の欄に記録がありません");
});
