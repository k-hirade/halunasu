// 音声 → 文字起こし → 下書き（/v1/eye/.../voice-*）。録音できるのは確定できる人（医師）だけ、読むのはカルテを読める人。
// 録音は患者の同意（一度記録すれば撤回まで有効）がなければ始められない。下書きは医師が確かめて取り込むまでカルテに入らない。
// 音声本体は取り込み・破棄のときに消す（7 日で消える GCS のライフサイクル設定は別に入れる）。
//
// 区切り録音（segmented、2026-12 オーナー判断）: 画面は無音のところで録音を区切り、区間ごとにアップロードして
// POST /voice-sessions/:id/segments/:index/transcribe で書き起こしを頼む（録音中に進める）。
// 下書きは［完了］（finish）で 1 回だけ作る（2026-12-07 の調整: 費用を抑えるため画面は録音中に頼まない）。
// POST /voice-sessions/:id/draft はやり直し・手動用に残す。
// 区間の書き起こしは行ごとに役割（医/患/家/ス）を付け、番号は役割で決まる（1 医師・2 患者・3 家族・4 スタッフ。2026-12-07.3）。
// 下書きの応答は、付け違えた行の話し手（speakerMap）と数の書き方の直し（numberFixes）も返す。これを書き起こしに当てて保存し
// （transcript）、元の書き起こしは transcriptRaw に残す（監査用。画面へは返さない）。
// 区切りのない古い録音（segmented なし）は、これまでどおり終了のときに全部をつないで書き起こす。
import { createHash } from "node:crypto";
import {
  applyVoiceTranscriptFixes,
  EYE_FINALIZE_ROLES,
  EYE_READ_ROLES,
  isLegacyVoiceDraft,
  isVoiceConsentActive,
  normalizeVoiceDraft,
  validateCreateVoiceSessionInput,
  validateFinishVoiceSessionInput,
  validateUpdateVoiceSessionInput,
  validateVoiceChunkInput,
  validateVoiceConsentInput,
  validateVoiceContextInput,
  validateVoiceSegmentIndex,
  voiceChunkFileName,
  VOICE_CLOSED_STATUSES,
  VOICE_DEFAULT_MONTHLY_MINUTES,
  VOICE_DEFAULT_SPEAKER_ROLES,
  VOICE_DRAFT_FIELDS,
  VOICE_MAX_DRAFTS_PER_SESSION,
  VOICE_MAX_SEGMENT_BYTES,
  VOICE_ROLE_SPEAKERS
} from "../../../packages/eye-contracts/src/index.js";
import { checkVoiceNumbers, guardVoiceDraftRepeats, guardVoiceDraftSides } from "../../../packages/eye-core/src/index.js";
import { japanDate } from "./dates.js";
import { createId } from "./ids.js";
import { addUsage, parseDraftResponse, parseTranscript } from "./voice-engine.js";
import {
  buildDraftRequest,
  buildTranscriptionRequest,
  draftContextFrom,
  examValuesFromContent,
  mergeVoiceContext,
  redactVoiceContext,
  transcriptionHints,
  VOICE_PREVIOUS_LINES,
  VOICE_PROMPT_VERSION
} from "./voice-prompts.js";

// つないだ音声の上限（要求に音声をそのまま入れるため。32kbps の 20 分で約 5MB）
export const VOICE_MAX_AUDIO_BYTES = 14 * 1024 * 1024;
// 処理中のまま止まったもの（Cloud Run の 300 秒の打ち切りなど）は、この時間が過ぎればやり直せる
export const VOICE_STALE_MS = 6 * 60 * 1000;
// 1 回の録音の書き起こしの行の上限（Firestore の 1 文書に収める）
export const VOICE_MAX_TRANSCRIPT_LINES = 2000;
// 同時の更新（区間の書き起こしと下書きが重なったとき）で読み直す回数
const SAVE_ATTEMPTS = 5;

export function voiceConfigFromEnv(env = process.env) {
  const minutes = Number(env.EYE_VOICE_MONTHLY_MINUTES);
  return { monthlyMinutes: Number.isFinite(minutes) && minutes >= 0 ? minutes : VOICE_DEFAULT_MONTHLY_MINUTES };
}

