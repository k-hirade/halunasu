// 音声 → 文字起こし → 下書き: 同意・チャンクの URL・終了（fake の AI）・やり直し・取り込み／破棄で音声を消す・上限・権限・東京だけの制限・要求に患者の識別情報を入れないこと。
import assert from "node:assert/strict";
import { test } from "node:test";
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "../../../packages/auth-client/src/index.js";
import { createSignedSession } from "../../platform-api/src/auth/session.js";
import { MemoryPlatformStore } from "../../platform-api/src/store/memory-store.js";
import { createEyeApiServer, handleEyeApiRequest } from "../src/server.js";
import { MemoryBlobStore } from "../src/store/blob-store.js";
import { FirestoreEyeStore } from "../src/store/firestore-store.js";
import { MemoryEyeStore } from "../src/store/memory-store.js";
import {
  assertTokyoEndpoint,
  createVoiceEngineFromEnv,
  DisabledVoiceEngine,
  FakeVoiceEngine,
  GeminiVoiceEngine,
  geminiEndpoint,
  parseTranscript,
  readGenerateResponse
} from "../src/voice-engine.js";
import { ageBand, draftContextFrom, VOICE_PROMPT_VERSION } from "../src/voice-prompts.js";

const NOW = new Date("2026-11-11T01:00:00.000Z");
const TOKYO_URL = "https://asia-northeast1-aiplatform.googleapis.com/v1/projects/halunasu-eye-stg/locations/asia-northeast1/publishers/google/models/gemini-3.5-flash:generateContent";

test("recording needs the patient's consent, recorded once by a doctor and valid until withdrawn", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const viewer = await signedHeaders(stores.platformStore, "viewer");
  const { patient, encounter } = await createEncounter(stores, doctor);
  const consentPath = `/v1/eye/patients/${patient.patientId}/voice-consent`;

  const none = await request(stores, "GET", consentPath, undefined, viewer);
  assert.equal(none.statusCode, 200);
  assert.equal(none.body.consent, null);
  assert.equal(none.body.enabled, true);

  const refused = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor);
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.body.error, "voice_consent_required");

  const given = await request(stores, "PUT", consentPath, { consented: true }, doctor);
  assert.equal(given.statusCode, 200);
  assert.equal(given.body.consent.method, "verbal");
  assert.equal(given.body.consent.withdrawnAt, null);
  assert.equal(given.body.consent.consentedBy.memberId, (await context(stores, doctor)).memberId);
  assert.equal((await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor)).statusCode, 201);

  const withdrawn = await request(stores, "PUT", consentPath, { consented: false }, doctor);
  assert.equal(withdrawn.body.consent.withdrawnAt, NOW.toISOString());
  assert.equal(withdrawn.body.consent.consentedAt, NOW.toISOString(), "the original consent date is kept");
  const again = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor);
  assert.equal(again.body.error, "voice_consent_required");
  assert.equal((await request(stores, "PUT", consentPath, { consented: "yes" }, doctor)).statusCode, 400);

  const audits = await stores.eyeStore.listAuditLogs((await context(stores, doctor)).orgId);
  const consentAudits = audits.filter((entry) => entry.eventType === "eye.voice_consent_set");
  assert.equal(consentAudits.length, 2);
  assert.deepEqual(consentAudits.map((entry) => entry.safePayload.consented).sort(), [false, true]);
});

