// 区切り録音（録音中の書き起こし・下書き）: 区間の書き起こしは同じ番号で何度呼んでも 1 回、順番が前後しても区間の順に並ぶ、
// カルテの文脈（今の記載・前回の記載・処方・病名・検査値）が識別情報なしで指示文に届く、下書きの版の数、終了で残りを書き起こす、
// 古い録音（区切りなし・古い下書きの形）も読める、医師の直しが残る、上限。AI は fake（と fake の fetch）だけ。
import assert from "node:assert/strict";
import { test } from "node:test";
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "../../../packages/auth-client/src/index.js";
import { VOICE_MAX_DRAFTS_PER_SESSION, VOICE_MAX_SEGMENT_BYTES } from "../../../packages/eye-contracts/src/index.js";
import { createSignedSession } from "../../platform-api/src/auth/session.js";
import { MemoryPlatformStore } from "../../platform-api/src/store/memory-store.js";
import { handleEyeApiRequest } from "../src/server.js";
import { MemoryBlobStore } from "../src/store/blob-store.js";
import { MemoryEyeStore } from "../src/store/memory-store.js";
import { FAKE_AUDIO_PREFIX, FakeVoiceEngine, GeminiVoiceEngine } from "../src/voice-engine.js";
import { hintWords, transcriptionTextLength, VOICE_PROMPT_VERSION, VOICE_TRANSCRIPTION_TEXT_BUDGET } from "../src/voice-prompts.js";
import { planSegments, SEGMENT_RULES } from "../scripts/voice-rolling-replay.mjs";

const NOW = new Date("2026-12-07T01:00:00.000Z");
const TOKYO_URL = "https://asia-northeast1-aiplatform.googleapis.com/v1/projects/halunasu-eye-stg/locations/asia-northeast1/publishers/google/models/gemini-3.5-flash:generateContent";

const SEGMENTS = [
  ["1: 今日はどうされましたか。", "2: 右眼がかすんで見えにくいです。"],
  ["2: 一か月くらい前からです。", "1: 眼圧は右が15、左が16です。"],
  ["1: 今の点眼はそのまま続けましょう。"],
  ["1: 4週後にまた見せてください。", "2: わかりました。"],
  ["1: 目薬は1日1回です。"]
];

test("prompt version is bumped for the Do chart flag", () => {
  assert.equal(VOICE_PROMPT_VERSION, "voice-2026-12-08.1");
});