export async function handleVoiceRoute({ method, parts, url, input, context, eyeStore, platformStore, blobStore, voiceEngine, voiceConfig, orgId, actor, now, audit, helpers }) {
  if (parts[0] !== "v1" || parts[1] !== "eye") return null;
  const { requireAccess, requireCsrf, requirePatient, requireEncounter, ok, created } = helpers;
  const write = () => {
    requireAccess(context, EYE_FINALIZE_ROLES, "Voice recording is available to doctors only");
    requireCsrf(input.headers || {}, context.session);
  };
  const deps = { eyeStore, platformStore, blobStore, voiceEngine, orgId, actor, now, audit };

  // 同意: GET /patients/:patientId/voice-consent、PUT 同じ場所 { consented }
  if (parts.length === 5 && parts[2] === "patients" && parts[4] === "voice-consent") {
    if (method === "GET") {
      requireAccess(context, EYE_READ_ROLES, "Eye chart read access is required");
      const patient = await requirePatient(platformStore, orgId, parts[3]);
      return ok({ consent: consentView(await eyeStore.getVoiceConsent(orgId, patient.patientId)), enabled: Boolean(voiceEngine.enabled) });
    }
    if (method === "PUT") {
      write();
      const patient = await requirePatient(platformStore, orgId, parts[3]);
      const { consented } = validateVoiceConsentInput(input.body || {});
      const current = await eyeStore.getVoiceConsent(orgId, patient.patientId);
      const consent = consented
        ? { orgId, patientId: patient.patientId, consentedAt: now, consentedBy: { memberId: actor.memberId, displayName: actor.displayName }, method: "verbal", withdrawnAt: null }
        : { orgId, patientId: patient.patientId, consentedAt: current?.consentedAt || null, consentedBy: current?.consentedBy || null, method: "verbal", withdrawnAt: now, withdrawnBy: { memberId: actor.memberId, displayName: actor.displayName } };
      const saved = await eyeStore.saveVoiceConsent(orgId, consent);
      await audit({ eventType: "eye.voice_consent_set", targetType: "patient", targetId: patient.patientId, patientId: patient.patientId, safePayload: { consented } });
      return ok({ consent: consentView(saved) });
    }
  }

  // 受診ごと: POST /encounters/:encounterId/voice-sessions { mimeType, segmented? }、GET 同じ場所（新しい順）
  if (parts.length === 5 && parts[2] === "encounters" && parts[4] === "voice-sessions") {
    if (method === "GET") {
      requireAccess(context, EYE_READ_ROLES, "Eye chart read access is required");
      const encounter = await requireEncounter(eyeStore, orgId, parts[3]);
      const sessions = await eyeStore.listEncounterVoiceSessions(orgId, encounter.encounterId);
      return ok({ sessions: sessions.map(sessionView) });
    }
    if (method === "POST") {
      write();
      if (!voiceEngine.enabled) throw voiceError("VoiceDisabledError", 503, "音声入力はこの環境では使えません。");
      const { mimeType, segmented } = validateCreateVoiceSessionInput(input.body || {});
      const encounter = await requireEncounter(eyeStore, orgId, parts[3]);
      if (encounter.status === "finalized") throw voiceError("EncounterFinalizedError", 409, "確定済みのカルテです。「修正する」を押してから録音してください。");
      if (!isVoiceConsentActive(await eyeStore.getVoiceConsent(orgId, encounter.patientId))) {
        throw voiceError("VoiceConsentRequiredError", 409, "録音の同意が記録されていません。");
      }
      await assertMonthlyCap(eyeStore, orgId, now, voiceConfig);
      const sessionId = createId("evs");
      const session = {
        sessionId,
        orgId,
        encounterId: encounter.encounterId,
        patientId: encounter.patientId,
        status: "recording",
        mimeType,
        segmented,
        // 書き起こし済みの区間の番号（区切り録音だけ）
        transcribedSegments: [],
        chunkCount: 0,
        durationSec: 0,
        createdAt: now,
        createdBy: actor,
        updatedAt: now,
        audioPrefix: `voice/orgs/${orgId}/sessions/${sessionId}/`,
        audioDeletedAt: null,
        transcript: [],
        speakerRoles: { ...VOICE_DEFAULT_SPEAKER_ROLES },
        draft: null,
        // 下書きを作った回数（作るたびに 1 増える）・下書きに使った書き起こしの行の数・録音中に頼まれた回数
        draftRevision: 0,
        draftBasedOn: 0,
        draftCalls: 0,
        // 医師が直した欄 { <欄>: { text, editedAt, aiText, draftRevision } }
        doctorEdits: {},
        model: voiceEngine.model || "",
        promptVersion: VOICE_PROMPT_VERSION,
        usage: { inputTokens: 0, audioTokens: 0, outputTokens: 0 },
        error: null,
        importedFields: [],
        importedDetails: {},
        revision: 1,
        schemaVersion: 1
      };
      await eyeStore.createVoiceSession(orgId, session);
      await audit({ eventType: "eye.voice_started", targetType: "voice_session", targetId: sessionId, patientId: session.patientId, safePayload: { encounterId: session.encounterId, mimeType, segmented } });
      return created({ session: sessionView(session) });
    }
  }

  if (parts.length < 4 || parts[2] !== "voice-sessions") return null;
  const sessionId = parts[3];

  // 開発・テスト用のアップロード受け口（メモリの保管だけ。本番は GCS の署名付き URL へ直接送る）
  if (method === "PUT" && parts.length === 7 && parts[4] === "chunks" && parts[6] === "blob" && typeof blobStore.acceptUpload === "function") {
    const token = String(url.searchParams.get("token") || "");
    const contentType = String(Object.entries(input.headers || {}).find(([key]) => key.toLowerCase() === "content-type")?.[1] || "");
    await blobStore.acceptUpload({ fileId: chunkFileId(sessionId, parts[5]), token, contentType, body: input.rawBody || Buffer.alloc(0) });
    return ok({ uploaded: true });
  }

  const current = await eyeStore.getVoiceSession(orgId, sessionId);
  if (!current) throw voiceError("NotFoundError", 404, "voice session not found");

  // チャンクのアップロード先: POST /voice-sessions/:id/chunks { index, contentType }
  if (method === "POST" && parts.length === 5 && parts[4] === "chunks") {
    write();
    const { index, contentType } = validateVoiceChunkInput(input.body || {});
    if (current.status !== "recording") throw voiceError("ConflictError", 409, "録音は終わっています。");
    if (contentType !== current.mimeType) throw voiceError("ValidationError", 400, `contentType must be ${current.mimeType}`, "contentType");
    const upload = await blobStore.createUploadUrl({
      storagePath: `${current.audioPrefix}${voiceChunkFileName(index, current.mimeType)}`,
      contentType,
      fileId: chunkFileId(sessionId, index),
      routePath: `v1/eye/voice-sessions/${sessionId}/chunks/${index}`
    });
    return ok({ uploadUrl: upload.url, method: "PUT", headers: upload.headers, expiresAt: upload.expiresAt });
  }

  // 区間の書き起こし（録音中）: POST /voice-sessions/:id/segments/:index/transcribe { context? } → { lines, session }
  // 同じ区間をもう一度頼まれたら、保存してある行を返す（AI を呼び直さない）。
  if (method === "POST" && parts.length === 7 && parts[4] === "segments" && parts[6] === "transcribe") {
    write();
    const index = validateVoiceSegmentIndex(parts[5]);
    const { context: webContext } = validateVoiceContextInput(input.body || {});
    if (!current.segmented) throw voiceError("ConflictError", 409, "区切り録音ではありません。");
    if (segmentDone(current, index)) return ok({ lines: segmentLines(current, index), session: sessionView(current) });
    if (current.status !== "recording") throw voiceError("ConflictError", 409, "録音は終わっています。");
    const merged = await chartContext(deps, current, webContext);
    const saved = await transcribeSegment(current, index, merged, deps);
    return ok({ lines: segmentLines(saved, index), session: sessionView(saved) });
  }

  // 録音中の下書き（書き起こしの文だけを送る）: POST /voice-sessions/:id/draft { context } → { session }
  if (method === "POST" && parts.length === 5 && parts[4] === "draft") {
    write();
    const { context: webContext } = validateVoiceContextInput(input.body || {});
    if (!["recording", "ready"].includes(current.status)) throw voiceError("ConflictError", 409, "いまは下書きを作れません。");
    // まだ書き起こしがなければ何もしない
    if (!current.transcript?.length) return ok({ session: sessionView(current) });
    const merged = await chartContext(deps, current, webContext);
    const saved = await runDraft(current, merged, deps, { counted: true });
    return ok({ session: sessionView(saved) });
  }

  // 録音の終了 → 文字起こし → 下書き（この要求の中で行う）: POST /voice-sessions/:id/finish { chunkCount, durationSec, context? }
  // 区切り録音は、まだ書き起こしていない区間だけを書き起こし、最後の下書きを作る。
  if (method === "POST" && parts.length === 5 && parts[4] === "finish") {
    write();
    const { chunkCount, durationSec, stopToFinishMs, doChart = false, context: webContext } = validateFinishVoiceSessionInput(input.body || {});
    // 2 回目の終了（画面の再送など）は今の状態を返す
    if (current.status !== "recording") return ok({ session: sessionView(current) });
    const objects = await blobStore.listObjects(current.audioPrefix);
    const stored = new Set(objects.map((object) => object.path));
    const missing = Array.from({ length: chunkCount }, (_, index) => index).filter((index) => !stored.has(`${current.audioPrefix}${voiceChunkFileName(index, current.mimeType)}`));
    if (missing.length) {
      const error = voiceError("VoiceChunksMissingError", 409, "音声の一部が届いていません。送り直してください。");
      error.details = { missing };
      throw error;
    }
    const started = await saveSession(eyeStore, orgId, current, { status: "transcribing", chunkCount, durationSec, doChart, error: null }, now);
    return ok({ session: sessionView(await runPipeline(started, deps, { webContext, stopToFinishMs, kind: "finish" })) });
  }

  // 失敗したものをやり直す（保管している音声から）: POST /voice-sessions/:id/retry { context? }
  if (method === "POST" && parts.length === 5 && parts[4] === "retry") {
    write();
    const { context: webContext } = validateVoiceContextInput(input.body || {});
    const stale = ["transcribing", "drafting"].includes(current.status) && Date.parse(now) - Date.parse(current.updatedAt) > VOICE_STALE_MS;
    if (current.status !== "failed" && !stale) throw voiceError("ConflictError", 409, "やり直せるのは失敗したものだけです。");
    // 書き起こしが済んでいれば下書きから、なければ音声から（区切り録音は、すべての区間が済んでいれば下書きから）
    const resumeDraft = current.segmented
      ? current.transcript?.length > 0 && pendingSegments(current).length === 0
      : current.transcript?.length > 0;
    if (!resumeDraft && current.audioDeletedAt) throw voiceError("VoiceAudioDeletedError", 409, "音声が削除されているため、やり直せません。");
    const started = await saveSession(eyeStore, orgId, current, { status: resumeDraft ? "drafting" : "transcribing", error: null }, now);
    return ok({ session: sessionView(await runPipeline(started, deps, { webContext, kind: "retry" })) });
  }

  // 話者の役割・医師の直し・取り込み／破棄: PATCH /voice-sessions/:id { speakerRoles?, edits?, status?, importedFields? }
  if (method === "PATCH" && parts.length === 4) {
    write();
    const validated = validateUpdateVoiceSessionInput(input.body || {});
    const patch = {};
    if (validated.speakerRoles) patch.speakerRoles = { ...current.speakerRoles, ...validated.speakerRoles };
    const nextStatus = validated.status || current.status;
    if (validated.status === "imported" && !["ready", "imported"].includes(current.status)) {
      throw voiceError("ConflictError", 409, "取り込めるのは下書きができたものだけです。");
    }
    if (validated.status === "discarded" && current.status === "imported") throw voiceError("ConflictError", 409, "取り込み済みです。");
    if (current.status === "discarded" && validated.status !== "discarded" && (validated.status || validated.importedFields || validated.edits)) {
      throw voiceError("ConflictError", 409, "破棄済みです。");
    }
    if (validated.importedFields && nextStatus !== "imported") {
      throw voiceError("ValidationError", 400, "importedFields is accepted only with status imported", "importedFields");
    }
    const draft = viewDraft(current);
    if (validated.edits) {
      // 取り込んだあとの直しは、取り込みと一緒のときだけ（直しただけではカルテは変わらないため）
      if (current.status === "imported" && validated.status !== "imported") throw voiceError("ConflictError", 409, "取り込み済みです。");
      const edits = { ...(current.doctorEdits || {}) };
      for (const [field, text] of Object.entries(validated.edits)) {
        // AI の文（直した時点の下書き）と直した文の両方を残す
        edits[field] = { text, editedAt: now, aiText: draft?.[field]?.add || "", draftRevision: current.draftRevision || (current.draft ? 1 : 0) };
      }
      patch.doctorEdits = edits;
    }
    if (validated.importedFields) {
      patch.importedFields = [...new Set([...(current.importedFields || []), ...validated.importedFields])];
      const edits = patch.doctorEdits || current.doctorEdits || {};
      const details = { ...(current.importedDetails || {}) };
      for (const field of validated.importedFields) {
        const aiText = draft?.[field]?.add || "";
        const edit = edits[field];
        const text = edit ? edit.text : aiText;
        details[field] = { edited: Boolean(edit) && edit.text !== aiText, importedAt: now, aiText, text };
      }
      patch.importedDetails = details;
    }
    if (validated.status) patch.status = validated.status;
    const closing = validated.status && VOICE_CLOSED_STATUSES.includes(validated.status) && validated.status !== current.status;
    if (closing && !current.audioDeletedAt) {
      await blobStore.deleteObjects(current.audioPrefix);
      patch.audioDeletedAt = now;
    }
    const saved = await saveSession(eyeStore, orgId, current, patch, now);
    if (closing && validated.status === "imported") {
      const editedFields = (saved.importedFields || []).filter((field) => saved.importedDetails?.[field]?.edited);
      await audit({ eventType: "eye.voice_imported", targetType: "voice_session", targetId: sessionId, patientId: saved.patientId, safePayload: { fields: saved.importedFields, ...(editedFields.length ? { editedFields } : {}) } });
    } else if (closing) {
      await audit({ eventType: "eye.voice_discarded", targetType: "voice_session", targetId: sessionId, patientId: saved.patientId, safePayload: { status: current.status } });
    }
    return ok({ session: sessionView(saved) });
  }

  return null;
}