test("only doctors record; other roles get 403, readers can list", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { patient, encounter } = await createEncounter(stores, doctor);
  await request(stores, "PUT", `/v1/eye/patients/${patient.patientId}/voice-consent`, { consented: true }, doctor);
  const started = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor);
  const sessionId = started.body.session.sessionId;
  for (const role of ["orthoptist", "clerk", "viewer"]) {
    const headers = await signedHeaders(stores.platformStore, role);
    assert.equal((await request(stores, "PUT", `/v1/eye/patients/${patient.patientId}/voice-consent`, { consented: true }, headers)).statusCode, 403, `${role} cannot set consent`);
    assert.equal((await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, headers)).statusCode, 403, `${role} cannot record`);
    assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${sessionId}/chunks`, { index: 0, contentType: "audio/webm" }, headers)).statusCode, 403);
    assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${sessionId}/finish`, { chunkCount: 1, durationSec: 5 }, headers)).statusCode, 403);
    assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${sessionId}/retry`, {}, headers)).statusCode, 403);
    assert.equal((await request(stores, "PATCH", `/v1/eye/voice-sessions/${sessionId}`, { status: "discarded" }, headers)).statusCode, 403);
    const listed = await request(stores, "GET", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, undefined, headers);
    assert.equal(listed.statusCode, 200, `${role} can read`);
    assert.equal(listed.body.sessions.length, 1);
  }
  // CSRF の確認もほかの書き込みと同じ
  const { "x-csrf-token": _omit, ...noCsrf } = doctor;
  assert.equal((await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, noCsrf)).statusCode, 403);
});

test("chunks get upload URLs, finish concatenates them and stores transcript + draft with usage", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { patient, encounter } = await createEncounter(stores, doctor);
  await request(stores, "PUT", `/v1/eye/patients/${patient.patientId}/voice-consent`, { consented: true }, doctor);

  const started = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm;codecs=opus" }, doctor);
  assert.equal(started.statusCode, 201);
  const session = started.body.session;
  assert.equal(session.status, "recording");
  assert.equal(session.mimeType, "audio/webm");
  assert.equal(session.patientId, patient.patientId);
  assert.equal(session.audioPrefix, undefined, "the audio path is not exposed");
  assert.deepEqual(session.speakerRoles, { 1: "doctor", 2: "patient", 3: "family", 4: "staff" });
  const stored = await stores.eyeStore.getVoiceSession(session.orgId, session.sessionId);
  assert.equal(stored.audioPrefix, `voice/orgs/${session.orgId}/sessions/${session.sessionId}/`);

  const wrongType = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/chunks`, { index: 0, contentType: "audio/mp4" }, doctor);
  assert.equal(wrongType.statusCode, 400);
  const chunks = [Buffer.from("chunk-0|"), Buffer.from("chunk-1|"), Buffer.from("chunk-2")];
  for (const index of [0, 1]) await uploadChunk(stores, doctor, session.sessionId, index, chunks[index]);
  const issued = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/chunks`, { index: 0, contentType: "audio/webm" }, doctor);
  assert.equal(issued.body.method, "PUT");
  assert.deepEqual(issued.body.headers, { "content-type": "audio/webm" });
  assert.match(issued.body.uploadUrl, new RegExp(`^v1/eye/voice-sessions/${session.sessionId}/chunks/0/blob\\?token=`, "u"));

  const missing = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 3, durationSec: 75 }, doctor);
  assert.equal(missing.statusCode, 409);
  assert.equal(missing.body.error, "voice_chunks_missing");
  assert.deepEqual(missing.body.details.missing, [2]);
  await uploadChunk(stores, doctor, session.sessionId, 2, chunks[2]);
  assert.deepEqual((await stores.blobStore.listObjects(stored.audioPrefix)).map((object) => object.path.slice(stored.audioPrefix.length)), ["0000.webm", "0001.webm", "0002.webm"]);

  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 3, durationSec: 75 }, doctor);
  assert.equal(finished.statusCode, 200);
  const ready = finished.body.session;
  assert.equal(ready.status, "ready");
  assert.equal(ready.durationSec, 75);
  assert.equal(ready.chunkCount, 3);
  assert.equal(ready.transcript.length, 8);
  // 書き起こしは役割の印（医:/患:）で、番号は役割で決まる
  assert.deepEqual(ready.transcript[1], { i: 1, speaker: "2", role: "patient", text: "右眼がかすんで見えにくいです。" });
  assert.equal(ready.draft.format, 2);
  assert.equal(ready.draft.chiefComplaint.add, "右眼のかすみ");
  assert.equal(ready.draft.assessment.add, "");
  assert.deepEqual(ready.draft.findings.evidence, [3, 4]);
  assert.equal(ready.draft.plan.unchanged, true);
  assert.equal(ready.draftRevision, 1);
  assert.equal(ready.draftBasedOn, 8);
  assert.equal(ready.segmented, false);
  assert.deepEqual(ready.usage, { inputTokens: 1600, audioTokens: 1000, outputTokens: 270 });
  assert.equal(ready.model, "gemini-3.5-flash");
  assert.equal(ready.promptVersion, VOICE_PROMPT_VERSION);
  assert.equal(ready.error, null);
  assert.equal(ready.audioPrefix, undefined);

  // 要求: 1 回目は音声（順につないだもの）、2 回目は書き起こしの文。温度 0・thinking 0、ツールなし
  const [transcribe, draft] = stores.voiceEngine.requests;
  const audioPart = transcribe.contents[0].parts.find((part) => part.inlineData);
  assert.equal(audioPart.inlineData.mimeType, "audio/webm");
  assert.equal(Buffer.from(audioPart.inlineData.data, "base64").toString(), "chunk-0|chunk-1|chunk-2");
  for (const body of [transcribe, draft]) {
    assert.equal(body.generationConfig.temperature, 0);
    assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    assert.equal(body.tools, undefined);
  }
  assert.match(transcribe.contents[0].parts.at(-1).text, /眼圧/u);
  assert.equal(draft.generationConfig.responseMimeType, "application/json");
  assert.ok(!draft.contents[0].parts.some((part) => part.inlineData), "the draft call sends text only");
  assert.match(draft.contents[0].parts[0].text, /\[1\] 患: 右眼がかすんで見えにくいです。/u);

  const listed = await request(stores, "GET", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, undefined, doctor);
  assert.equal(listed.body.sessions[0].sessionId, session.sessionId);
  assert.equal(listed.body.sessions[0].audioPrefix, undefined);

  // 2 回目の終了は今の状態を返すだけ（AI を呼び直さない）
  const repeated = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 3, durationSec: 75 }, doctor);
  assert.equal(repeated.body.session.status, "ready");
  assert.equal(stores.voiceEngine.requests.length, 2);
  // 録音が終わったあとはチャンクの URL を出さない
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/chunks`, { index: 3, contentType: "audio/webm" }, doctor)).statusCode, 409);

  const audits = await stores.eyeStore.listAuditLogs(session.orgId);
  const finishedAudit = audits.find((entry) => entry.eventType === "eye.voice_finished");
  assert.deepEqual(finishedAudit.safePayload, { durationSec: 75, inputTokens: 1600, audioTokens: 1000, outputTokens: 270 });
  assert.ok(audits.some((entry) => entry.eventType === "eye.voice_started"));
});