test("a segment is transcribed once: a repeated call returns the stored lines without calling the AI", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  assert.equal(session.segmented, true);
  assert.deepEqual(session.transcribedSegments, []);
  assert.equal(session.draftRevision, 0);

  await uploadSegment(stores, doctor, session.sessionId, 0);
  const first = await transcribe(stores, doctor, session.sessionId, 0);
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.lines, [
    { i: 0, segment: 0, speaker: "1", text: "今日はどうされましたか。" },
    { i: 1, segment: 0, speaker: "2", text: "右眼がかすんで見えにくいです。" }
  ]);
  assert.deepEqual(first.body.session.transcribedSegments, [0]);
  assert.equal(first.body.session.status, "recording");
  assert.deepEqual(first.body.session.usage, { inputTokens: 1200, audioTokens: 1000, outputTokens: 150 });
  const calls = stores.voiceEngine.requests.length;

  const again = await transcribe(stores, doctor, session.sessionId, 0);
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.body.lines, first.body.lines);
  assert.equal(stores.voiceEngine.requests.length, calls, "the AI is not called again");
  assert.equal(again.body.session.transcript.length, 2);

  // 届いていない区間は 409（送り直してもらう）、番号の形が違えば 400
  const missing = await transcribe(stores, doctor, session.sessionId, 1);
  assert.equal(missing.statusCode, 409);
  assert.equal(missing.body.error, "voice_chunks_missing");
  assert.deepEqual(missing.body.details.missing, [1]);
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/segments/abc/transcribe`, {}, doctor)).statusCode, 400);
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/segments/160/transcribe`, {}, doctor)).statusCode, 400);

  // 書き起こしの要求: 音声は区間 1 つだけ、温度 0・thinking 0・ツールなし
  const [body] = stores.voiceEngine.requests;
  const audioPart = body.contents[0].parts.find((part) => part.inlineData);
  assert.ok(Buffer.from(audioPart.inlineData.data, "base64").toString().startsWith(FAKE_AUDIO_PREFIX));
  assert.equal(body.generationConfig.temperature, 0);
  assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  assert.equal(body.tools, undefined);

  // 書き起こせるのは医師だけ
  const viewer = await signedHeaders(stores.platformStore, "viewer");
  assert.equal((await transcribe(stores, viewer, session.sessionId, 0)).statusCode, 403);
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/draft`, {}, viewer)).statusCode, 403);
});

test("out-of-order segment calls are stored in segment order with stable line numbers; the previous lines come from earlier segments", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  for (const index of [0, 1, 2]) await uploadSegment(stores, doctor, session.sessionId, index);

  await transcribe(stores, doctor, session.sessionId, 2);
  await transcribe(stores, doctor, session.sessionId, 0);
  const third = await transcribe(stores, doctor, session.sessionId, 1);
  const transcript = third.body.session.transcript;
  assert.deepEqual(transcript.map((line) => [line.segment, line.i]), [[0, 1], [0, 2], [1, 3], [1, 4], [2, 0]]);
  assert.deepEqual(transcript.map((line) => line.text), [
    "今日はどうされましたか。", "右眼がかすんで見えにくいです。", "一か月くらい前からです。", "眼圧は右が15、左が16です。", "今の点眼はそのまま続けましょう。"
  ]);
  assert.deepEqual(third.body.lines.map((line) => line.i), [3, 4]);
  assert.deepEqual(third.body.session.transcribedSegments, [0, 1, 2]);

  // 区間 1 の要求には、それより前の区間（0）の最後の行だけが「直前の発言」として役割の印付きで入る（区間 2 の行は入らない）。
  // 古い番号の行（1/2）は番号の決まり（1 医師・2 患者）で印にする
  const segmentOneRequest = stores.voiceEngine.requests[2].contents[0].parts.at(-1).text;
  assert.match(segmentOneRequest, /直前の発言[^\n]*\n医: 今日はどうされましたか。\n患: 右眼がかすんで見えにくいです。\n/u);
  assert.ok(!segmentOneRequest.includes("今の点眼はそのまま"));
  // 区間 0 の要求には直前の発言がない
  assert.ok(!stores.voiceEngine.requests[1].contents[0].parts.at(-1).text.includes("直前の発言"));

  // 同時に 2 つの区間を頼まれても、どちらの行も残る（保存のぶつかりは読み直して当て直す）
  for (const index of [3, 4]) await uploadSegment(stores, doctor, session.sessionId, index);
  const [left, right] = await Promise.all([transcribe(stores, doctor, session.sessionId, 4), transcribe(stores, doctor, session.sessionId, 3)]);
  assert.equal(left.statusCode, 200, JSON.stringify(left.body));
  assert.equal(right.statusCode, 200, JSON.stringify(right.body));
  const stored = await stores.eyeStore.getVoiceSession(session.orgId, session.sessionId);
  assert.deepEqual(stored.transcribedSegments, [0, 1, 2, 3, 4]);
  assert.deepEqual(stored.transcript.map((line) => line.segment), [0, 0, 1, 1, 2, 3, 3, 4]);
  assert.equal(new Set(stored.transcript.map((line) => line.i)).size, 8, "line numbers are unique");
  assert.equal(stored.usage.audioTokens, 5000, "usage of every call is kept");
});

test("the chart context reaches the prompts (current / previous per field, prescriptions, exam) without identifiers", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { patient, session } = await startSegmented(stores, doctor);
  await uploadSegment(stores, doctor, session.sessionId, 0);
  await uploadSegment(stores, doctor, session.sessionId, 1);
  const context = chartContext({
    memo: "鈴木 一郎さん（000123、1950/04/01 生）右眼のかすみの訴え",
    extra: { ageBand: "30代", sex: "female" }
  });
  assert.equal((await transcribe(stores, doctor, session.sessionId, 0, context)).statusCode, 200);
  const drafted = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/draft`, { context }, doctor);
  assert.equal(drafted.statusCode, 200, JSON.stringify(drafted.body));

  const [transcription, draft] = stores.voiceEngine.requests;
  const hints = transcription.contents[0].parts.at(-1).text;
  assert.match(hints, /キサラタン/u);
  assert.match(hints, /緑内障/u);
  // 検査値は聞き取りの手がかりに入れない（数の聞き取りが崩れたため。下書きと数値の照合にだけ使う）
  assert.ok(!/右22|左16|0\.3 \(1\.2\)/u.test(hints), hints);

  const text = draft.contents[0].parts[0].text;
  // Do カルテでなければ（録音中の下書き・既定）今の記載だけ。前回の記載は送らない。空の欄は送らない
  assert.match(text, /■plan\n今: キサラタン 両眼 1日1回 継続\n\n書き起こし/u);
  assert.match(text, /■chiefComplaint\n今: ＊＊＊さん（＊＊＊、＊＊＊ 生）右眼のかすみの訴え\n■/u);
  assert.ok(!text.includes("前回"), "no previous without the Do flag");
  assert.ok(!/■(?:history|findings|assessment|counselling|nextVisit)/u.test(text), "empty fields are not sent");
  // 処方・病名は名前だけ
  assert.match(text, /処方: キサラタン、ヒアレイン\n/u);
  assert.match(text, /検査値: 右眼 視力 0\.3 \(1\.2\) \/ 眼圧 22、左眼 視力 0\.7 \/ 眼圧 16/u);
  assert.match(text, /病名: 緑内障/u);
  // 年代・性別はサーバーの記録（画面の値は使わない）
  assert.match(text, /参考: 70代・男性/u);
  // 書き起こしの行は役割の印、区間の印は付けない
  assert.match(text, /\[0\] 医: 今日はどうされましたか。/u);
  assert.ok(!text.includes("#区間"));
  // 指示: 今の記載を繰り返さない・消さない、前回からの写しは基準、食い違いは conflicts、新しい診断・治療は足さない、左右と数値は conflicts
  const system = draft.systemInstruction.parts[0].text;
  assert.match(system, /今の記載にある内容は書かない（言い換え・要約も）/u);
  assert.match(system, /今の記載を消す・書き換える提案はしない/u);
  assert.ok(!system.includes("Do カルテ"), "the Do rule is only for Do charts");
  assert.match(system, /言われていない病名・診断・治療・処方・検査を加えず/u);
  assert.match(system, /食い違う内容（左右・数値[^）]*）は add に書かず、直さず、conflicts/u);
  assert.match(system, /書くことのある欄だけ入れ/u);
  assert.equal(draft.generationConfig.responseMimeType, "application/json");
  assert.deepEqual(draft.generationConfig.thinkingConfig, { thinkingBudget: 0 });

  const sent = JSON.stringify(stores.voiceEngine.requests);
  const orgId = session.orgId;
  for (const secret of ["鈴木", "一郎", "スズキ", "イチロウ", "000123", "1950/04/01", "1950-04-01", patient.patientId, session.encounterId, session.sessionId, orgId, "asaoka", "eye-doctor"]) {
    assert.ok(!sent.includes(secret), `the request must not contain ${secret}`);
  }
  // 監査の記録にも内容・氏名は入らない
  const audits = await stores.eyeStore.listAuditLogs(orgId);
  const payloads = JSON.stringify(audits.filter((entry) => entry.eventType.startsWith("eye.voice_")).map((entry) => entry.safePayload));
  assert.ok(!payloads.includes("鈴木") && !payloads.includes("キサラタン"));

  // 「Do カルテ：する」で完了: 前回の記載（今と同じなら「今と同じ」・前回だけの欄も）と Do の決まりが入る
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 2, durationSec: 40, doChart: true, context }, doctor);
  assert.equal(finished.statusCode, 200, JSON.stringify(finished.body));
  assert.equal(finished.body.session.doChart, true);
  const final = stores.voiceEngine.requests.at(-1);
  const finalText = final.contents[0].parts[0].text;
  assert.match(finalText, /■plan\n今: キサラタン 両眼 1日1回 継続\n前回: 今と同じ\n/u);
  assert.match(finalText, /■nextVisit\n今: （空）\n前回: 4週後/u);
  assert.match(final.systemInstruction.parts[0].text, /このカルテは Do カルテ（前回の記載を写して始めた）/u);
  assert.match(final.systemInstruction.parts[0].text, /前回と同じ内容は言い換えも書かない/u);

  // 文脈の形が違えば 400（AI は呼ばない）
  const before = stores.voiceEngine.requests.length;
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/draft`, { context: { fields: { plan: "文字列" } } }, doctor)).statusCode, 400);
  assert.equal((await transcribe(stores, doctor, session.sessionId, 1, { exam: [] })).statusCode, 400);
  assert.equal(stores.voiceEngine.requests.length, before);
});

test("rolling drafts: revision and basedOn counters, the same input is not re-sent, number checks are stored, the draft cap", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  const draftPath = `/v1/eye/voice-sessions/${session.sessionId}/draft`;
  const context = chartContext();

  // 書き起こしがまだなければ何もしない
  const empty = await request(stores, "POST", draftPath, { context }, doctor);
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.body.session.draftRevision, 0);
  assert.equal(empty.body.session.draft, null);
  assert.equal(stores.voiceEngine.requests.length, 0);

  await uploadSegment(stores, doctor, session.sessionId, 0);
  await transcribe(stores, doctor, session.sessionId, 0);
  const first = await request(stores, "POST", draftPath, { context }, doctor);
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(first.body.session.status, "recording", "a rolling draft keeps recording");
  assert.equal(first.body.session.draftRevision, 1);
  assert.equal(first.body.session.draftBasedOn, 2);
  assert.equal(first.body.session.draftCalls, 1);
  assert.equal(first.body.session.draft.format, 2);
  assert.deepEqual(first.body.session.draft.chiefComplaint, { add: "右眼のかすみ", conflicts: [], unchanged: false, evidence: [1] });
  // 根拠の行番号は、いまある書き起こしの行だけ（fake の下書きは 3〜6 行目も指すが、まだない）
  assert.deepEqual(first.body.session.draft.findings.evidence, []);
  assert.equal(first.body.session.draftInputHash, undefined, "the input hash is not exposed");
  // 下書きの数値は検査値と照らし合わせて残す（fake の所見「眼圧 右15 左16」、検査は右 22）
  assert.deepEqual(first.body.session.draft.numberChecks.findings.map(({ text, kind, eye, examValue, status }) => ({ text, kind, eye, examValue, status })), [
    { text: "15", kind: "iop", eye: "R", examValue: "22", status: "mismatch" }
  ]);
  assert.equal(first.body.session.draft.numberChecks.nextVisit, undefined);

  // 同じ書き起こし・同じ文脈なら作り直さない
  const same = await request(stores, "POST", draftPath, { context }, doctor);
  assert.equal(same.body.session.draftRevision, 1);
  assert.equal(stores.voiceEngine.requests.length, 2);
  // 文脈が変われば作り直す
  const changed = await request(stores, "POST", draftPath, { context: chartContext({ memo: "医師のメモ" }) }, doctor);
  assert.equal(changed.body.session.draftRevision, 2);

  await uploadSegment(stores, doctor, session.sessionId, 1);
  await transcribe(stores, doctor, session.sessionId, 1);
  const second = await request(stores, "POST", draftPath, { context }, doctor);
  assert.equal(second.body.session.draftRevision, 3);
  assert.equal(second.body.session.draftBasedOn, 4);
  assert.equal(second.body.session.draftCalls, 3);
  assert.deepEqual(second.body.session.draft.findings.evidence, [3]);

  // AI の応答が JSON でなければ 502、前の下書きは残る（録音は続く）
  stores.voiceEngine.draft = "下書きです";
  await uploadSegment(stores, doctor, session.sessionId, 2);
  await transcribe(stores, doctor, session.sessionId, 2);
  const broken = await request(stores, "POST", draftPath, { context }, doctor);
  assert.equal(broken.statusCode, 502);
  const kept = await stores.eyeStore.getVoiceSession(session.orgId, session.sessionId);
  assert.equal(kept.status, "recording");
  assert.equal(kept.draftRevision, 3);
  assert.equal(kept.draftCalls, 4, "the failed call is counted");

  // 録音中に頼める回数には上限がある
  stores.eyeStore.forOrg(stores.eyeStore.voiceSessions, session.orgId).get(session.sessionId).draftCalls = VOICE_MAX_DRAFTS_PER_SESSION;
  stores.voiceEngine.draft = new FakeVoiceEngine().draft;
  const capped = await request(stores, "POST", draftPath, { context }, doctor);
  assert.equal(capped.statusCode, 429);
  assert.equal(capped.body.error, "voice_draft_limit");
});

test("finish transcribes only the segments not yet transcribed, then makes one final draft", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  for (const index of [0, 1, 2]) await uploadSegment(stores, doctor, session.sessionId, index);
  await transcribe(stores, doctor, session.sessionId, 0);
  const context = chartContext();
  await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/draft`, { context }, doctor);
  assert.equal(stores.voiceEngine.requests.length, 2);

  // 区間 3 が届いていなければ 409
  const missing = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 4, durationSec: 70, context }, doctor);
  assert.equal(missing.statusCode, 409);
  assert.deepEqual(missing.body.details.missing, [3]);

  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 3, durationSec: 70, stopToFinishMs: 600, context }, doctor);
  assert.equal(finished.statusCode, 200, JSON.stringify(finished.body));
  const ready = finished.body.session;
  assert.equal(ready.status, "ready");
  // 処理時間の記録: 区間ごと（録音中・完了のあと）と、完了から下書きまで
  assert.deepEqual(Object.keys(ready.timings.segments).sort(), ["0", "1", "2"]);
  assert.equal(ready.timings.segments[0].phase, "recording");
  assert.equal(ready.timings.segments[2].phase, "finish");
  assert.ok(Number.isInteger(ready.timings.segments[1].ms) && ready.timings.segments[1].bytes > 0);
  const timing = ready.timings.finish;
  assert.equal(timing.kind, "finish");
  assert.equal(timing.segmentsAtFinish, 2);
  assert.equal(timing.stopToFinishMs, 600);
  assert.equal(timing.totalMs, 600 + timing.serverMs);
  assert.ok(timing.serverMs >= timing.transcribeMs + timing.draftMs);
  assert.deepEqual(ready.transcribedSegments, [0, 1, 2]);
  assert.equal(ready.transcript.length, 5);
  assert.equal(ready.draftRevision, 2);
  assert.equal(ready.draftBasedOn, 5);
  assert.equal(ready.draftCalls, 1, "the final draft is not counted against the cap");
  const requests = stores.voiceEngine.requests.slice(2);
  const audio = requests.filter((body) => body.contents[0].parts.some((part) => part.inlineData));
  assert.equal(audio.length, 2, "only segments 1 and 2 are transcribed at finish");
  assert.equal(requests.length, 3, "two transcriptions + one final draft");
  // 区間 1 の要求には区間 0 の行が直前の発言として入る
  assert.match(audio[0].contents[0].parts.at(-1).text, /患: 右眼がかすんで見えにくいです。/u);

  const audits = await stores.eyeStore.listAuditLogs(session.orgId);
  assert.ok(audits.some((entry) => entry.eventType === "eye.voice_finished"));
  // 2 回目の終了は今の状態を返すだけ
  const repeated = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 3, durationSec: 70, context }, doctor);
  assert.equal(repeated.body.session.status, "ready");
  assert.equal(stores.voiceEngine.requests.length, 5);
  // 終わったあとの区間の書き起こし: 済んだものは返す、まだのものは 409
  assert.equal((await transcribe(stores, doctor, session.sessionId, 1)).statusCode, 200);
  assert.equal((await transcribe(stores, doctor, session.sessionId, 7)).statusCode, 409);
});