// 文字起こし → 下書き。各段階で状態を保存し（再読み込みで進み具合・結果が見える）、失敗は failed とエラーのコードだけを残す。
// 区切り録音は、まだ書き起こしていない区間だけを順に書き起こす。
// 処理時間（ms）は timings.finish に残す（stopToFinishMs は画面で［完了］を押してから finish を送るまで＝最後の区間の保存など）。
export async function runPipeline(session, deps, { webContext = null, stopToFinishMs = null, kind = "finish" } = {}) {
  const { eyeStore, voiceEngine, orgId, now, audit } = deps;
  let current = session;
  let step = current.status === "drafting" ? "draft" : "transcribe";
  const startedMs = Date.now();
  const timing = { kind, startedAt: new Date(startedMs).toISOString(), ...(stopToFinishMs !== null ? { stopToFinishMs } : {}), contextMs: 0, transcribeMs: 0, draftMs: 0, segmentsAtFinish: 0 };
  try {
    const merged = await chartContext(deps, current, webContext);
    timing.contextMs = Date.now() - startedMs;
    if (step === "transcribe") {
      const transcribeStart = Date.now();
      if (current.segmented) {
        const pending = pendingSegments(current);
        timing.segmentsAtFinish = pending.length;
        for (const index of pending) current = await transcribeSegment(current, index, merged, deps, { phase: kind });
      } else {
        const audio = await readAudio(deps.blobStore, current);
        const result = await voiceEngine.generate(buildTranscriptionRequest({ audioBase64: audio.toString("base64"), mimeType: current.mimeType, hints: transcriptionHints(merged) }));
        const transcript = parseTranscript(result.text);
        current = await saveSession(eyeStore, orgId, current, { usage: addUsage(current.usage, result.usage), transcript }, now);
      }
      timing.transcribeMs = Date.now() - transcribeStart;
      if (!current.transcript?.length) throw pipelineError("transcript_empty");
      current = await saveSession(eyeStore, orgId, current, { status: "drafting" }, now);
      step = "draft";
    }
    const draftStart = Date.now();
    current = await runDraft(current, merged, deps, { counted: false });
    timing.draftMs = Date.now() - draftStart;
    const doneMs = Date.now();
    timing.serverMs = doneMs - startedMs;
    timing.readyAt = new Date(doneMs).toISOString();
    if (stopToFinishMs !== null) timing.totalMs = stopToFinishMs + timing.serverMs;
    current = await updateLatest(deps, current.sessionId, (latest) => ({ status: "ready", error: null, timings: { ...(latest.timings || {}), finish: timing } }));
    await audit({
      eventType: "eye.voice_finished", targetType: "voice_session", targetId: current.sessionId, patientId: current.patientId,
      safePayload: { durationSec: current.durationSec, inputTokens: current.usage.inputTokens, audioTokens: current.usage.audioTokens, outputTokens: current.usage.outputTokens }
    });
    return current;
  } catch (error) {
    if (error?.statusCode === 409 && error?.name === "ConflictError") throw error;
    const code = String(error?.code || "") || "internal_error";
    const latest = (await eyeStore.getVoiceSession(orgId, current.sessionId)) || current;
    const failed = await saveSession(eyeStore, orgId, latest, { status: "failed", error: { code, step } }, now);
    await audit({ eventType: "eye.voice_failed", targetType: "voice_session", targetId: current.sessionId, patientId: current.patientId, safePayload: { code } });
    return failed;
  }
}