test("AI requests never contain the patient's name, number, birth date or ids (only age band, sex, exam values, diagnoses)", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { patient, encounter } = await createEncounter(stores, doctor, {
    exam: { od: { vaUncorrected: "0.3", vaCorrected: "(1.2)", iop: 15, refraction: { sphere: -1.25, cylinder: -0.5, axis: 180 } }, os: { iop: 16 } },
    diagnoses: [{ name: "緑内障", eye: "ou" }, { name: "白内障", eye: "od" }]
  });
  const ready = await recordAndFinish(stores, doctor, patient, encounter);
  assert.equal(ready.status, "ready");
  const sent = JSON.stringify(stores.voiceEngine.requests);
  const orgId = (await context(stores, doctor)).orgId;
  for (const secret of ["鈴木 一郎", "鈴木", "一郎", "スズキ", "イチロウ", "000123", "1950-04-01", "1950", patient.patientId, encounter.encounterId, ready.sessionId, orgId, "asaoka", "あさおか", "eye-doctor"]) {
    assert.ok(!sent.includes(secret), `the request must not contain ${secret}`);
  }
  const draftText = stores.voiceEngine.requests[1].contents[0].parts[0].text;
  assert.match(draftText, /参考: 70代・男性/u);
  assert.match(draftText, /右眼 裸眼 0\.3 \/ 矯正 \(1\.2\) \/ 屈折 S-1\.25 C-0\.50 Ax180 \/ 眼圧 15、左眼 眼圧 16/u);
  assert.match(draftText, /病名: 緑内障、白内障/u);
  // 監査記録の安全な内容にも氏名・内容は入れない
  const audits = await stores.eyeStore.listAuditLogs(orgId);
  const payloads = JSON.stringify(audits.filter((entry) => entry.eventType.startsWith("eye.voice_")).map((entry) => entry.safePayload));
  assert.ok(!payloads.includes("鈴木") && !payloads.includes("かすみ"));
});

