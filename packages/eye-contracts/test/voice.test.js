// 音声 → 下書きの入力検証と、AI の出力の整形。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  auditEventCategory,
  isVoiceConsentActive,
  normalizeVoiceDraft,
  normalizeVoiceMimeType,
  validateCreateVoiceSessionInput,
  validateFinishVoiceSessionInput,
  validateUpdateVoiceSessionInput,
  validateVoiceChunkInput,
  validateVoiceConsentInput,
  voiceChunkFileName,
  VOICE_MAX_CHUNKS
} from "../src/index.js";

test("mime types are normalized to webm/mp4 and others are refused", () => {
  assert.equal(normalizeVoiceMimeType("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(normalizeVoiceMimeType("AUDIO/MP4"), "audio/mp4");
  assert.equal(normalizeVoiceMimeType("audio/wav"), "");
  assert.deepEqual(validateCreateVoiceSessionInput({ mimeType: "audio/webm;codecs=opus" }), { mimeType: "audio/webm" });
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
  assert.deepEqual(validateFinishVoiceSessionInput({ chunkCount: 2, durationSec: 59.6 }), { chunkCount: 2, durationSec: 60 });
  assert.throws(() => validateFinishVoiceSessionInput({ chunkCount: 0, durationSec: 1 }), /chunkCount/u);
  const tooLong = (() => { try { validateFinishVoiceSessionInput({ chunkCount: 41, durationSec: 1231 }); } catch (error) { return error; } })();
  assert.equal(tooLong.name, "VoiceTooLongError");
  assert.equal(tooLong.statusCode, 400);
});

test("session updates accept speaker roles, closing statuses and draft fields only", () => {
  assert.deepEqual(validateUpdateVoiceSessionInput({ speakerRoles: { 1: "patient", 2: "doctor" } }), { speakerRoles: { 1: "patient", 2: "doctor" } });
  assert.deepEqual(validateUpdateVoiceSessionInput({ status: "imported", importedFields: ["plan", "plan", "history"] }), { status: "imported", importedFields: ["plan", "history"] });
  assert.throws(() => validateUpdateVoiceSessionInput({ status: "ready" }), /status/u);
  assert.throws(() => validateUpdateVoiceSessionInput({ speakerRoles: { 4: "doctor" } }), /speakerRoles/u);
  assert.throws(() => validateUpdateVoiceSessionInput({ speakerRoles: { 1: "nurse" } }), /speakerRoles/u);
  assert.throws(() => validateUpdateVoiceSessionInput({ importedFields: ["diagnoses"] }), /importedFields/u);
  assert.throws(() => validateUpdateVoiceSessionInput({}), /nothing/u);
});

test("model output is reduced to the draft fields with valid line evidence", () => {
  const draft = normalizeVoiceDraft({
    chiefComplaint: " 右眼がかすむ ",
    plan: "点眼継続",
    diagnoses: ["緑内障"],
    history: 3,
    evidence: { chiefComplaint: [2, "0", 2, 99, -1], plan: [4], history: [1], extra: [1] }
  }, { lineCount: 5 });
  assert.equal(draft.chiefComplaint, "右眼がかすむ");
  assert.equal(draft.history, "");
  assert.equal(draft.diagnoses, undefined);
  assert.deepEqual(draft.evidence, { chiefComplaint: [0, 2], plan: [4] });
  assert.deepEqual(Object.keys(normalizeVoiceDraft(null)).sort(), ["assessment", "chiefComplaint", "counselling", "evidence", "findings", "history", "nextVisit", "plan"]);
});

test("voice audit events are categorized", () => {
  assert.equal(auditEventCategory("eye.voice_consent_set"), "change");
  assert.equal(auditEventCategory("eye.voice_imported"), "change");
  assert.equal(auditEventCategory("eye.voice_discarded"), "change");
  assert.equal(auditEventCategory("eye.voice_started"), "other");
});