// 1 区間を書き起こして、区間の番号を付けて書き起こしに足す。行は「区間の番号 → 区間の中の順」に並べ、i は付けたら変えない。
// phase: "recording"（録音中に頼まれた）・"finish"（完了のあと）・"retry"。かかった時間は timings.segments[区間] に残す。
async function transcribeSegment(session, index, merged, deps, { phase = "recording" } = {}) {
  const { blobStore, voiceEngine } = deps;
  const startedMs = Date.now();
  const path = `${session.audioPrefix}${voiceChunkFileName(index, session.mimeType)}`;
  const audio = await blobStore.readObject(path).catch((error) => {
    if (error?.statusCode === 404 || error?.code === 404) {
      const missing = voiceError("VoiceChunksMissingError", 409, "この区間の音声が届いていません。送り直してください。");
      missing.code = "audio_missing";
      missing.details = { missing: [index] };
      throw missing;
    }
    throw error;
  });
  if (audio.length > VOICE_MAX_SEGMENT_BYTES) {
    const error = voiceError("VoiceSegmentTooLargeError", 413, "この区間の音声が大きすぎます。");
    error.code = "audio_too_large";
    throw error;
  }
  // 話者の番号をそろえるため、前の区間の最後の数行を渡す
  const previousLines = session.transcript.filter((line) => Number.isInteger(line.segment) && line.segment < index).slice(-VOICE_PREVIOUS_LINES);
  const result = await voiceEngine.generate(buildTranscriptionRequest({
    audioBase64: audio.toString("base64"),
    mimeType: session.mimeType,
    previousLines,
    hints: transcriptionHints(merged)
  }));
  const parsed = parseTranscript(result.text);
  const segmentTiming = { phase, ms: Date.now() - startedMs, at: new Date().toISOString(), bytes: audio.length, inputTokens: Number(result.usage?.inputTokens) || 0, outputTokens: Number(result.usage?.outputTokens) || 0 };
  return updateLatest(deps, session.sessionId, (latest) => {
    const usage = addUsage(latest.usage, result.usage);
    // 同時に同じ区間が書き起こされていれば、先のものを残す（使った量だけ足す）
    if (segmentDone(latest, index)) return { usage };
    const timings = { ...(latest.timings || {}), segments: { ...(latest.timings?.segments || {}), [index]: segmentTiming } };
    const existing = latest.transcript || [];
    const room = Math.max(0, VOICE_MAX_TRANSCRIPT_LINES - existing.length);
    const start = existing.reduce((max, line) => Math.max(max, Number(line.i) + 1), 0);
    // 役割の印の行は role も残す（番号は役割で決まっている）
    const lines = parsed.slice(0, room).map((line, offset) => ({ i: start + offset, segment: index, speaker: line.speaker, ...(line.role ? { role: line.role } : {}), text: line.text }));
    return {
      usage,
      timings,
      transcript: orderTranscript([...existing, ...lines]),
      // 下書きで話し手を付け直したあと（手動の下書きのあと）に届いた区間は、元の書き起こしにも足す
      ...(latest.transcriptRaw ? { transcriptRaw: orderTranscript([...latest.transcriptRaw, ...lines]) } : {}),
      transcribedSegments: [...new Set([...(latest.transcribedSegments || []), index])].sort((a, b) => a - b)
    };
  });
}