test("a failed run keeps the error code only and retry re-runs (from audio, or from the draft step)", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { patient, encounter } = await createEncounter(stores, doctor);
  stores.voiceEngine.failNext = 1;
  const failed = await recordAndFinish(stores, doctor, patient, encounter);
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.error, { code: "engine_http_503", step: "transcribe" });
  const orgId = (await context(stores, doctor)).orgId;
  const failedAudit = (await stores.eyeStore.listAuditLogs(orgId)).find((entry) => entry.eventType === "eye.voice_failed");
  assert.deepEqual(failedAudit.safePayload, { code: "engine_http_503" });

  const retried = await request(stores, "POST", `/v1/eye/voice-sessions/${failed.sessionId}/retry`, {}, doctor);
  assert.equal(retried.statusCode, 200);
  assert.equal(retried.body.session.status, "ready");
  assert.equal(retried.body.session.error, null);
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${failed.sessionId}/retry`, {}, doctor)).statusCode, 409, "only failed sessions can be retried");

  // 下書きだけ失敗（JSON でない）→ やり直しは下書きの段から（音声は送り直さない）
  const engine = stores.voiceEngine;
  const original = engine.generate.bind(engine);
  let breakDraft = true;
  engine.generate = async (body) => {
    const result = await original(body);
    const isDraft = !body.contents[0].parts.some((part) => part.inlineData);
    return isDraft && breakDraft ? { ...result, text: "下書きです" } : result;
  };
  const before = engine.requests.length;
  const draftFailed = await recordAndFinish(stores, doctor, patient, encounter);
  assert.equal(draftFailed.status, "failed");
  assert.deepEqual(draftFailed.error, { code: "engine_bad_json", step: "draft" });
  assert.equal(draftFailed.transcript.length, 8, "the transcript is kept");
  breakDraft = false;
  const resumed = await request(stores, "POST", `/v1/eye/voice-sessions/${draftFailed.sessionId}/retry`, {}, doctor);
  assert.equal(resumed.body.session.status, "ready");
  assert.equal(engine.requests.length, before + 3, "transcribe + broken draft + one retried draft");
  assert.ok(!engine.requests.at(-1).contents[0].parts.some((part) => part.inlineData));

  // 処理中のまま止まったもの（打ち切りなど）は 6 分を過ぎればやり直せる
  const stuck = await recordAndFinish(stores, doctor, patient, encounter);
  const record = stores.eyeStore.forOrg(stores.eyeStore.voiceSessions, stuck.orgId).get(stuck.sessionId);
  Object.assign(record, { status: "transcribing", transcript: [], draft: null });
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${stuck.sessionId}/retry`, {}, doctor)).statusCode, 409, "not yet stale");
  const later = { now: () => new Date(NOW.getTime() + 7 * 60 * 1000) };
  const recovered = await request(stores, "POST", `/v1/eye/voice-sessions/${stuck.sessionId}/retry`, {}, doctor, later);
  assert.equal(recovered.body.session.status, "ready");
});

test("import and discard delete the audio objects and set audioDeletedAt", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { patient, encounter } = await createEncounter(stores, doctor);
  const ready = await recordAndFinish(stores, doctor, patient, encounter);
  const prefix = (await stores.eyeStore.getVoiceSession(ready.orgId, ready.sessionId)).audioPrefix;
  assert.equal((await stores.blobStore.listObjects(prefix)).length, 2);

  const roles = await request(stores, "PATCH", `/v1/eye/voice-sessions/${ready.sessionId}`, { speakerRoles: { 1: "patient", 2: "doctor" } }, doctor);
  assert.deepEqual(roles.body.session.speakerRoles, { 1: "patient", 2: "doctor", 3: "family", 4: "staff" });
  assert.equal(roles.body.session.audioDeletedAt, null);
  assert.equal((await request(stores, "PATCH", `/v1/eye/voice-sessions/${ready.sessionId}`, { importedFields: ["plan"] }, doctor)).statusCode, 400, "fields come with the imported status");

  const imported = await request(stores, "PATCH", `/v1/eye/voice-sessions/${ready.sessionId}`, { status: "imported", importedFields: ["chiefComplaint", "plan"] }, doctor);
  assert.equal(imported.statusCode, 200);
  assert.equal(imported.body.session.status, "imported");
  assert.equal(imported.body.session.audioDeletedAt, NOW.toISOString());
  assert.deepEqual(imported.body.session.importedFields, ["chiefComplaint", "plan"]);
  assert.equal(imported.body.session.transcript.length, 8, "transcript and draft stay with the chart");
  assert.equal((await stores.blobStore.listObjects(prefix)).length, 0);
  const more = await request(stores, "PATCH", `/v1/eye/voice-sessions/${ready.sessionId}`, { status: "imported", importedFields: ["history"] }, doctor);
  assert.deepEqual(more.body.session.importedFields, ["chiefComplaint", "plan", "history"]);
  assert.equal((await request(stores, "PATCH", `/v1/eye/voice-sessions/${ready.sessionId}`, { status: "discarded" }, doctor)).statusCode, 409);
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${ready.sessionId}/retry`, {}, doctor)).statusCode, 409);

  // 録音の途中でも破棄でき、届いた分の音声を消す
  const started = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/mp4" }, doctor);
  await uploadChunk(stores, doctor, started.body.session.sessionId, 0, Buffer.from("mp4"), "audio/mp4");
  const prefix2 = (await stores.eyeStore.getVoiceSession(ready.orgId, started.body.session.sessionId)).audioPrefix;
  assert.deepEqual((await stores.blobStore.listObjects(prefix2)).map((object) => object.path.slice(prefix2.length)), ["0000.mp4"]);
  const discarded = await request(stores, "PATCH", `/v1/eye/voice-sessions/${started.body.session.sessionId}`, { status: "discarded" }, doctor);
  assert.equal(discarded.body.session.status, "discarded");
  assert.equal(discarded.body.session.audioDeletedAt, NOW.toISOString());
  assert.equal((await stores.blobStore.listObjects(prefix2)).length, 0);
  assert.equal((await request(stores, "PATCH", `/v1/eye/voice-sessions/${started.body.session.sessionId}`, { status: "imported" }, doctor)).statusCode, 409);

  const audits = await stores.eyeStore.listAuditLogs(ready.orgId);
  assert.deepEqual(audits.find((entry) => entry.eventType === "eye.voice_imported").safePayload, { fields: ["chiefComplaint", "plan"] });
  assert.equal(audits.filter((entry) => entry.eventType === "eye.voice_imported").length, 1, "a second import call only adds fields");
  assert.ok(audits.some((entry) => entry.eventType === "eye.voice_discarded"));
});

test("caps: 20 minutes per recording and the monthly minutes per organization", async () => {
  const stores = createStores({ voiceConfig: { monthlyMinutes: 2 } });
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { patient, encounter } = await createEncounter(stores, doctor);
  await request(stores, "PUT", `/v1/eye/patients/${patient.patientId}/voice-consent`, { consented: true }, doctor);
  const started = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor);
  await uploadChunk(stores, doctor, started.body.session.sessionId, 0, Buffer.from("x"));
  const tooLong = await request(stores, "POST", `/v1/eye/voice-sessions/${started.body.session.sessionId}/finish`, { chunkCount: 1, durationSec: 20 * 60 + 31 }, doctor);
  assert.equal(tooLong.statusCode, 400);
  assert.equal(tooLong.body.error, "voice_too_long");
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${started.body.session.sessionId}/finish`, { chunkCount: 1, durationSec: 90 }, doctor)).body.session.status, "ready");

  // 90 秒 < 2 分なので、もう 1 回は始められる
  const second = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor);
  assert.equal(second.statusCode, 201);
  await uploadChunk(stores, doctor, second.body.session.sessionId, 0, Buffer.from("y"));
  await request(stores, "POST", `/v1/eye/voice-sessions/${second.body.session.sessionId}/finish`, { chunkCount: 1, durationSec: 30 }, doctor);
  const capped = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor);
  assert.equal(capped.statusCode, 429);
  assert.equal(capped.body.error, "voice_monthly_cap");

  // 先月の分は数えない（日本時間の月で区切る）
  const nextMonth = { now: () => new Date("2026-11-30T15:00:00.000Z") };
  assert.equal((await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor, nextMonth)).statusCode, 201);
});