test("finish skips the final draft when the rolling draft already used every line with the same context", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  await uploadSegment(stores, doctor, session.sessionId, 0);
  await transcribe(stores, doctor, session.sessionId, 0);
  const context = chartContext();
  await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/draft`, { context }, doctor);
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 1, durationSec: 20, context }, doctor);
  assert.equal(finished.body.session.status, "ready");
  assert.equal(finished.body.session.draftRevision, 1);
  assert.equal(stores.voiceEngine.requests.length, 2, "no extra AI call");
});

test("a failing segment does not fail the session; finish failures keep the code and retry resumes the pending segments", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  for (const index of [0, 1]) await uploadSegment(stores, doctor, session.sessionId, index);
  stores.voiceEngine.failNext = 1;
  const failed = await transcribe(stores, doctor, session.sessionId, 0);
  assert.equal(failed.statusCode, 502);
  assert.equal(failed.body.message, "engine_http_503");
  const still = await stores.eyeStore.getVoiceSession(session.orgId, session.sessionId);
  assert.equal(still.status, "recording");
  assert.deepEqual(still.transcribedSegments, []);
  assert.equal((await transcribe(stores, doctor, session.sessionId, 0)).statusCode, 200, "the same segment can be sent again");

  // 終了のときの書き起こしが失敗 → failed（段は transcribe）。やり直しは残りの区間から
  stores.voiceEngine.failNext = 1;
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 2, durationSec: 40 }, doctor);
  assert.equal(finished.body.session.status, "failed");
  assert.deepEqual(finished.body.session.error, { code: "engine_http_503", step: "transcribe" });
  const before = stores.voiceEngine.requests.length;
  const retried = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/retry`, { context: chartContext() }, doctor);
  assert.equal(retried.statusCode, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.session.status, "ready");
  assert.deepEqual(retried.body.session.transcribedSegments, [0, 1]);
  const audio = stores.voiceEngine.requests.slice(before).filter((body) => body.contents[0].parts.some((part) => part.inlineData));
  assert.equal(audio.length, 1, "segment 0 is not transcribed again");

  // 何も話されていない（全区間が空）なら transcript_empty
  const { session: silent } = await startSegmented(stores, doctor);
  await uploadSegment(stores, doctor, silent.sessionId, 0, []);
  const empty = await request(stores, "POST", `/v1/eye/voice-sessions/${silent.sessionId}/finish`, { chunkCount: 1, durationSec: 20 }, doctor);
  assert.deepEqual(empty.body.session.error, { code: "transcript_empty", step: "transcribe" });
  assert.deepEqual(empty.body.session.transcribedSegments, [0]);
});

