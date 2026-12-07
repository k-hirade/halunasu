// 音声 → 下書きの入力検証と、AI の出力の整形。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyVoiceTranscriptFixes,
  auditEventCategory,
  isNumberOnlyFix,
  normalizeVoiceTranscriptFixes,
  VOICE_DEFAULT_SPEAKER_ROLES,
  VOICE_ROLE_SPEAKERS,
  isVoiceConsentActive,
  normalizeVoiceDraft,
  normalizeVoiceMimeType,
  validateCreateVoiceSessionInput,
  validateFinishVoiceSessionInput,
  validateUpdateVoiceSessionInput,
  validateVoiceChunkInput,
  validateVoiceConsentInput,
  validateVoiceContext,
  validateVoiceContextInput,
  validateVoiceSegmentIndex,
  isLegacyVoiceDraft,
  voiceChunkFileName,
  VOICE_CONTEXT_LIMITS,
  VOICE_DRAFT_FIELDS,
  VOICE_MAX_CHUNKS
} from "../src/index.js";

test("mime types are normalized to webm/mp4 and others are refused", () => {
  assert.equal(normalizeVoiceMimeType("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(normalizeVoiceMimeType("AUDIO/MP4"), "audio/mp4");
  assert.equal(normalizeVoiceMimeType("audio/wav"), "");
  assert.deepEqual(validateCreateVoiceSessionInput({ mimeType: "audio/webm;codecs=opus" }), { mimeType: "audio/webm", segmented: false });
  assert.deepEqual(validateCreateVoiceSessionInput({ mimeType: "audio/mp4", segmented: true }), { mimeType: "audio/mp4", segmented: true });
  assert.throws(() => validateCreateVoiceSessionInput({ mimeType: "audio/mp4", segmented: "yes" }), /segmented/u);
  assert.throws(() => validateCreateVoiceSessionInput({ mimeType: "video/webm" }), /mimeType/u);
  assert.equal(voiceChunkFileName(3, "audio/mp4"), "0003.mp4");
});

test("consent input must be a boolean and active means not withdrawn", () => {
  assert.deepEqual(validateVoiceConsentInput({ consented: false }), { consented: false });
  assert.throws(() => validateVoiceConsentInput({ consented: "yes" }), /consented/u);
  assert.equal(isVoiceConsentActive(null), false);
  assert.equal(isVoiceConsentActive({ consentedAt: "2026-11-29T00:00:00Z", withdrawnAt: null }), true);
  assert.equal(isVoiceConsentActive({ consentedAt: "2026-11-29T00:00:00Z", withdrawnAt: "2026-11-30T00:00:00Z" }), false);
});

test("chunk and finish inputs are bounded (20 minutes)", () => {
  assert.deepEqual(validateVoiceChunkInput({ index: 0, contentType: "audio/webm;codecs=opus" }), { index: 0, contentType: "audio/webm" });
  assert.throws(() => validateVoiceChunkInput({ index: VOICE_MAX_CHUNKS, contentType: "audio/webm" }), /index/u);
  assert.throws(() => validateVoiceChunkInput({ index: 1.5, contentType: "audio/webm" }), /index/u);
  assert.deepEqual(validateFinishVoiceSessionInput({ chunkCount: 2, durationSec: 59.6 }), { chunkCount: 2, durationSec: 60, context: null });
  assert.equal(validateFinishVoiceSessionInput({ chunkCount: 2, durationSec: 1, context: { fields: { plan: { current: "点眼継続" } } } }).context.fields.plan.current, "点眼継続");
  assert.throws(() => validateFinishVoiceSessionInput({ chunkCount: 2, durationSec: 1, context: "x" }), /context/u);
  // 区間の番号（URL）
  assert.equal(validateVoiceSegmentIndex("0"), 0);
  assert.equal(validateVoiceSegmentIndex("159"), 159);
  for (const bad of ["160", "-1", "1.5", "abc", "", "01x"]) assert.throws(() => validateVoiceSegmentIndex(bad), /segment index/u, bad);
  assert.throws(() => validateFinishVoiceSessionInput({ chunkCount: 0, durationSec: 1 }), /chunkCount/u);
  const tooLong = (() => { try { validateFinishVoiceSessionInput({ chunkCount: 41, durationSec: 1231 }); } catch (error) { return error; } })();
  assert.equal(tooLong.name, "VoiceTooLongError");
  assert.equal(tooLong.statusCode, 400);
});

test("session updates accept speaker roles, closing statuses and draft fields only", () => {
  assert.deepEqual(validateUpdateVoiceSessionInput({ speakerRoles: { 1: "patient", 2: "doctor" } }), { speakerRoles: { 1: "patient", 2: "doctor" } });
  assert.deepEqual(validateUpdateVoiceSessionInput({ status: "imported", importedFields: ["plan", "plan", "history"] }), { status: "imported", importedFields: ["plan", "history"] });
  assert.throws(() => validateUpdateVoiceSessionInput({ status: "ready" }), /status/u);
  // 4 は付け直した後のスタッフの番号（受ける）。5 以上は無い
  assert.deepEqual(validateUpdateVoiceSessionInput({ speakerRoles: { 4: "family" } }), { speakerRoles: { 4: "family" } });
  assert.throws(() => validateUpdateVoiceSessionInput({ speakerRoles: { 5: "doctor" } }), /speakerRoles/u);
  assert.throws(() => validateUpdateVoiceSessionInput({ speakerRoles: { 1: "nurse" } }), /speakerRoles/u);
  assert.throws(() => validateUpdateVoiceSessionInput({ importedFields: ["diagnoses"] }), /importedFields/u);
  assert.throws(() => validateUpdateVoiceSessionInput({}), /nothing/u);
  // 医師が直した欄の文
  assert.deepEqual(validateUpdateVoiceSessionInput({ edits: { plan: "点眼継続\r\n次回 4週", history: "" } }), { edits: { plan: "点眼継続\n次回 4週", history: "" } });
  assert.deepEqual(validateUpdateVoiceSessionInput({ status: "imported", importedFields: ["plan"], edits: { plan: "x" } }), { status: "imported", importedFields: ["plan"], edits: { plan: "x" } });
  assert.throws(() => validateUpdateVoiceSessionInput({ edits: { diagnoses: "x" } }), /edits/u);
  assert.throws(() => validateUpdateVoiceSessionInput({ edits: { plan: 3 } }), /edits\.plan/u);
  assert.throws(() => validateUpdateVoiceSessionInput({ edits: { plan: "x".repeat(4001) } }), /4000/u);
  assert.throws(() => validateUpdateVoiceSessionInput({ edits: [] }), /edits/u);
  assert.throws(() => validateUpdateVoiceSessionInput({ edits: {} }), /nothing/u);
});

test("the old draft shape (string fields + evidence map) is read into the new per-field shape", () => {
  const old = {
    chiefComplaint: " 右眼がかすむ ",
    plan: "点眼継続",
    diagnoses: ["緑内障"],
    history: 3,
    evidence: { chiefComplaint: [2, "0", 2, 99, -1], plan: [4], history: [1], extra: [1] }
  };
  assert.equal(isLegacyVoiceDraft(old), true);
  const draft = normalizeVoiceDraft(old, { lineCount: 5 });
  assert.equal(isLegacyVoiceDraft(draft), false);
  assert.equal(draft.format, 2);
  assert.deepEqual(draft.chiefComplaint, { add: "右眼がかすむ", conflicts: [], unchanged: false, evidence: [0, 2] });
  assert.deepEqual(draft.plan, { add: "点眼継続", conflicts: [], unchanged: false, evidence: [4] });
  assert.deepEqual(draft.history, { add: "", conflicts: [], unchanged: false, evidence: [] }, "evidence is dropped for an empty field");
  assert.equal(draft.diagnoses, undefined);
  assert.equal(draft.evidence, undefined);
  assert.deepEqual(Object.keys(normalizeVoiceDraft(null)).sort(), ["format", ...VOICE_DRAFT_FIELDS].sort());
  // 新しい形を読み直しても変わらない
  assert.deepEqual(normalizeVoiceDraft(draft, { lineCount: 5 }), draft);
});

test("the new draft shape: add / conflicts / unchanged / evidence per field, cleaned and bounded", () => {
  const draft = normalizeVoiceDraft({
    chiefComplaint: { add: " 右眼のかすみ ", conflicts: [], unchanged: false, evidence: [1, 1, 7, "2"] },
    findings: { add: "", conflicts: [{ text: "左眼の充血", reason: "メモは右眼、会話は左眼" }, "眼圧 右22", { reason: "文なし" }, 5], unchanged: false, evidence: [3] },
    plan: { add: "", unchanged: true, evidence: [5] },
    history: { add: "1か月前から", unchanged: true, evidence: [] },
    assessment: "古い形の文字列も混ざってよい",
    counselling: null,
    nextVisit: { add: "x".repeat(5000) },
    numberChecks: { findings: [{ text: "22", status: "mismatch" }] }
  }, { lines: [1, 2, 3, 5] });
  assert.deepEqual(draft.chiefComplaint, { add: "右眼のかすみ", conflicts: [], unchanged: false, evidence: [1, 2] }, "evidence keeps known transcript lines only");
  assert.deepEqual(draft.findings.conflicts, [{ text: "左眼の充血", reason: "メモは右眼、会話は左眼" }, { text: "眼圧 右22", reason: "" }]);
  assert.deepEqual(draft.findings.evidence, [3], "evidence stays with conflicts");
  assert.deepEqual(draft.plan, { add: "", conflicts: [], unchanged: true, evidence: [5] });
  assert.equal(draft.history.unchanged, false, "a field that adds text is not unchanged");
  assert.equal(draft.assessment.add, "古い形の文字列も混ざってよい");
  assert.deepEqual(draft.counselling, { add: "", conflicts: [], unchanged: false, evidence: [] });
  assert.equal(draft.nextVisit.add.length, 4000);
  assert.deepEqual(draft.numberChecks, { findings: [{ text: "22", status: "mismatch" }] });
  const many = normalizeVoiceDraft({ plan: { conflicts: Array.from({ length: 30 }, (_, index) => ({ text: `c${index}`, reason: "r".repeat(400) })) } });
  assert.equal(many.plan.conflicts.length, 10);
  assert.equal(many.plan.conflicts[0].reason.length, 300);
});

test("the chart context is validated: unknown keys dropped, wrong types refused, long text cut", () => {
  const context = validateVoiceContext({
    fields: {
      plan: { current: " キサラタン継続 ", previous: "キサラタン継続" },
      history: { current: 12 },
      unknown: { current: "x" }
    },
    prescriptions: ["キサラタン 両眼 1日1回", { name: "ヒアレイン", eye: "両眼", usage: "1日4回" }, "キサラタン 両眼 1日1回", ""],
    diagnoses: ["緑内障"],
    exam: { iop: { R: "22", L: 16, X: "1" }, va: { R: "0.3 (1.2)" }, extra: { R: "1" } },
    ageBand: "70代",
    sex: "male",
    patientName: "鈴木 一郎",
    birthDate: "1950-04-01"
  });
  assert.deepEqual(context.fields.plan, { current: "キサラタン継続", previous: "キサラタン継続" });
  assert.deepEqual(context.fields.history, { current: "12", previous: "" });
  assert.deepEqual(context.fields.findings, { current: "", previous: "" });
  assert.equal(context.fields.unknown, undefined);
  assert.deepEqual(context.prescriptions, ["キサラタン 両眼 1日1回", "ヒアレイン 両眼 1日4回"]);
  assert.deepEqual(context.diagnoses, ["緑内障"]);
  assert.deepEqual(context.exam, { va: { R: "0.3 (1.2)", L: "" }, iop: { R: "22", L: "16" }, refraction: { R: "", L: "" } });
  assert.equal(context.ageBand, "70代");
  assert.equal(context.sex, "男性");
  assert.deepEqual(context.truncated, []);
  assert.ok(!JSON.stringify(context).includes("鈴木") && !JSON.stringify(context).includes("1950"), "keys outside the contract are dropped");
  // 年代・性別は決まった形だけ
  assert.equal(validateVoiceContext({ ageBand: "1950-04-01", sex: "unknown" }).ageBand, "");
  assert.equal(validateVoiceContext({ ageBand: "10歳未満" }).ageBand, "10歳未満");
  assert.equal(validateVoiceContext({ sex: "female" }).sex, "女性");

  // 長すぎるものは切り詰める（どこを切ったかを残す）
  const long = validateVoiceContext({
    fields: { history: { current: "あ".repeat(VOICE_CONTEXT_LIMITS.current + 10), previous: "い".repeat(VOICE_CONTEXT_LIMITS.previous + 1) } },
    prescriptions: Array.from({ length: 40 }, (_, index) => `薬${index}`),
    diagnoses: ["病".repeat(200)],
    exam: { iop: { R: "1".repeat(100) } }
  });
  assert.equal(long.fields.history.current.length, VOICE_CONTEXT_LIMITS.current);
  assert.equal(long.fields.history.previous.length, VOICE_CONTEXT_LIMITS.previous);
  assert.equal(long.prescriptions.length, VOICE_CONTEXT_LIMITS.listItems);
  assert.equal(long.diagnoses[0].length, VOICE_CONTEXT_LIMITS.listItemLength);
  assert.equal(long.exam.iop.R.length, VOICE_CONTEXT_LIMITS.examValue);
  assert.deepEqual(long.truncated.sort(), ["context.diagnoses.0", "context.exam.iop.R", "context.fields.history.current", "context.fields.history.previous", "context.prescriptions"]);

  // 形が違えば 400
  for (const bad of [
    "text",
    [],
    { fields: [] },
    { fields: { plan: "文字列" } },
    { fields: { plan: { current: { nested: true } } } },
    { prescriptions: "キサラタン" },
    { diagnoses: [[1]] },
    { exam: [] },
    { exam: { iop: "22" } },
    { exam: { iop: { R: { value: 22 } } } }
  ]) {
    assert.throws(() => validateVoiceContext(bad), (error) => error.statusCode === 400 && /context/u.test(error.message), JSON.stringify(bad));
  }
  assert.deepEqual(validateVoiceContextInput({}), { context: null });
  assert.deepEqual(validateVoiceContextInput({ context: null }), { context: null });
});

test("voice audit events are categorized", () => {
  assert.equal(auditEventCategory("eye.voice_consent_set"), "change");
  assert.equal(auditEventCategory("eye.voice_imported"), "change");
  assert.equal(auditEventCategory("eye.voice_discarded"), "change");
  assert.equal(auditEventCategory("eye.voice_started"), "other");
});

test("transcript fixes from the draft response: speakerMap relabels per line, numberFixes apply only to number notation", () => {
  assert.deepEqual(VOICE_ROLE_SPEAKERS, { doctor: "1", patient: "2", family: "3", staff: "4" });
  const fixes = normalizeVoiceTranscriptFixes({
    speakerMap: { 0: "医師", 1: "患者", 2: "スタッフ", 3: "職員", 4: "看護", 9: "医師", x: "医師" },
    numberFixes: { 1: "視力は0.4", 2: "  ", 9: "1" },
    chiefComplaint: { add: "" }
  }, { lines: [0, 1, 2, 3, 4] });
  assert.deepEqual(fixes, { speakerMap: { 0: "doctor", 1: "patient", 2: "staff", 3: "staff" }, numberFixes: { 1: "視力は0.4" } });
  assert.deepEqual(normalizeVoiceTranscriptFixes(null), { speakerMap: {}, numberFixes: {} });
  assert.deepEqual(normalizeVoiceTranscriptFixes({ speakerMap: [], numberFixes: "x" }), { speakerMap: {}, numberFixes: {} });

  // 数の書き方だけの直し
  assert.equal(isNumberOnlyFix("視力は右丸4です", "視力は右0.4です"), true);
  assert.equal(isNumberOnlyFix("屈折はマイナス1 5です", "屈折は-1.50です"), true);
  assert.equal(isNumberOnlyFix("眼圧は二十二", "眼圧は22"), true);
  assert.equal(isNumberOnlyFix("右は22", "左は22"), false, "a side change is not a number fix");
  assert.equal(isNumberOnlyFix("そうですか", "そうなんですね"), false);
  assert.equal(isNumberOnlyFix("0.4です", "0.4です"), false, "no change");
  assert.equal(isNumberOnlyFix("丸4です", "丸です"), false, "a fix must keep a digit");

  const lines = [
    { i: 0, segment: 0, speaker: "1", text: "今日は" },
    { i: 1, segment: 1, speaker: "1", text: "視力は丸4" },
    { i: 2, segment: 1, speaker: "2", text: "はい" },
    { i: 3, segment: 1, speaker: "3", text: "そうですか" }
  ];
  const applied = applyVoiceTranscriptFixes(lines, { speakerMap: { 0: "doctor", 1: "patient", 2: "staff" }, numberFixes: { 1: "視力は0.4", 3: "そうなんですね" } });
  assert.deepEqual(applied, [
    { i: 0, segment: 0, speaker: "1", role: "doctor", text: "今日は" },
    { i: 1, segment: 1, speaker: "2", role: "patient", text: "視力は0.4" },
    { i: 2, segment: 1, speaker: "4", role: "staff", text: "はい" },
    { i: 3, segment: 1, speaker: "3", text: "そうですか" }
  ]);
  assert.equal(lines[1].text, "視力は丸4", "the input lines are not changed");
});

// --- 2026-12-07.3: 役割の印（医/患/家/ス）と、書くことのある欄だけの短い応答 ---

test("speakerMap accepts the short role marks (医/患/家/ス) used since 2026-12-07.3; new sessions default 4 to staff", () => {
  const fixes = normalizeVoiceTranscriptFixes({ speakerMap: { 0: "医", 1: "患", 2: "家", 3: "ス", 4: "看" } }, { lines: [0, 1, 2, 3, 4] });
  assert.deepEqual(fixes.speakerMap, { 0: "doctor", 1: "patient", 2: "family", 3: "staff" });
  assert.deepEqual(VOICE_DEFAULT_SPEAKER_ROLES, { 1: "doctor", 2: "patient", 3: "family", 4: "staff" });
});

test("a compact draft response: omitted fields mean nothing to add; omitted conflicts / evidence / unchanged are empty", () => {
  const draft = normalizeVoiceDraft({
    speakerMap: { 3: "患" },
    chiefComplaint: { add: "右眼のかすみ", evidence: [1] },
    findings: { conflicts: [{ text: "左眼の充血", reason: "メモは右眼" }], evidence: [4] },
    plan: { unchanged: true, evidence: [5] }
  }, { lines: [0, 1, 2, 3, 4, 5] });
  assert.deepEqual(draft.chiefComplaint, { add: "右眼のかすみ", conflicts: [], unchanged: false, evidence: [1] });
  assert.deepEqual(draft.findings, { add: "", conflicts: [{ text: "左眼の充血", reason: "メモは右眼" }], unchanged: false, evidence: [4] });
  assert.deepEqual(draft.plan, { add: "", conflicts: [], unchanged: true, evidence: [5] });
  for (const field of ["history", "assessment", "counselling", "nextVisit"]) {
    assert.deepEqual(draft[field], { add: "", conflicts: [], unchanged: false, evidence: [] }, field);
  }
  // 話し手・数の直しが省かれていても読める
  assert.deepEqual(normalizeVoiceTranscriptFixes({ chiefComplaint: { add: "x" } }), { speakerMap: {}, numberFixes: {} });
});