test("a finalized encounter must be amended first; the engine off returns 503", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { patient, encounter } = await createEncounter(stores, doctor);
  await request(stores, "PUT", `/v1/eye/patients/${patient.patientId}/voice-consent`, { consented: true }, doctor);
  const orgId = (await context(stores, doctor)).orgId;
  stores.eyeStore.forOrg(stores.eyeStore.encounters, orgId).get(encounter.encounterId).status = "finalized";
  const finalized = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor);
  assert.equal(finalized.statusCode, 409);
  assert.equal(finalized.body.error, "encounter_finalized");

  stores.voiceEngine = new DisabledVoiceEngine();
  stores.eyeStore.forOrg(stores.eyeStore.encounters, orgId).get(encounter.encounterId).status = "draft";
  const off = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor);
  assert.equal(off.statusCode, 503);
  assert.equal(off.body.error, "voice_disabled");
  assert.equal((await request(stores, "GET", `/v1/eye/patients/${patient.patientId}/voice-consent`, undefined, doctor)).body.enabled, false);
});

test("the engine is Tokyo-only: other locations, the global endpoint and other hosts are refused at start", () => {
  const base = { EYE_VOICE_ENGINE: "gemini", EYE_VOICE_PROJECT: "halunasu-eye-stg", EYE_VOICE_MODEL: "gemini-3.5-flash" };
  const engine = createVoiceEngineFromEnv(base, { tokenProvider: async () => "t", fetchImpl: async () => { throw new Error("no network in tests"); } });
  assert.ok(engine instanceof GeminiVoiceEngine);
  assert.equal(engine.url, TOKYO_URL);
  assert.equal(geminiEndpoint({ project: "halunasu-eye-stg" }), TOKYO_URL);
  assert.equal(createVoiceEngineFromEnv({ ...base, EYE_VOICE_ENDPOINT: TOKYO_URL }, { tokenProvider: async () => "t" }).url, TOKYO_URL);

  for (const location of ["us-central1", "global", "asia-northeast2", "europe-west4"]) {
    assert.throws(() => createVoiceEngineFromEnv({ ...base, EYE_VOICE_LOCATION: location }), /asia-northeast1/u, location);
  }
  for (const endpoint of [
    "https://aiplatform.googleapis.com/v1/projects/halunasu-eye-stg/locations/global/publishers/google/models/gemini-3.5-flash:generateContent",
    "https://us-central1-aiplatform.googleapis.com/v1/projects/halunasu-eye-stg/locations/us-central1/publishers/google/models/gemini-3.5-flash:generateContent",
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent",
    "https://asia-northeast1-aiplatform.googleapis.com/v1/projects/halunasu-eye-stg/locations/global/publishers/google/models/gemini-3.5-flash:generateContent",
    "https://asia-northeast1-aiplatform.googleapis.com/v1/projects/other-project/locations/asia-northeast1/publishers/google/models/gemini-3.5-flash:generateContent",
    "http://asia-northeast1-aiplatform.googleapis.com/v1/projects/halunasu-eye-stg/locations/asia-northeast1/publishers/google/models/gemini-3.5-flash:generateContent",
    "https://api.openai.com/v1/chat/completions"
  ]) {
    assert.throws(() => createVoiceEngineFromEnv({ ...base, EYE_VOICE_ENDPOINT: endpoint }), /asia-northeast1|Tokyo|endpoint/u, endpoint);
  }
  assert.throws(() => assertTokyoEndpoint("https://asia-northeast1-aiplatform.googleapis.com.evil.example/v1/projects/p/locations/asia-northeast1/publishers/google/models/gemini-3.5-flash:generateContent"));
  assert.throws(() => createVoiceEngineFromEnv({ ...base, EYE_VOICE_MODEL: "claude-x" }), /Gemini/u);
  assert.throws(() => createVoiceEngineFromEnv({ ...base, EYE_VOICE_PROJECT: "" }), /project/u);
  assert.throws(() => createVoiceEngineFromEnv({ EYE_VOICE_ENGINE: "openai" }), /Unsupported/u);

  // 未設定は fake、本番で gemini 以外は off（固定の文を出さない）
  assert.ok(createVoiceEngineFromEnv({}) instanceof FakeVoiceEngine);
  assert.ok(createVoiceEngineFromEnv({ HALUNASU_ENV: "prod" }) instanceof DisabledVoiceEngine);
  assert.ok(createVoiceEngineFromEnv({ HALUNASU_ENV: "prod", EYE_VOICE_ENGINE: "fake" }) instanceof DisabledVoiceEngine);
  assert.ok(createVoiceEngineFromEnv({ EYE_VOICE_ENGINE: "off" }) instanceof DisabledVoiceEngine);

  // サーバーは起動時に確かめる
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ...base, EYE_VOICE_LOCATION: "us-central1" });
    assert.throws(() => createEyeApiServer({ platformStore: new MemoryPlatformStore(), eyeStore: new MemoryEyeStore(), blobStore: new MemoryBlobStore() }), /asia-northeast1/u);
  } finally {
    for (const key of ["EYE_VOICE_ENGINE", "EYE_VOICE_PROJECT", "EYE_VOICE_MODEL", "EYE_VOICE_LOCATION"]) {
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
});

