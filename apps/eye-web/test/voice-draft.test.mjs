import { strict as assert } from "node:assert";
import test from "node:test";
import {
  allImported, applyVoiceDraft, evidenceLines, importableFields, isStaleSession, mergeImported, nextVisitPlan, parseNextVisitWeeks, speakerLabel, speakersOf, voiceSteps
} from "../lib/voice-draft.js";

test("進み具合: 録音中 → 文字起こし → 下書き → できた", () => {
  const states = (phase, status) => voiceSteps(phase, status).map((step) => step.state).join(",");
  assert.equal(states("recording", "recording"), "active,todo,todo");
  assert.equal(states("paused", "recording"), "active,todo,todo");
  assert.equal(states("uploading", "recording"), "done,active,todo");
  assert.equal(states("transcribing", "transcribing"), "done,active,todo");
  assert.equal(states("idle", "drafting"), "done,done,active");
  assert.equal(states("done", "ready"), "done,done,done");
  assert.deepEqual(voiceSteps("idle", "transcribing").map((step) => step.label), ["録音", "文字起こし", "下書き"]);
});

const empty = () => ({ chiefComplaint: "", history: "", findingsText: "", assessment: "", plan: "", counselling: {}, nextVisit: {}, findings: { od: { anterior: "清明" }, os: {} } });

const draft = {
  chiefComplaint: "右眼のかすみ",
  history: "1か月前から",
  findings: "前房清明",
  assessment: "白内障",
  plan: "点眼継続",
  counselling: "手術の説明をした",
  nextVisit: "4週後",
  evidence: { chiefComplaint: [1], findings: [3, 9] }
};

test("parseNextVisitWeeks: N週・全角・漢数字。幅・週N回・範囲外は null", () => {
  assert.equal(parseNextVisitWeeks("4週後"), 4);
  assert.equal(parseNextVisitWeeks("４週間後に再診"), 4);
  assert.equal(parseNextVisitWeeks("二週間後"), 2);
  assert.equal(parseNextVisitWeeks("十二週"), 12);
  assert.equal(parseNextVisitWeeks("1.5週"), 1.5);
  assert.equal(parseNextVisitWeeks("2〜3週後"), null);
  assert.equal(parseNextVisitWeeks("2、3週"), null);
  assert.equal(parseNextVisitWeeks("週2回通院"), null);
  assert.equal(parseNextVisitWeeks("1か月後"), null);
  assert.equal(parseNextVisitWeeks("200週"), null);
  assert.equal(parseNextVisitWeeks("2週後か4週後"), null);
  assert.equal(parseNextVisitWeeks(""), null);
});

test("nextVisitPlan: 週が空なら週に入れ、ほかの言葉があれば方針にも残す", () => {
  assert.deepEqual(nextVisitPlan("4週後", {}), { weeks: 4, planText: "" });
  assert.deepEqual(nextVisitPlan("2週間後に再診", {}), { weeks: 2, planText: "" });
  assert.deepEqual(nextVisitPlan("4週後 視野検査", {}), { weeks: 4, planText: "次回: 4週後 視野検査" });
  // 週が入っていれば週は変えず、方針へ
  assert.deepEqual(nextVisitPlan("4週後", { nextVisit: { intervalWeeks: 8 } }), { weeks: null, planText: "次回: 4週後" });
  assert.deepEqual(nextVisitPlan("1か月後", {}), { weeks: null, planText: "次回: 1か月後" });
  assert.deepEqual(nextVisitPlan("", {}), { weeks: null, planText: "" });
});

test("applyVoiceDraft: 各欄の行き先（所見は自由記載、説明は説明・同意のメモ、次回は週）", () => {
  const result = applyVoiceDraft(empty(), draft, importableFields(draft));
  assert.equal(result.content.chiefComplaint, "右眼のかすみ");
  assert.equal(result.content.history, "1か月前から");
  assert.equal(result.content.findingsText, "前房清明");
  assert.deepEqual(result.content.findings, { od: { anterior: "清明" }, os: {} }, "structured findings are untouched");
  assert.equal(result.content.assessment, "白内障");
  assert.equal(result.content.plan, "点眼継続");
  assert.deepEqual(result.content.counselling, { note: "手術の説明をした" });
  assert.equal(result.content.nextVisit.intervalWeeks, 4);
  assert.deepEqual(result.changed.sort(), ["assessment", "chiefComplaint", "counselling", "findingsText", "history", "nextVisit", "plan"].sort());
  assert.deepEqual(result.imported, ["chiefComplaint", "history", "findings", "assessment", "plan", "counselling", "nextVisit"]);
});

test("applyVoiceDraft: 入力済みの欄には末尾に足し、同じ文は重ねない", () => {
  const current = { ...empty(), plan: "点眼継続", chiefComplaint: "かすみ", counselling: { topics: ["surgery"], note: "前回説明" } };
  const result = applyVoiceDraft(current, draft, ["plan", "chiefComplaint", "counselling"]);
  assert.equal(result.content.plan, "点眼継続");
  assert.equal(result.content.chiefComplaint, "かすみ\n右眼のかすみ");
  assert.deepEqual(result.content.counselling, { topics: ["surgery"], note: "前回説明\n手術の説明をした" });
  assert.deepEqual(result.changed.sort(), ["chiefComplaint", "counselling"]);
  assert.deepEqual(result.imported, ["chiefComplaint", "plan", "counselling"], "plan counts as imported even when nothing was added");
});