test("old sessions keep working: non-segmented finish, the old draft shape is served in the new shape, segment calls are refused", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { patient, encounter } = await createEncounter(stores, doctor);
  await request(stores, "PUT", `/v1/eye/patients/${patient.patientId}/voice-consent`, { consented: true }, doctor);
  const started = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm" }, doctor);
  const sessionId = started.body.session.sessionId;
  assert.equal(started.body.session.segmented, false);
  await uploadSegment(stores, doctor, sessionId, 0);
  assert.equal((await transcribe(stores, doctor, sessionId, 0)).statusCode, 409, "segment calls need a segmented session");
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${sessionId}/finish`, { chunkCount: 1, durationSec: 30 }, doctor);
  assert.equal(finished.body.session.status, "ready");
  assert.equal(finished.body.session.transcript.length, 2);
  assert.equal(finished.body.session.draft.format, 2);

  // 以前に保存された録音（区切りの項目なし・下書きの欄が文字列）
  const orgId = started.body.session.orgId;
  const legacy = {
    sessionId: "evs_legacy",
    orgId,
    encounterId: encounter.encounterId,
    patientId: patient.patientId,
    status: "ready",
    mimeType: "audio/webm",
    chunkCount: 1,
    durationSec: 30,
    createdAt: "2026-11-30T01:00:00.000Z",
    createdBy: { memberId: "m", displayName: "d" },
    updatedAt: "2026-11-30T01:00:00.000Z",
    audioPrefix: `voice/orgs/${orgId}/sessions/evs_legacy/`,
    audioDeletedAt: null,
    transcript: [{ i: 0, speaker: "1", text: "点眼は続けます" }, { i: 1, speaker: "2", text: "はい" }],
    speakerRoles: { 1: "doctor", 2: "patient", 3: "family" },
    draft: { chiefComplaint: "", history: "", findings: "", assessment: "", plan: "点眼継続", counselling: "", nextVisit: "", evidence: { plan: [0] } },
    model: "gemini-3.5-flash",
    promptVersion: "voice-2026-11-29.1",
    usage: { inputTokens: 1, audioTokens: 1, outputTokens: 1 },
    error: null,
    importedFields: [],
    revision: 3,
    schemaVersion: 1
  };
  await stores.eyeStore.createVoiceSession(orgId, legacy);
  const listed = await request(stores, "GET", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, undefined, doctor);
  const view = listed.body.sessions.find((item) => item.sessionId === "evs_legacy");
  assert.equal(view.draft.format, 2);
  assert.deepEqual(view.draft.plan, { add: "点眼継続", conflicts: [], unchanged: false, evidence: [0] });
  assert.equal(view.draft.evidence, undefined);
  assert.equal(view.draftRevision, 1);
  assert.equal(view.draftBasedOn, 2);
  assert.equal(view.segmented, false);
  assert.deepEqual(view.doctorEdits, {});
  assert.equal((await stores.eyeStore.getVoiceSession(orgId, "evs_legacy")).draft.plan, "点眼継続", "the stored record is not rewritten by reading");

  // 古い録音も直して取り込める（AI の文は古い下書きの文）
  const edited = await request(stores, "PATCH", `/v1/eye/voice-sessions/evs_legacy`, { edits: { plan: "点眼継続（キサラタン）" }, status: "imported", importedFields: ["plan"] }, doctor);
  assert.equal(edited.statusCode, 200, JSON.stringify(edited.body));
  assert.deepEqual(edited.body.session.importedDetails.plan, { edited: true, importedAt: NOW.toISOString(), aiText: "点眼継続", text: "点眼継続（キサラタン）" });
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/evs_legacy/draft`, {}, doctor)).statusCode, 409, "no draft after import");
});