test("the Gemini adapter posts to the Tokyo URL with a bearer token and reads text + usage", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "1: こんにちは" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 20, thoughtsTokenCount: 0, promptTokensDetails: [{ modality: "AUDIO", tokenCount: 800 }, { modality: "TEXT", tokenCount: 100 }] }
      })
    };
  };
  const engine = new GeminiVoiceEngine({ project: "halunasu-eye-stg", fetchImpl, tokenProvider: async () => "token-1" });
  const result = await engine.generate({ contents: [{ role: "user", parts: [{ text: "x" }] }], generationConfig: { temperature: 0, thinkingConfig: { thinkingBudget: 0 } } });
  assert.equal(calls[0].url, TOKYO_URL);
  assert.equal(calls[0].init.headers.authorization, "Bearer token-1");
  assert.equal(result.text, "1: こんにちは");
  assert.deepEqual(result.usage, { inputTokens: 900, audioTokens: 800, outputTokens: 20 });
  await assert.rejects(engine.generate({ contents: [], tools: [{ googleSearch: {} }] }), /tools/u);
  assert.equal(calls.length, 1, "a request with tools is not sent");

  const failing = new GeminiVoiceEngine({ project: "halunasu-eye-stg", fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }), tokenProvider: async () => "t" });
  await assert.rejects(failing.generate({ contents: [] }), (error) => error.code === "engine_http_429");
  assert.throws(() => readGenerateResponse({ candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }] }), (error) => error.code === "engine_blocked");
});

