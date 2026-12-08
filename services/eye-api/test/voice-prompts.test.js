// 2026-12-07.3 の指示文: 書き起こしの役割の印（医/患/家/ス）の読み取り、下書きの要求の大きさ（費用の見張り）、
// カルテの文脈の詰め方（空の欄・今と同じ前回・長い文・処方と病名の名前だけ）、話し手の直しの補い。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateVoiceContext, VOICE_DRAFT_FIELDS } from "../../../packages/eye-contracts/src/index.js";
import { completeSpeakerMap } from "../src/voice.js";
import { parseTranscript } from "../src/voice-engine.js";
import {
  buildDraftRequest,
  buildTranscriptionRequest,
  clipMiddle,
  draftTextLength,
  mergeVoiceContext,
  speakerMark,
  transcriptionTextLength,
  VOICE_DRAFT_FIELD_CHARS,
  VOICE_DRAFT_TEXT_BUDGET
} from "../src/voice-prompts.js";

const { scenarios } = JSON.parse(readFileSync(new URL("../../../audio_treatment/eye/scripts.json", import.meta.url), "utf8"));
const ROLE_NUMBER = { doctor: "1", patient: "2", family: "3", staff: "4" };

// evaluate.mjs --context both と同じ形（前回の写し＋今日のメモ）
function scenarioRequest(scenario) {
  const source = scenario.context || {};
  const fields = {};
  for (const field of VOICE_DRAFT_FIELDS) {
    const previous = source.previous?.[field] || "";
    const memo = source.memo?.[field] || "";
    fields[field] = { current: [previous, memo].filter(Boolean).join("\n"), previous };
  }
  const context = mergeVoiceContext({ ageBand: "70代", sex: "男性" }, validateVoiceContext({ fields, prescriptions: source.prescriptions, diagnoses: source.diagnoses, exam: source.exam }));
  const transcript = scenario.lines.map(([role, text], i) => ({ i, segment: Math.floor(i / 4), speaker: ROLE_NUMBER[role], role, text }));
  return buildDraftRequest({ transcript, speakerRoles: { 1: "doctor", 2: "patient", 3: "family", 4: "staff" }, context });
}

test("transcript parsing reads role marks (医/患/家/ス and long forms) and still reads the old numeric labels", () => {
  assert.deepEqual(parseTranscript("医: 今日は\n患：右眼が\nかすみます\n家: 付き添いです\nス: 眼圧は右22です\n看護師: 次は視野です\n医師: はい\n\n患者: （不明）"), [
    { i: 0, speaker: "1", role: "doctor", text: "今日は" },
    { i: 1, speaker: "2", role: "patient", text: "右眼が" },
    { i: 2, speaker: "2", role: "patient", text: "かすみます" },
    { i: 3, speaker: "3", role: "family", text: "付き添いです" },
    { i: 4, speaker: "4", role: "staff", text: "眼圧は右22です" },
    { i: 5, speaker: "4", role: "staff", text: "次は視野です" },
    { i: 6, speaker: "1", role: "doctor", text: "はい" },
    { i: 7, speaker: "2", role: "patient", text: "（不明）" }
  ]);
  // 古い指示の番号（全角も）・4 番も読む。印のない最初の行は医師の番号
  assert.deepEqual(parseTranscript("前置き\n1: 今日は\n２：右眼が\n4: 眼圧です\n医:"), [
    { i: 0, speaker: "1", text: "前置き" },
    { i: 1, speaker: "1", text: "今日は" },
    { i: 2, speaker: "2", text: "右眼が" },
    { i: 3, speaker: "4", text: "眼圧です" }
  ]);
  // 文の途中の「医:」などは印として読まない（行の先頭だけ）
  assert.deepEqual(parseTranscript("医: 説明は 患: のあとです"), [{ i: 0, speaker: "1", role: "doctor", text: "説明は 患: のあとです" }]);
});