test("doctor edits are stored with the AI text; import records which fields were edited", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  await uploadSegment(stores, doctor, session.sessionId, 0);
  await transcribe(stores, doctor, session.sessionId, 0);
  await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/draft`, { context: chartContext() }, doctor);
  const path = `/v1/eye/voice-sessions/${session.sessionId}`;

  // 録音中に直せる
  const during = await request(stores, "PATCH", path, { edits: { chiefComplaint: "右眼のかすみ（1か月前から）" } }, doctor);
  assert.equal(during.statusCode, 200, JSON.stringify(during.body));
  assert.deepEqual(during.body.session.doctorEdits.chiefComplaint, { text: "右眼のかすみ（1か月前から）", editedAt: NOW.toISOString(), aiText: "右眼のかすみ", draftRevision: 1 });
  assert.equal(during.body.session.status, "recording");

  // 新しい下書きが来ても、直した文は残る
  await uploadSegment(stores, doctor, session.sessionId, 1);
  await transcribe(stores, doctor, session.sessionId, 1);
  const refreshed = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/draft`, { context: chartContext() }, doctor);
  assert.equal(refreshed.body.session.draftRevision, 2);
  assert.equal(refreshed.body.session.doctorEdits.chiefComplaint.text, "右眼のかすみ（1か月前から）");

  await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 2, durationSec: 40, context: chartContext() }, doctor);
  // 空にした欄も「直した」として残す
  const cleared = await request(stores, "PATCH", path, { edits: { history: "" } }, doctor);
  assert.equal(cleared.body.session.doctorEdits.history.text, "");

  const imported = await request(stores, "PATCH", path, { status: "imported", importedFields: ["chiefComplaint", "nextVisit"], edits: { nextVisit: "4週後" } }, doctor);
  assert.equal(imported.statusCode, 200, JSON.stringify(imported.body));
  assert.equal(imported.body.session.importedDetails.chiefComplaint.edited, true);
  assert.equal(imported.body.session.importedDetails.chiefComplaint.text, "右眼のかすみ（1か月前から）");
  assert.equal(imported.body.session.importedDetails.chiefComplaint.aiText, "右眼のかすみ");
  // AI の文と同じに「直した」ものは、直していない扱い
  assert.equal(imported.body.session.importedDetails.nextVisit.edited, false);
  assert.deepEqual(imported.body.session.importedFields, ["chiefComplaint", "nextVisit"]);
  const audits = await stores.eyeStore.listAuditLogs(session.orgId);
  assert.deepEqual(audits.find((entry) => entry.eventType === "eye.voice_imported").safePayload, { fields: ["chiefComplaint", "nextVisit"], editedFields: ["chiefComplaint"] });

  // 取り込んだあとに直すだけ・破棄したあとに直すのは 409、欄の名前・長さが違えば 400
  assert.equal((await request(stores, "PATCH", path, { edits: { plan: "x" } }, doctor)).statusCode, 409);
  assert.equal((await request(stores, "PATCH", path, { edits: { diagnoses: "x" } }, doctor)).statusCode, 400);
  assert.equal((await request(stores, "PATCH", path, { edits: { plan: "x".repeat(4001) } }, doctor)).statusCode, 400);
  const { session: other } = await startSegmented(stores, doctor);
  await request(stores, "PATCH", `/v1/eye/voice-sessions/${other.sessionId}`, { status: "discarded" }, doctor);
  assert.equal((await request(stores, "PATCH", `/v1/eye/voice-sessions/${other.sessionId}`, { edits: { plan: "x" } }, doctor)).statusCode, 409);
});