test("applyVoiceDraft: 次回は週が入っていれば方針に「次回: …」。setWeeks=false でも方針へ", () => {
  const filled = { ...empty(), nextVisit: { intervalWeeks: 8, planItems: [{ code: "va" }] }, plan: "点眼継続" };
  const result = applyVoiceDraft(filled, { nextVisit: "4週後" }, ["nextVisit"]);
  assert.equal(result.content.nextVisit.intervalWeeks, 8);
  assert.equal(result.content.plan, "点眼継続\n次回: 4週後");
  assert.deepEqual(result.changed, ["plan"]);
  const declined = applyVoiceDraft(empty(), { nextVisit: "4週後" }, ["nextVisit"], { setWeeks: false });
  assert.equal(declined.content.nextVisit.intervalWeeks, undefined);
  assert.equal(declined.content.plan, "次回: 4週後");
  const both = applyVoiceDraft({ ...empty(), nextVisit: { planItems: [{ code: "vf" }] } }, { nextVisit: "4週後 視野検査" }, ["nextVisit"]);
  assert.deepEqual(both.content.nextVisit, { planItems: [{ code: "vf" }], intervalWeeks: 4 });
  assert.equal(both.content.plan, "次回: 4週後 視野検査");
});

test("applyVoiceDraft: 空の欄・選ばなかった欄は触らない。元の content は変えない", () => {
  const current = empty();
  const snapshot = JSON.stringify(current);
  const result = applyVoiceDraft(current, { ...draft, history: "  " }, ["history", "assessment"]);
  assert.equal(result.content.history, "");
  assert.equal(result.content.chiefComplaint, "");
  assert.deepEqual(result.imported, ["assessment"]);
  assert.equal(JSON.stringify(current), snapshot);
});

test("取り込み済みの合わせ方・すべて取り込んだかの判定", () => {
  assert.deepEqual(mergeImported(["plan"], ["chiefComplaint", "plan"]), ["chiefComplaint", "plan"]);
  assert.equal(allImported(draft, ["chiefComplaint", "history", "findings", "assessment", "plan", "counselling"]), false);
  assert.equal(allImported(draft, importableFields(draft)), true);
  assert.equal(allImported({ plan: "" }, []), false, "an empty draft is never 'all imported'");
});

test("根拠の行・話者の名前", () => {
  const session = { transcript: [{ i: 1, speaker: "1", text: "どうされました" }, { i: 3, speaker: "2", text: "右がかすみます" }, { i: 9, speaker: "1", text: "前房はきれい" }], draft };
  assert.deepEqual(evidenceLines(session, "findings").map((line) => line.i), [3, 9]);
  assert.deepEqual(evidenceLines(session, "plan"), []);
  assert.equal(speakerLabel("1", { 1: "doctor" }), "医師");
  assert.equal(speakerLabel("2", { 1: "doctor" }), "話者2");
  assert.deepEqual(speakersOf(session.transcript), ["1", "2"]);
  // 下書きで話し手を付け直した書き起こし（4 = スタッフ）
  const relabeled = { 1: "doctor", 2: "patient", 3: "family", 4: "staff" };
  assert.equal(speakerLabel("4", relabeled), "スタッフ");
  assert.deepEqual(speakersOf([{ speaker: "4" }, { speaker: "1" }, { speaker: "2" }]), ["1", "2", "4"]);
});

test("止まった文字起こし: transcribing / drafting のまま 6 分を超えたら止まっている", () => {
  const now = Date.parse("2026-11-29T10:00:00.000Z");
  assert.equal(isStaleSession({ status: "transcribing", updatedAt: "2026-11-29T09:53:59.000Z" }, now), true);
  assert.equal(isStaleSession({ status: "drafting", updatedAt: "2026-11-29T09:55:00.000Z" }, now), false);
  assert.equal(isStaleSession({ status: "ready", updatedAt: "2026-11-29T09:00:00.000Z" }, now), false);
  assert.equal(isStaleSession({ status: "transcribing" }, now), false);
  assert.equal(isStaleSession(null, now), false);
});


test("数値の警告をまとめる・話者の一覧", async () => {
  const { numberWarningLines, speakerSummary } = await import("../lib/voice-draft.js");
  const lines = numberWarningLines([
    { text: "22", eye: "R", status: "missing" },
    { text: "16", eye: "L", status: "missing" },
    { text: "21", eye: "R", examValue: "22", status: "mismatch" },
    { text: "0.7", eye: "R", status: "missing" }
  ]);
  assert.deepEqual(lines, ["「右 21」検査の値と違います（検査：右 22）", "検査の欄に記録がありません：右 22・左 16・右 0.7"]);
  assert.deepEqual(numberWarningLines([{ text: "18", eye: null, status: "missing" }]), ["「18」検査の欄に記録がありません"]);
  assert.deepEqual(numberWarningLines([]), []);
  const speakers = speakerSummary([
    { i: 0, speaker: "1", text: "どうですか" },
    { i: 1, speaker: "4", text: "眼圧は22です" },
    { i: 2, speaker: "2", text: "少し霞みます" },
    { i: 3, speaker: "1", text: "続けましょう" }
  ]);
  assert.deepEqual(speakers.map((item) => [item.name, item.speaker, item.lines, item.first]), [["声A", "1", 2, "どうですか"], ["声B", "4", 1, "眼圧は22です"], ["声C", "2", 1, "少し霞みます"]]);
});