test("speaker marks: the doctor's role table wins, then the line's role, then the number rule (1 医 2 患 3 家 4 ス)", () => {
  assert.equal(speakerMark({ speaker: "2", role: "patient" }, { 2: "family" }), "家");
  assert.equal(speakerMark({ speaker: "1", role: "doctor" }), "医");
  assert.equal(speakerMark({ speaker: "4" }), "ス");
  assert.equal(speakerMark({ speaker: "3" }, { 1: "doctor" }), "家");
  assert.equal(speakerMark({ speaker: "9" }), "9");
});

test("cost guard: the transcription instruction is no longer than 2026-12-07.2 (290 chars; text 567 with 2 previous lines and 2 hints)", () => {
  const body = buildTranscriptionRequest({
    audioBase64: "",
    mimeType: "audio/webm",
    previousLines: [{ speaker: "1", role: "doctor", text: "今日はどうされましたか。" }, { speaker: "2", role: "patient", text: "右眼がかすみます。" }],
    hints: ["ラタノプロスト", "緑内障"]
  });
  assert.ok(body.systemInstruction.parts[0].text.length <= 290, `instruction ${body.systemInstruction.parts[0].text.length}`);
  assert.ok(transcriptionTextLength(body) <= 567, `text ${transcriptionTextLength(body)}`);
  assert.match(body.contents[0].parts.at(-1).text, /^直前の発言（話し手の参考。書かない）:\n医: 今日はどうされましたか。\n患: 右眼がかすみます。\n/u);
});

test("cost guard: the draft request (instruction + reference + chart, without the transcript) stays under the budget for every test script", () => {
  // 2026-12-07.2 では glaucoma-followup で 2,637 字（指示 2,097 字）。2026-12-07.3 は 1,297 字（指示 1,008 字）
  const sizes = scenarios.map((scenario) => [scenario.slug, draftTextLength(scenarioRequest(scenario))]);
  for (const [slug, size] of sizes) assert.ok(size <= VOICE_DRAFT_TEXT_BUDGET, `${slug}: ${size} > ${VOICE_DRAFT_TEXT_BUDGET}`);
  const glaucoma = scenarioRequest(scenarios.find((scenario) => scenario.slug === "glaucoma-followup"));
  assert.ok(glaucoma.systemInstruction.parts[0].text.length <= 1100, `instruction ${glaucoma.systemInstruction.parts[0].text.length}`);
  // 書き起こしは送る（文の長さの計算から除くだけ）
  assert.match(glaucoma.contents[0].parts[0].text, /書き起こし:\n\[0\] 医: こんにちは。/u);
  assert.match(glaucoma.contents[0].parts[0].text, /\[8\] ス: 先生、今日の眼圧は/u);
});

test("cost guard: a very large chart (7 long fields, 30 prescriptions, 30 diagnoses) is capped per field and per list", () => {
  const long = "前回からの経過。".repeat(60);
  const fields = Object.fromEntries(VOICE_DRAFT_FIELDS.map((field) => [field, { current: `${long}今日のメモ`, previous: long }]));
  const context = mergeVoiceContext({}, validateVoiceContext({
    fields,
    prescriptions: Array.from({ length: 30 }, (_, index) => `テスト薬${index}点眼液 両眼 1日${(index % 4) + 1}回`),
    diagnoses: Array.from({ length: 30 }, (_, index) => `病名その${index}`)
  }));
  const body = buildDraftRequest({ transcript: [{ i: 0, speaker: "1", role: "doctor", text: "こんにちは" }], context });
  const text = body.contents[0].parts[0].text;
  // 2026-12-07.2 では約 10,000 字。各欄 300 字 × 今・前回 × 7 欄 ＋ 指示で 6,000 字まで
  assert.ok(draftTextLength(body) <= 6000, `${draftTextLength(body)}`);
  for (const line of text.split("\n").filter((item) => /^(?:今|前回): /u.test(item))) {
    assert.ok(line.replace(/^(?:今|前回): /u, "").length <= VOICE_DRAFT_FIELD_CHARS, line.length);
  }
  // 末尾（今日のメモ）は残る
  assert.match(text, /今: 前回からの経過。[^\n]*…（略）…[^\n]*今日のメモ\n/u);
  // 処方・病名は名前だけ 15 件
  assert.match(text, /処方: テスト薬0点眼液、[^\n]*テスト薬14点眼液\n/u);
  assert.ok(!text.includes("テスト薬15") && !text.includes("1日1回"));
  assert.ok(text.includes("病名その14") && !text.includes("病名その15"));
});