test("caps: segment size, long context text is cut, segment count", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  const stored = await stores.eyeStore.getVoiceSession(session.orgId, session.sessionId);
  // 大きすぎる区間は 413（AI へ送らない）
  stores.blobStore.objects.set(`${stored.audioPrefix}0000.webm`, { body: Buffer.alloc(VOICE_MAX_SEGMENT_BYTES + 1), contentType: "audio/webm", size: VOICE_MAX_SEGMENT_BYTES + 1 });
  const large = await transcribe(stores, doctor, session.sessionId, 0);
  assert.equal(large.statusCode, 413);
  assert.equal(large.body.error, "voice_segment_too_large");
  assert.equal(stores.voiceEngine.requests.length, 0);

  // 長すぎる文脈は切り詰めて送る
  await uploadSegment(stores, doctor, session.sessionId, 1);
  const context = chartContext();
  context.fields.history = { current: "経".repeat(6000), previous: "" };
  context.prescriptions = Array.from({ length: 50 }, (_, index) => `薬${index}`);
  assert.equal((await transcribe(stores, doctor, session.sessionId, 1, context)).statusCode, 200);
  const drafted = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/draft`, { context }, doctor);
  assert.equal(drafted.statusCode, 200);
  const text = stores.voiceEngine.requests.at(-1).contents[0].parts[0].text;
  // 文脈は 4000 字・30 件で受け、下書きの要求には各欄 300 字（中を略す）・処方の名前 15 件まで
  const stored2 = await stores.eyeStore.getVoiceSession(session.orgId, session.sessionId);
  assert.ok(stored2.transcript.length > 0);
  const history = text.match(/■history\n今: ([^\n]*)/u)[1];
  assert.equal(history.length, 300);
  assert.match(history, /^経+…（略）…経+$/u);
  assert.ok(text.includes("薬14") && !text.includes("薬15"));

  // 区間の番号は 0〜159（チャンクの URL も同じ）
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/chunks`, { index: 159, contentType: "audio/webm" }, doctor)).statusCode, 200);
  assert.equal((await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/chunks`, { index: 160, contentType: "audio/webm" }, doctor)).statusCode, 400);
});

test("the segmented flow through the Gemini adapter with a fake fetch posts only to Tokyo with thinking 0", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const isAudio = body.contents[0].parts.some((part) => part.inlineData);
    const text = isAudio ? "1: 眼圧は右22です。" : JSON.stringify({ findings: { add: "眼圧 右22", conflicts: [], unchanged: false, evidence: [0] } });
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }) };
  };
  const stores = createStores();
  stores.voiceEngine = new GeminiVoiceEngine({ project: "halunasu-eye-stg", fetchImpl, tokenProvider: async () => "t" });
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  await uploadSegment(stores, doctor, session.sessionId, 0);
  assert.equal((await transcribe(stores, doctor, session.sessionId, 0, chartContext())).statusCode, 200);
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 1, durationSec: 20, context: chartContext() }, doctor);
  assert.equal(finished.body.session.status, "ready");
  assert.equal(finished.body.session.draft.findings.add, "眼圧 右22");
  assert.equal(finished.body.session.draft.numberChecks, undefined, "matches the exam value");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, TOKYO_URL);
    assert.deepEqual(call.body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    assert.equal(call.body.generationConfig.temperature, 0);
    assert.equal(call.body.tools, undefined);
  }
});

test("the test-audio splitter uses the web rules (cut at the first silence after 30 s, force a cut at 45 s) and keeps no silent tail", () => {
  assert.deepEqual([SEGMENT_RULES.minSec, SEGMENT_RULES.maxSec, SEGMENT_RULES.silenceSec], [30, 45, 0.7]);
  assert.equal(SEGMENT_RULES.draftEverySec, undefined, "no rolling drafts in the replay");
  const silences = [{ start: 4, end: 5.4 }, { start: 16, end: 17 }, { start: 20, end: 21 }, { start: 33, end: 34 }, { start: 98.9, end: 100 }];
  const plan = planSegments(100, silences);
  assert.deepEqual(plan.map((segment) => [Number(segment.start.toFixed(1)), Number(segment.end.toFixed(1))]), [[0, 33.5], [33.5, 78.5], [78.5, 100]]);
  assert.equal(plan[0].cutSilenceSec, 1);
  assert.equal(plan[1].cutSilenceSec, 0, "forced cut");
  assert.equal(plan.at(-1).cutSilenceSec, null);
  // 無音がなければ 45 秒ごと
  assert.deepEqual(planSegments(100, []).map((segment) => segment.end), [45, 90, 100]);
});

// --- 2026-12-07 の調整（区間 30〜45 秒・録音中の下書きなし・区間ごとの要求を小さく・下書きで話し手と数をそろえる）---

test("cost guard: a segment transcription request stays small (instruction + hints ≤ 600 chars, last 2 previous lines only, no exam values)", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  // 大きなカルテの文脈（処方 30・病名 30・長い文）と、長い発言の前の区間
  const big = chartContext({
    extra: {
      prescriptions: Array.from({ length: 30 }, (_, index) => `テスト薬${index}点眼液 両眼 1日${(index % 4) + 1}回`),
      diagnoses: Array.from({ length: 30 }, (_, index) => `病名その${index}`)
    }
  });
  const long = Array.from({ length: 4 }, (_, index) => `${(index % 2) + 1}: ${"とても長い発言です。".repeat(30)}${index}`);
  await uploadSegment(stores, doctor, session.sessionId, 0, long);
  await uploadSegment(stores, doctor, session.sessionId, 1);
  assert.equal((await transcribe(stores, doctor, session.sessionId, 0, big)).statusCode, 200);
  assert.equal((await transcribe(stores, doctor, session.sessionId, 1, big)).statusCode, 200);
  const [first, second] = stores.voiceEngine.requests;
  const withoutAudio = (body) => JSON.stringify({ ...body, contents: body.contents.map((content) => ({ ...content, parts: content.parts.filter((part) => !part.inlineData) })) });
  // 指示＋手がかり（前の発言なし）は 600 字まで、前の発言（2 行・各 60 字）を入れても 760 字まで
  assert.ok(transcriptionTextLength(first) <= VOICE_TRANSCRIPTION_TEXT_BUDGET, `first segment text ${transcriptionTextLength(first)}`);
  assert.ok(transcriptionTextLength(second) <= VOICE_TRANSCRIPTION_TEXT_BUDGET + 160, `second segment text ${transcriptionTextLength(second)}`);
  assert.ok(withoutAudio(second).length <= 1400, `request body without audio ${withoutAudio(second).length}`);
  const text = second.contents[0].parts.at(-1).text;
  // 直前の発言は最後の 2 行だけ、各行は後ろ 60 字
  assert.equal((text.match(/^[医患家ス]: /gmu) || []).length, 2);
  assert.match(text, /^患: …ても長い発言です。(?:とても長い発言です。)+3$/mu);
  assert.ok(!text.includes("0\n") && !/とても長い発言です。0/u.test(text), "older lines are not sent");
  // 手がかりは 1 行・重複なし・40 語まで。カルテの薬・病名が先、検査値は入らない
  const hintLine = text.split("\n").at(-1);
  const words = hintLine.replace(/^.*出てくる可能性のある語: /u, "").split("、");
  assert.ok(words.length <= 40 && new Set(words).size === words.length, `${words.length} hints`);
  assert.equal(words[0], "テスト薬0点眼液");
  assert.ok(!/右22|左16/u.test(text));
  // 指示: 役割の印と決め方の 1 行、数は算用数字、途中から始まる音声は最初の音から、聞き取れない所は（不明）
  const system = second.systemInstruction.parts[0].text;
  assert.match(system, /行の先頭に話し手を付けます: 医:医師、患:患者、家:家族・付き添い、ス:スタッフ。/u);
  assert.match(system, /医師は質問・説明・指示、患者は症状を話す、家族は患者のことを話す、スタッフは検査値を報告します。/u);
  // 指示は 2026-12-07.2（290 字）より長くしない
  assert.ok(system.length <= 290, `transcription instruction ${system.length}`);
  assert.match(system, /数は算用数字で書きます（0\.4、-1\.50、22）/u);
  assert.match(system, /途中から始まることがあります。最初の音から書きます/u);
  assert.match(system, /（不明）/u);
  assert.equal(hintWords(["キサラタン", " キサラタン ", "眼圧", ""]).filter((word) => word === "キサラタン").length, 1, "hints are deduplicated");
});

test("the final draft relabels speakers per line and fixes number notation in the same call; the raw transcript is kept for audit", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  // 区間 1 では医師が「2」、患者が「1」になっている（区間ごとに番号がずれた）。数は「丸4」「マイナス1 5」
  await uploadSegment(stores, doctor, session.sessionId, 0, ["1: 今日はどうされましたか。", "2: 右眼がかすみます。"]);
  await uploadSegment(stores, doctor, session.sessionId, 1, ["2: 視力は右丸4です。", "1: そうですか。", "2: 屈折はマイナス1 5です。"]);
  await transcribe(stores, doctor, session.sessionId, 0);
  const fake = new FakeVoiceEngine().draft;
  stores.voiceEngine.draft = (body) => {
    // 古い番号の行は話者の役割の表で印にして送る（区間の印は付けない）
    assert.match(body.contents[0].parts[0].text, /\[0\] 医: 今日はどうされましたか。\n\[1\] 患: 右眼がかすみます。\n\[2\] 患: 視力は右丸4です。/u);
    return {
      ...fake,
      speakerMap: { 0: "医師", 1: "患者", 2: "医師", 3: "患者", 4: "医師", 99: "医師" },
      // 2 は数の書き方だけ（当てる）、3 は言い換え（当てない）、4 は数の書き方だけ（当てる）
      numberFixes: { 2: "視力は右0.4です。", 3: "そうなんですね。", 4: "屈折は-1.50です。" }
    };
  };
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 2, durationSec: 70, context: chartContext() }, doctor);
  assert.equal(finished.statusCode, 200, JSON.stringify(finished.body));
  const ready = finished.body.session;
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.transcript.map(({ i, speaker, role, text }) => [i, speaker, role, text]), [
    [0, "1", "doctor", "今日はどうされましたか。"],
    [1, "2", "patient", "右眼がかすみます。"],
    [2, "1", "doctor", "視力は右0.4です。"],
    [3, "2", "patient", "そうですか。"],
    [4, "1", "doctor", "屈折は-1.50です。"]
  ]);
  assert.deepEqual(ready.speakerRoles, { 1: "doctor", 2: "patient", 3: "family", 4: "staff" });
  assert.equal(ready.transcriptRaw, undefined, "the raw transcript is not sent to the browser");
  assert.equal(ready.speakerRolesRaw, undefined);
  // 呼び出しは 区間 2 つ＋下書き 1 回だけ（話し手・数の直しのための呼び出しは増やさない）
  assert.equal(stores.voiceEngine.requests.length, 3);
  // 元の書き起こしは保存されている（監査用）
  const stored = await stores.eyeStore.getVoiceSession(session.orgId, session.sessionId);
  assert.deepEqual(stored.transcriptRaw.map(({ speaker, text }) => [speaker, text]), [
    ["1", "今日はどうされましたか。"], ["2", "右眼がかすみます。"], ["2", "視力は右丸4です。"], ["1", "そうですか。"], ["2", "屈折はマイナス1 5です。"]
  ]);
  assert.deepEqual(stored.speakerRolesRaw, { 1: "doctor", 2: "patient", 3: "family", 4: "staff" });
  // 話者の役割を変えても（PATCH）付け直した番号のまま
  const patched = await request(stores, "PATCH", `/v1/eye/voice-sessions/${session.sessionId}`, { speakerRoles: { 4: "family" } }, doctor);
  assert.equal(patched.statusCode, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.session.speakerRoles["4"], "family");
});

test("a manual draft during recording relabels; segments after it are added to the raw transcript and the final draft starts from raw", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  const fake = new FakeVoiceEngine().draft;
  stores.voiceEngine.draft = () => ({ ...fake, speakerMap: { 0: "医師", 1: "スタッフ" } });
  await uploadSegment(stores, doctor, session.sessionId, 0);
  await transcribe(stores, doctor, session.sessionId, 0);
  const drafted = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/draft`, { context: chartContext() }, doctor);
  assert.deepEqual(drafted.body.session.transcript.map((line) => line.speaker), ["1", "4"]);
  await uploadSegment(stores, doctor, session.sessionId, 1);
  await transcribe(stores, doctor, session.sessionId, 1);
  const stored = await stores.eyeStore.getVoiceSession(session.orgId, session.sessionId);
  assert.equal(stored.transcriptRaw.length, 4, "the new segment is added to the raw transcript too");
  assert.equal(stored.transcript.length, 4);
  // 最後の下書きには元の番号（話者 2）で送る
  stores.voiceEngine.draft = () => ({ ...fake, speakerMap: { 0: "医師", 1: "患者", 2: "患者", 3: "医師" } });
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 2, durationSec: 60, context: chartContext() }, doctor);
  assert.match(stores.voiceEngine.requests.at(-1).contents[0].parts[0].text, /\[1\] 患: 右眼がかすんで見えにくいです。/u);
  assert.deepEqual(finished.body.session.transcript.map((line) => line.speaker), ["1", "2", "2", "1"]);
});