test("transcript parsing, age bands and the draft context", () => {
  assert.deepEqual(parseTranscript("1: 今日は\n２：右眼が\nかすみます\n\n3: （不明）"), [
    { i: 0, speaker: "1", text: "今日は" },
    { i: 1, speaker: "2", text: "右眼が" },
    { i: 2, speaker: "2", text: "かすみます" },
    { i: 3, speaker: "3", text: "（不明）" }
  ]);
  assert.equal(ageBand("1950-04-01", "2026-03-31"), "70代");
  assert.equal(ageBand("2020-01-01", "2026-11-11"), "10歳未満");
  assert.equal(ageBand("", "2026-11-11"), "");
  const contextValue = draftContextFrom({ birthDate: "1980-12-01", sex: "female", encounterDate: "2026-11-11", content: { exam: {}, diagnoses: [{ name: "ドライアイ" }, { name: "ドライアイ" }, { name: "" }] } });
  assert.deepEqual(contextValue, { ageBand: "40代", sex: "女性", exam: "", diagnoses: ["ドライアイ"] });
  assert.ok(!JSON.stringify(contextValue).includes("1980"));
});

test("the Firestore store keeps consents and sessions under the organization (no composite index)", async () => {
  const db = new FakeFirestore();
  const store = new FirestoreEyeStore({ db });
  await store.saveVoiceConsent("org_1", { patientId: "pat_1", consentedAt: "2026-11-11T00:00:00.000Z", withdrawnAt: null });
  assert.equal((await store.getVoiceConsent("org_1", "pat_1")).orgId, "org_1");
  assert.ok(db.docs.has("organizations/org_1/eye_voice_consents/pat_1"));
  await store.createVoiceSession("org_1", { sessionId: "evs_1", encounterId: "e1", createdAt: "2026-11-01T00:00:00.000Z", revision: 1 });
  await store.createVoiceSession("org_1", { sessionId: "evs_2", encounterId: "e1", createdAt: "2026-11-02T00:00:00.000Z", revision: 1 });
  await store.createVoiceSession("org_1", { sessionId: "evs_3", encounterId: "e2", createdAt: "2026-10-02T00:00:00.000Z", revision: 1 });
  assert.deepEqual((await store.listEncounterVoiceSessions("org_1", "e1")).map((item) => item.sessionId), ["evs_2", "evs_1"]);
  assert.deepEqual((await store.listVoiceSessionsSince("org_1", "2026-11-01T00:00:00.000Z")).map((item) => item.sessionId).sort(), ["evs_1", "evs_2"]);
  await store.replaceVoiceSession("org_1", { sessionId: "evs_1", encounterId: "e1", createdAt: "2026-11-01T00:00:00.000Z", revision: 2 }, 1);
  await assert.rejects(store.replaceVoiceSession("org_1", { sessionId: "evs_1", revision: 3 }, 1), (error) => error.statusCode === 409);
  assert.deepEqual(db.queries, [["eye_voice_sessions", "encounterId", "=="], ["eye_voice_sessions", "createdAt", ">="]], "single-field queries only");
});

// --- helpers ---

const ROLE_PROFILES = {
  doctor: { loginId: "eye-doctor", globalRoles: [], productRoles: { eye: ["doctor"] } },
  orthoptist: { loginId: "eye-ort", globalRoles: [], productRoles: { eye: ["orthoptist"] } },
  clerk: { loginId: "eye-clerk", globalRoles: [], productRoles: { eye: ["medical_clerk"] } },
  viewer: { loginId: "eye-viewer", globalRoles: [], productRoles: { eye: ["viewer"] } }
};

function createStores({ voiceConfig = { monthlyMinutes: 6000 } } = {}) {
  const counters = new Map();
  const idFactory = (prefix) => {
    const next = (counters.get(prefix) || 0) + 1;
    counters.set(prefix, next);
    return `${prefix}_${String(next).padStart(3, "0")}`;
  };
  const now = () => NOW;
  const platformStore = new MemoryPlatformStore({ now, idFactory, tokenFactory: idFactory });
  const eyeStore = new MemoryEyeStore({ now, idFactory });
  const organization = platformStore.createOrganization({ organizationCode: "Asaoka", displayName: "あさおか眼科" });
  for (const profile of Object.values(ROLE_PROFILES)) {
    platformStore.createMember(organization.orgId, { loginId: profile.loginId, displayName: profile.loginId, globalRoles: profile.globalRoles, productRoles: profile.productRoles, password: "correct horse battery staple" });
  }
  platformStore.upsertProductEntitlement(organization.orgId, { productId: "eye", status: "trialing" });
  return { platformStore, eyeStore, blobStore: new MemoryBlobStore(), voiceEngine: new FakeVoiceEngine(), voiceConfig };
}