// 下書きを作る（書き起こしの文だけを送る）。前回と同じ入力（書き起こし・話者・文脈）なら作り直さない。
// counted: 画面から POST /draft で頼まれたもの（回数の上限に数える）。終了・やり直しの下書きは数えない。
// 送るのは元の書き起こし（transcriptRaw。まだ付け直していなければ transcript）。応答の話し手・数の直しを当てた行を transcript にする。
async function runDraft(session, merged, deps, { counted }) {
  const { voiceEngine, now } = deps;
  const transcript = session.transcriptRaw || session.transcript || [];
  const promptRoles = session.speakerRolesRaw || session.speakerRoles;
  const basedOn = transcript.length;
  const inputHash = draftInputHash(transcript, promptRoles, merged);
  if (session.draft && session.draftInputHash === inputHash) return session;
  if (counted && (session.draftCalls || 0) >= VOICE_MAX_DRAFTS_PER_SESSION) {
    throw voiceError("VoiceDraftLimitError", 429, "この録音で作れる下書きの回数を超えました。");
  }
  const result = await voiceEngine.generate(buildDraftRequest({ transcript, speakerRoles: promptRoles, context: merged }));
  let draft;
  let fixes;
  try {
    ({ draft, fixes } = parseDraftResponse(result.text, { lines: transcript.map((line) => line.i) }));
  } catch (error) {
    // 読めなかった応答も使った量は残す
    await updateLatest(deps, session.sessionId, (latest) => ({ usage: addUsage(latest.usage, result.usage), draftCalls: (latest.draftCalls || 0) + (counted ? 1 : 0) }));
    throw error;
  }
  // 今の記載が片方の眼だけの欄で、反対の眼だけを書いた文は add に入れず要確認へ移す（決まった規則。AI の指示の取りこぼしを防ぐ）
  draft = guardVoiceDraftSides(draft, merged.fields).draft;
  // 今の記載（Do カルテなら前回の記載も）と同じ文は add から外す（決まった規則。AI の繰り返しを防ぐ）
  draft = guardVoiceDraftRepeats(draft, merged.fields, { doChart: merged.doChart }).draft;
  const numberChecks = draftNumberChecks(draft, merged.examValues);
  if (Object.keys(numberChecks).length) draft.numberChecks = numberChecks;
  const relabel = Object.keys(fixes.speakerMap).length > 0 || Object.keys(fixes.numberFixes).length > 0;
  return updateLatest(deps, session.sessionId, (latest) => {
    const patch = { usage: addUsage(latest.usage, result.usage), draftCalls: (latest.draftCalls || 0) + (counted ? 1 : 0) };
    // もっと多くの行から作った下書きが先に入っていれば、そちらを残す
    if ((latest.draftBasedOn || 0) > basedOn) return patch;
    // 話し手・数の直しを元の書き起こしに当てる（元は transcriptRaw に残す）。話し手を付け直したら番号は役割ごと（1 医師・2 患者・3 家族・4 スタッフ）。
    // speakerMap は付け違えた行だけなので、ほかの行は今の役割（話者の役割の表 → 行の役割）のまま番号をそろえる
    const raw = latest.transcriptRaw || latest.transcript || [];
    const rolesRaw = latest.speakerRolesRaw || latest.speakerRoles || { ...VOICE_DEFAULT_SPEAKER_ROLES };
    const transcriptPatch = relabel
      ? {
        transcriptRaw: raw,
        transcript: applyVoiceTranscriptFixes(raw, { ...fixes, speakerMap: completeSpeakerMap(raw, fixes.speakerMap, rolesRaw) }),
        speakerRolesRaw: rolesRaw,
        ...(Object.keys(fixes.speakerMap).length ? { speakerRoles: Object.fromEntries(Object.entries(VOICE_ROLE_SPEAKERS).map(([role, speaker]) => [speaker, role])) } : {})
      }
      : {};
    return {
      ...patch,
      ...transcriptPatch,
      draft,
      draftRevision: (latest.draftRevision || (latest.draft ? 1 : 0)) + 1,
      draftBasedOn: basedOn,
      draftInputHash: inputHash,
      draftedAt: now,
      model: voiceEngine.model || latest.model,
      promptVersion: VOICE_PROMPT_VERSION
    };
  });
}