test("chart section: empty fields are not sent, an identical previous is one short line, no context and an empty chart are one line each", () => {
  const fields = Object.fromEntries(VOICE_DRAFT_FIELDS.map((field) => [field, { current: "", previous: "" }]));
  fields.plan = { current: "点眼継続", previous: "点眼継続" };
  fields.history = { current: "", previous: "経過観察" };
  fields.findings = { current: "眼圧 右18\n視野 右上方低下", previous: "眼圧 右18" };
  // Do カルテのときだけ前回の記載を送る（Do でなければ今の記載だけ）
  const text = buildDraftRequest({ transcript: [], context: { fields, doChart: true } }).contents[0].parts[0].text;
  const plain = buildDraftRequest({ transcript: [], context: { fields } });
  assert.ok(!plain.contents[0].parts[0].text.includes("前回"), "no previous without the Do flag");
  assert.ok(!/■history/u.test(plain.contents[0].parts[0].text), "a field with only the previous text is not sent without the Do flag");
  assert.ok(!plain.systemInstruction.parts[0].text.includes("Do カルテ"));
  assert.match(buildDraftRequest({ transcript: [], context: { fields, doChart: true } }).systemInstruction.parts[0].text, /このカルテは Do カルテ/u);
  assert.match(text, /■history\n今: （空）\n前回: 経過観察\n/u);
  assert.match(text, /■findings\n今: 眼圧 右18\n視野 右上方低下\n前回: 眼圧 右18\n/u);
  assert.match(text, /■plan\n今: 点眼継続\n前回: 今と同じ\n/u);
  assert.ok(!/■(?:chiefComplaint|assessment|counselling|nextVisit)/u.test(text));
  assert.ok(!text.startsWith("参考"), "no reference block when there is nothing to tell");
  assert.match(buildDraftRequest({ transcript: [], context: {} }).contents[0].parts[0].text, /^カルテの今の記載: 渡されていない/u);
  const empty = Object.fromEntries(VOICE_DRAFT_FIELDS.map((field) => [field, { current: "", previous: "" }]));
  assert.match(buildDraftRequest({ transcript: [], context: { fields: empty } }).contents[0].parts[0].text, /^カルテの今の記載: すべての欄が空/u);
});

test("clipMiddle keeps the head and the tail within the limit", () => {
  assert.equal(clipMiddle("短い文", 300), "短い文");
  const clipped = clipMiddle(`${"あ".repeat(400)}${"い".repeat(400)}`, 300);
  assert.equal(clipped.length, 300);
  assert.match(clipped, /^あ+…（略）…い+$/u);
  assert.equal(clipped.indexOf("…"), Math.ceil((300 - "…（略）…".length) * 2 / 3));
});

test("completeSpeakerMap fills the lines the draft did not name from the role table, then the line's role", () => {
  const lines = [
    { i: 0, speaker: "1", role: "doctor" },
    { i: 1, speaker: "2", role: "patient" },
    { i: 2, speaker: "2" },
    { i: 3, speaker: "9" }
  ];
  assert.deepEqual(completeSpeakerMap(lines, {}, { 1: "doctor" }), {}, "no fixes → nothing to relabel");
  assert.deepEqual(completeSpeakerMap(lines, { 0: "family" }, { 1: "doctor", 2: "patient" }), { 0: "family", 1: "patient", 2: "patient" });
  assert.deepEqual(completeSpeakerMap(lines, { 3: "staff" }, { 2: "family" }), { 0: "doctor", 1: "family", 2: "family", 3: "staff" });
});