async function signedHeaders(platformStore, profileName) {
  const profile = ROLE_PROFILES[profileName];
  const initial = platformStore.getLoginIdentity("asaoka", profile.loginId);
  const identity = initial.mfaRequired && !initial.mfaEnrolled
    ? platformStore.completeMfaEnrollment(platformStore.beginMfaEnrollment(initial, "MZXW6YTBOI======"))
    : initial;
  const { token, session } = createSignedSession({
    orgId: identity.orgId,
    memberId: identity.memberId,
    organizationCode: identity.organizationCode,
    loginId: identity.loginId,
    tokenVersion: identity.tokenVersion,
    globalRoles: profile.globalRoles,
    productRoles: profile.productRoles,
    mfaRequired: true,
    mfaEnrolled: true,
    mfaVerified: true,
    csrfToken: `csrf_${profile.loginId}`
  }, { now: NOW, sessionSecret: "test-session-secret" });
  return { cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; ${CSRF_COOKIE_NAME}=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
}

async function context(stores, headers) {
  return (await request(stores, "GET", "/v1/eye/context", undefined, headers)).body.context;
}

async function createEncounter(stores, headers, content) {
  const created = await request(stores, "POST", "/v1/eye/patients", { displayName: "鈴木 一郎", displayNameKana: "スズキ イチロウ", birthDate: "1950-04-01", sex: "male", primaryPatientNumber: "000123" }, headers);
  assert.equal(created.statusCode, 201);
  const patient = created.body.patient;
  const encounter = await request(stores, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: "2026-11-11", ...(content ? { content } : {}) }, headers);
  assert.equal(encounter.statusCode, 201, JSON.stringify(encounter.body));
  return { patient, encounter: encounter.body.encounter };
}

async function uploadChunk(stores, headers, sessionId, index, body, contentType = "audio/webm") {
  const issued = await request(stores, "POST", `/v1/eye/voice-sessions/${sessionId}/chunks`, { index, contentType }, headers);
  assert.equal(issued.statusCode, 200, JSON.stringify(issued.body));
  const put = await request(stores, "PUT", `/${issued.body.uploadUrl}`, undefined, { ...headers, ...issued.body.headers }, { rawBody: body });
  assert.equal(put.statusCode, 200, JSON.stringify(put.body));
}

async function recordAndFinish(stores, headers, patient, encounter) {
  await request(stores, "PUT", `/v1/eye/patients/${patient.patientId}/voice-consent`, { consented: true }, headers);
  const started = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, headers);
  assert.equal(started.statusCode, 201, JSON.stringify(started.body));
  const sessionId = started.body.session.sessionId;
  await uploadChunk(stores, headers, sessionId, 0, Buffer.from("a"));
  await uploadChunk(stores, headers, sessionId, 1, Buffer.from("b"));
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${sessionId}/finish`, { chunkCount: 2, durationSec: 40 }, headers);
  assert.equal(finished.statusCode, 200, JSON.stringify(finished.body));
  return finished.body.session;
}

function request(stores, method, path, body, headers = {}, extra = {}) {
  return handleEyeApiRequest({
    method,
    path,
    body,
    headers,
    platformStore: stores.platformStore,
    eyeStore: stores.eyeStore,
    blobStore: stores.blobStore,
    voiceEngine: stores.voiceEngine,
    voiceConfig: stores.voiceConfig,
    now: () => NOW,
    sessionSecret: "test-session-secret",
    ...extra
  });
}

// Firestore の最小の代わり（doc の get/set/create、等価・範囲の where、トランザクション）
class FakeFirestore {
  constructor() {
    this.docs = new Map();
    this.queries = [];
  }

  doc(path) {
    const db = this;
    return {
      path,
      async get() { return snapshot(db.docs.get(path)); },
      async set(data) { db.docs.set(path, structuredClone(data)); },
      async create(data) {
        if (db.docs.has(path)) throw Object.assign(new Error("exists"), { code: 6 });
        db.docs.set(path, structuredClone(data));
      },
      collection(name) {
        const prefix = `${path}/${name}/`;
        return {
          where(field, op, value) {
            db.queries.push([name, field, op]);
            return {
              async get() {
                const matched = [...db.docs.entries()]
                  .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
                  .map(([, data]) => data)
                  .filter((data) => (op === "==" ? data[field] === value : String(data[field]) >= String(value)));
                return { docs: matched.map((data) => ({ data: () => structuredClone(data) })) };
              }
            };
          }
        };
      }
    };
  }

  async runTransaction(fn) {
    return fn({
      get: (ref) => ref.get(),
      set: (ref, data) => { this.docs.set(ref.path, structuredClone(data)); }
    });
  }
}

function snapshot(data) {
  return { exists: Boolean(data), data: () => structuredClone(data) };
}