// 下書きの話し手の直し（付け違えた行だけ）を全行の表にする。直しのない行は、話者の役割の表 → 行の役割の順で今の役割を使う。
// 直しがなければ空（番号は変えない）。
export function completeSpeakerMap(lines, speakerMap = {}, speakerRoles = {}) {
  if (!Object.keys(speakerMap).length) return {};
  const full = {};
  for (const line of lines) {
    const role = speakerMap[line.i] || speakerRoles?.[line.speaker] || line.role;
    if (role) full[line.i] = role;
  }
  return full;
}

// 下書きの数値（視力・眼圧・屈折）と今日の検査値の照らし合わせ（監査用に下書きに残す。画面も同じ関数で計算する）
function draftNumberChecks(draft, examValues) {
  const checks = {};
  for (const field of VOICE_DRAFT_FIELDS) {
    const problems = checkVoiceNumbers(draft[field]?.add || "", examValues || {});
    if (problems.length) checks[field] = problems;
  }
  return checks;
}

function draftInputHash(transcript, speakerRoles, merged) {
  const payload = JSON.stringify([VOICE_PROMPT_VERSION, transcript.map((line) => [line.i, line.speaker, line.text]), speakerRoles || {}, merged]);
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

// 下書きの参考情報: サーバーの記録（年代・性別・保存済みの検査値・病名・処方）と画面の文脈を合わせる。
// 氏名・番号・生年月日そのもの・ID は渡さない。画面の文に混ざっていれば伏せる。
async function chartContext({ eyeStore, platformStore, orgId }, session, webContext) {
  const [encounter, patient] = await Promise.all([
    eyeStore.getEncounter(orgId, session.encounterId),
    platformStore.getPatient(orgId, session.patientId)
  ]);
  const content = encounter?.content || {};
  const examValues = examValuesFromContent(content.exam || {});
  const server = {
    ...draftContextFrom({
      birthDate: patient?.birthDate || "",
      sex: patient?.sex || "",
      encounterDate: encounter?.encounterDate || japanDate(new Date(session.createdAt)),
      content
    }),
    examValues: Object.values(examValues).some((sides) => sides.R || sides.L) ? examValues : null,
    prescriptions: [...new Set((content.prescriptions || []).map((item) => String(item?.name || "").trim()).filter(Boolean))].slice(0, 30)
  };
  // Do カルテ（録音の窓で医師が選んだもの）。下書きの指示と、前回と同じ文を消す見張りに使う
  return { ...mergeVoiceContext(server, redactVoiceContext(webContext, patient || {})), doChart: Boolean(session.doChart) };
}

// まだ書き起こしていない区間（0 〜 chunkCount-1）
function pendingSegments(session) {
  const done = new Set(session.transcribedSegments || []);
  return Array.from({ length: session.chunkCount || 0 }, (_, index) => index).filter((index) => !done.has(index));
}

function segmentDone(session, index) {
  return (session.transcribedSegments || []).includes(index);
}

function segmentLines(session, index) {
  return (session.transcript || []).filter((line) => line.segment === index);
}

// 区間の番号の順、同じ区間の中は i の順（区切りのない古い行は先頭のまま）
function orderTranscript(lines) {
  return [...lines].sort((left, right) => (segmentKey(left) - segmentKey(right)) || (left.i - right.i));
}

function segmentKey(line) {
  return Number.isInteger(line.segment) ? line.segment : -1;
}

async function readAudio(blobStore, session) {
  const buffers = [];
  let total = 0;
  for (let index = 0; index < session.chunkCount; index += 1) {
    const body = await blobStore.readObject(`${session.audioPrefix}${voiceChunkFileName(index, session.mimeType)}`).catch((error) => {
      throw error?.statusCode === 404 || error?.code === 404 ? pipelineError("audio_missing") : error;
    });
    total += body.length;
    if (total > VOICE_MAX_AUDIO_BYTES) throw pipelineError("audio_too_large");
    buffers.push(body);
  }
  // 同じ MediaRecorder のチャンクは、順につなぐと 1 本の webm / mp4 になる
  return Buffer.concat(buffers);
}

async function assertMonthlyCap(eyeStore, orgId, now, voiceConfig) {
  const capMinutes = Number(voiceConfig?.monthlyMinutes ?? VOICE_DEFAULT_MONTHLY_MINUTES);
  const monthStart = new Date(`${japanDate(new Date(now)).slice(0, 7)}-01T00:00:00+09:00`).toISOString();
  const sessions = await eyeStore.listVoiceSessionsSince(orgId, monthStart);
  const usedSec = sessions.reduce((sum, item) => sum + (Number(item.durationSec) || 0), 0);
  if (usedSec >= capMinutes * 60) {
    throw voiceError("VoiceMonthlyCapError", 429, "今月の音声入力の上限に達しました。");
  }
}

async function saveSession(eyeStore, orgId, current, patch, now) {
  const next = { ...current, ...patch, revision: current.revision + 1, updatedAt: now };
  return eyeStore.replaceVoiceSession(orgId, next, current.revision);
}

// 最新を読み直して変更を当てる（区間の書き起こし・下書きが同時に保存されても、互いの結果を消さない）。
// mutate(latest) が null を返せば何もしない。
async function updateLatest({ eyeStore, orgId, now }, sessionId, mutate) {
  for (let attempt = 1; ; attempt += 1) {
    const latest = await eyeStore.getVoiceSession(orgId, sessionId);
    if (!latest) throw voiceError("NotFoundError", 404, "voice session not found");
    const patch = mutate(latest);
    if (!patch) return latest;
    try {
      return await saveSession(eyeStore, orgId, latest, patch, now);
    } catch (error) {
      if (error?.statusCode !== 409 || attempt >= SAVE_ATTEMPTS) throw error;
    }
  }
}

// 画面へ返す形（音声の保管場所・下書きの入力の印は出さない）。古い録音の下書き（欄が文字列）は新しい形にして返す。
export function sessionView(session) {
  if (!session) return null;
  // 元の書き起こし（transcriptRaw）・付け直す前の話者の役割は監査用に保存だけする（画面へは返さない）
  const { audioPrefix, draftInputHash, transcriptRaw, speakerRolesRaw, ...view } = session;
  return {
    ...view,
    segmented: Boolean(session.segmented),
    transcribedSegments: session.transcribedSegments || [],
    draft: viewDraft(session),
    draftRevision: session.draftRevision || (session.draft ? 1 : 0),
    draftBasedOn: session.draftBasedOn ?? (session.draft ? (session.transcript || []).length : 0),
    doctorEdits: session.doctorEdits || {},
    importedDetails: session.importedDetails || {}
  };
}

function viewDraft(session) {
  if (!session?.draft) return null;
  return isLegacyVoiceDraft(session.draft) ? normalizeVoiceDraft(session.draft, { lines: (session.transcript || []).map((line) => line.i) }) : session.draft;
}

function consentView(consent) {
  return consent ? { ...consent } : null;
}

function chunkFileId(sessionId, index) {
  return `voice-${sessionId}-${index}`;
}

function pipelineError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function voiceError(name, statusCode, message, field) {
  const error = new Error(message);
  error.name = name;
  error.statusCode = statusCode;
  if (field) error.field = field;
  return error;
}