test("side guard: a sentence naming the opposite eye of a one-sided memo moves from add to that field's conflicts", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  await uploadSegment(stores, doctor, session.sessionId, 0);
  const fake = new FakeVoiceEngine().draft;
  stores.voiceEngine.draft = () => ({
    ...fake,
    chiefComplaint: { add: "右目の霞み。夜に見えにくい。", conflicts: [], unchanged: false, evidence: [1] },
    findings: { add: "眼圧 右22 左16。", conflicts: [], unchanged: false, evidence: [] }
  });
  const context = chartContext({ memo: "左眼のかすみ" });
  context.fields.findings = { current: "右眼充血", previous: "" };
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 1, durationSec: 30, context }, doctor);
  const draft = finished.body.session.draft;
  assert.equal(draft.chiefComplaint.add, "夜に見えにくい。");
  assert.deepEqual(draft.chiefComplaint.conflicts, [{ text: "右目の霞み。", reason: "今の記載（左）と左右が違います" }]);
  // 両方の眼を書いた文は動かさない
  assert.equal(draft.findings.add, "眼圧 右22 左16。");
  assert.deepEqual(draft.findings.conflicts, []);
  // 指示にも 1 行ある
  assert.match(stores.voiceEngine.requests.at(-1).systemInstruction.parts[0].text, /今の記載と食い違う内容（左右・数値[^）]*）は add に書かず、直さず、conflicts/u);
});

// --- 2026-12-07.3: 書き起こしで役割の印を付ける（話者の番号は役割で決まる）・下書きの speakerMap は違う行だけ ---

test("role-labelled segments: lines keep their role across segments, the previous lines carry role marks, the draft fixes only the lines it names", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  assert.deepEqual(session.speakerRoles, { 1: "doctor", 2: "patient", 3: "family", 4: "staff" });
  await uploadSegment(stores, doctor, session.sessionId, 0, ["家: 学校の検診で引っかかりました。", "医: 何年生ですか。"]);
  // 区間 1 で AI が 1 行（家族の発言）を医師と付け違えた
  await uploadSegment(stores, doctor, session.sessionId, 1, ["家: 小学4年生です。", "ス: 視力は右0.4、左0.5です。", "医: 眼鏡はかけた方がいいですか。", "医: 授業中は眼鏡をかけましょう。"]);
  const first = await transcribe(stores, doctor, session.sessionId, 0);
  assert.deepEqual(first.body.lines, [
    { i: 0, segment: 0, speaker: "3", role: "family", text: "学校の検診で引っかかりました。" },
    { i: 1, segment: 0, speaker: "1", role: "doctor", text: "何年生ですか。" }
  ]);
  await transcribe(stores, doctor, session.sessionId, 1);
  // 区間 1 の要求の直前の発言は役割の印付き
  assert.match(stores.voiceEngine.requests[1].contents[0].parts.at(-1).text, /直前の発言[^\n]*\n家: 学校の検診で引っかかりました。\n医: 何年生ですか。\n/u);

  const fake = new FakeVoiceEngine().draft;
  stores.voiceEngine.draft = (body) => {
    assert.match(body.contents[0].parts[0].text, /\[2\] 家: 小学4年生です。\n\[3\] ス: 視力は右0\.4、左0\.5です。\n\[4\] 医: 眼鏡はかけた方がいいですか。/u);
    // 違う行だけ（短い印）
    return { ...fake, speakerMap: { 4: "家" } };
  };
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 2, durationSec: 60, context: chartContext() }, doctor);
  assert.equal(finished.statusCode, 200, JSON.stringify(finished.body));
  const ready = finished.body.session;
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.transcript.map(({ speaker, role }) => [speaker, role]), [
    ["3", "family"], ["1", "doctor"], ["3", "family"], ["4", "staff"], ["3", "family"], ["1", "doctor"]
  ]);
  assert.deepEqual(ready.speakerRoles, { 1: "doctor", 2: "patient", 3: "family", 4: "staff" });
  assert.equal(stores.voiceEngine.requests.length, 3, "two segments + one draft; no extra call for speakers");
  const stored = await stores.eyeStore.getVoiceSession(session.orgId, session.sessionId);
  assert.equal(stored.transcriptRaw[4].role, "doctor", "the raw transcript keeps what the AI wrote");
});

test("a doctor's speaker-role change is kept for lines the draft does not name", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const { session } = await startSegmented(stores, doctor);
  await uploadSegment(stores, doctor, session.sessionId, 0, ["医: 今日はどうされましたか。", "患: 右眼がかすみます。", "患: 一か月前からです。"]);
  await transcribe(stores, doctor, session.sessionId, 0);
  // 医師が「話者 2」を家族に直した（録音中の表示から）
  const patched = await request(stores, "PATCH", `/v1/eye/voice-sessions/${session.sessionId}`, { speakerRoles: { 2: "family" } }, doctor);
  assert.equal(patched.statusCode, 200, JSON.stringify(patched.body));
  const fake = new FakeVoiceEngine().draft;
  stores.voiceEngine.draft = (body) => {
    assert.match(body.contents[0].parts[0].text, /\[1\] 家: 右眼がかすみます。/u, "the draft sees the doctor's role");
    return { ...fake, speakerMap: { 2: "患" } };
  };
  const finished = await request(stores, "POST", `/v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount: 1, durationSec: 30, context: chartContext() }, doctor);
  assert.deepEqual(finished.body.session.transcript.map(({ speaker, role }) => [speaker, role]), [["1", "doctor"], ["3", "family"], ["2", "patient"]]);
  assert.deepEqual(finished.body.session.speakerRoles, { 1: "doctor", 2: "patient", 3: "family", 4: "staff" });
});

// --- helpers ---

// 画面から送る文脈（氏名・番号・生年月日は入れない決まり。memo はテストで混ぜる）
function chartContext({ memo = "", extra = {} } = {}) {
  return {
    fields: {
      chiefComplaint: { current: memo, previous: "" },
      history: { current: "", previous: "" },
      findings: { current: "", previous: "" },
      assessment: { current: "", previous: "" },
      plan: { current: "キサラタン 両眼 1日1回 継続", previous: "キサラタン 両眼 1日1回 継続" },
      counselling: { current: "", previous: "" },
      nextVisit: { current: "", previous: "4週後" }
    },
    prescriptions: ["キサラタン 両眼 1日1回", "ヒアレイン 両眼 1日4回"],
    diagnoses: ["緑内障"],
    exam: { va: { R: "0.3 (1.2)", L: "0.7" }, iop: { R: "22", L: "16" }, refraction: { R: "", L: "" } },
    ...extra
  };
}

const ROLE_PROFILES = {
  doctor: { loginId: "eye-doctor", globalRoles: [], productRoles: { eye: ["doctor"] } },
  viewer: { loginId: "eye-viewer", globalRoles: [], productRoles: { eye: ["viewer"] } }
};

function createStores() {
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
  return { platformStore, eyeStore, blobStore: new MemoryBlobStore(), voiceEngine: new FakeVoiceEngine(), voiceConfig: { monthlyMinutes: 6000 } };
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

async function createEncounter(stores, headers) {
  const created = await request(stores, "POST", "/v1/eye/patients", { displayName: "鈴木 一郎", displayNameKana: "スズキ イチロウ", birthDate: "1950-04-01", sex: "male", primaryPatientNumber: "000123" }, headers);
  assert.equal(created.statusCode, 201);
  const patient = created.body.patient;
  const encounter = await request(stores, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: "2026-12-07" }, headers);
  assert.equal(encounter.statusCode, 201, JSON.stringify(encounter.body));
  return { patient, encounter: encounter.body.encounter };
}

async function startSegmented(stores, headers) {
  const { patient, encounter } = await createEncounter(stores, headers);
  await request(stores, "PUT", `/v1/eye/patients/${patient.patientId}/voice-consent`, { consented: true }, headers);
  const started = await request(stores, "POST", `/v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm;codecs=opus", segmented: true }, headers);
  assert.equal(started.statusCode, 201, JSON.stringify(started.body));
  return { patient, encounter, session: started.body.session };
}

// 区間の音声（fake の AI は「fake-transcript:」の後ろを書き起こしとして返す）
async function uploadSegment(stores, headers, sessionId, index, lines = SEGMENTS[index]) {
  const issued = await request(stores, "POST", `/v1/eye/voice-sessions/${sessionId}/chunks`, { index, contentType: "audio/webm" }, headers);
  assert.equal(issued.statusCode, 200, JSON.stringify(issued.body));
  const body = Buffer.from(`${FAKE_AUDIO_PREFIX}${lines.join("\n")}`);
  const put = await request(stores, "PUT", `/${issued.body.uploadUrl}`, undefined, { ...headers, ...issued.body.headers }, { rawBody: body });
  assert.equal(put.statusCode, 200, JSON.stringify(put.body));
}

function transcribe(stores, headers, sessionId, index, context) {
  return request(stores, "POST", `/v1/eye/voice-sessions/${sessionId}/segments/${index}/transcribe`, context ? { context } : {}, headers);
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
