// 音声 → 文字起こし → 下書き（/v1/eye/.../voice-*）。録音できるのは確定できる人（医師）だけ、読むのはカルテを読める人。
// 録音は患者の同意（一度記録すれば撤回まで有効）がなければ始められない。下書きは医師が確かめて取り込むまでカルテに入らない。
// 音声本体は取り込み・破棄のときに消す（7 日で消える GCS のライフサイクル設定は別に入れる）。
import {
  EYE_FINALIZE_ROLES,
  EYE_READ_ROLES,
  isVoiceConsentActive,
  validateCreateVoiceSessionInput,
  validateFinishVoiceSessionInput,
  validateUpdateVoiceSessionInput,
  validateVoiceChunkInput,
  validateVoiceConsentInput,
  voiceChunkFileName,
  VOICE_CLOSED_STATUSES,
  VOICE_DEFAULT_MONTHLY_MINUTES,
  VOICE_DEFAULT_SPEAKER_ROLES
} from "../../../packages/eye-contracts/src/index.js";
import { japanDate } from "./dates.js";
import { createId } from "./ids.js";
import { addUsage, parseDraft, parseTranscript } from "./voice-engine.js";
import { buildDraftRequest, buildTranscriptionRequest, draftContextFrom, VOICE_PROMPT_VERSION } from "./voice-prompts.js";

// つないだ音声の上限（要求に音声をそのまま入れるため。32kbps の 20 分で約 5MB）
export const VOICE_MAX_AUDIO_BYTES = 14 * 1024 * 1024;
// 処理中のまま止まったもの（Cloud Run の 300 秒の打ち切りなど）は、この時間が過ぎればやり直せる
export const VOICE_STALE_MS = 6 * 60 * 1000;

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

  // 受診ごと: POST /encounters/:encounterId/voice-sessions { mimeType }、GET 同じ場所（新しい順）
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
      const { mimeType } = validateCreateVoiceSessionInput(input.body || {});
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
        model: voiceEngine.model || "",
        promptVersion: VOICE_PROMPT_VERSION,
        usage: { inputTokens: 0, audioTokens: 0, outputTokens: 0 },
        error: null,
        importedFields: [],
        revision: 1,
        schemaVersion: 1
      };
      await eyeStore.createVoiceSession(orgId, session);
      await audit({ eventType: "eye.voice_started", targetType: "voice_session", targetId: sessionId, patientId: session.patientId, safePayload: { encounterId: session.encounterId, mimeType } });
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

  // 録音の終了 → 文字起こし → 下書き（この要求の中で行う）: POST /voice-sessions/:id/finish { chunkCount, durationSec }
  if (method === "POST" && parts.length === 5 && parts[4] === "finish") {
    write();
    const { chunkCount, durationSec } = validateFinishVoiceSessionInput(input.body || {});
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
    const started = await saveSession(eyeStore, orgId, current, { status: "transcribing", chunkCount, durationSec, error: null }, now);
    return ok({ session: sessionView(await runPipeline(started, deps)) });
  }

  // 失敗したものをやり直す（保管している音声から）: POST /voice-sessions/:id/retry
  if (method === "POST" && parts.length === 5 && parts[4] === "retry") {
    write();
    const stale = ["transcribing", "drafting"].includes(current.status) && Date.parse(now) - Date.parse(current.updatedAt) > VOICE_STALE_MS;
    if (current.status !== "failed" && !stale) throw voiceError("ConflictError", 409, "やり直せるのは失敗したものだけです。");
    // 書き起こしが済んでいれば下書きから、なければ音声から
    const resumeDraft = current.transcript?.length > 0;
    if (!resumeDraft && current.audioDeletedAt) throw voiceError("VoiceAudioDeletedError", 409, "音声が削除されているため、やり直せません。");
    const started = await saveSession(eyeStore, orgId, current, { status: resumeDraft ? "drafting" : "transcribing", error: null }, now);
    return ok({ session: sessionView(await runPipeline(started, deps)) });
  }

  // 話者の役割・取り込み・破棄: PATCH /voice-sessions/:id { speakerRoles?, status?, importedFields? }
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
    if (current.status === "discarded" && validated.status !== "discarded" && (validated.status || validated.importedFields)) {
      throw voiceError("ConflictError", 409, "破棄済みです。");
    }
    if (validated.importedFields) {
      if (nextStatus !== "imported") throw voiceError("ValidationError", 400, "importedFields is accepted only with status imported", "importedFields");
      patch.importedFields = [...new Set([...(current.importedFields || []), ...validated.importedFields])];
    }
    if (validated.status) patch.status = validated.status;
    const closing = validated.status && VOICE_CLOSED_STATUSES.includes(validated.status) && validated.status !== current.status;
    if (closing && !current.audioDeletedAt) {
      await blobStore.deleteObjects(current.audioPrefix);
      patch.audioDeletedAt = now;
    }
    const saved = await saveSession(eyeStore, orgId, current, patch, now);
    if (closing && validated.status === "imported") {
      await audit({ eventType: "eye.voice_imported", targetType: "voice_session", targetId: sessionId, patientId: saved.patientId, safePayload: { fields: saved.importedFields } });
    } else if (closing) {
      await audit({ eventType: "eye.voice_discarded", targetType: "voice_session", targetId: sessionId, patientId: saved.patientId, safePayload: { status: current.status } });
    }
    return ok({ session: sessionView(saved) });
  }

  return null;
}

// 文字起こし → 下書き。各段階で状態を保存し（再読み込みで進み具合・結果が見える）、失敗は failed とエラーのコードだけを残す。
export async function runPipeline(session, { eyeStore, platformStore, blobStore, voiceEngine, orgId, now, audit }) {
  let current = session;
  let step = current.status === "drafting" ? "draft" : "transcribe";
  try {
    if (step === "transcribe") {
      const audio = await readAudio(blobStore, current);
      const result = await voiceEngine.generate(buildTranscriptionRequest({ audioBase64: audio.toString("base64"), mimeType: current.mimeType }));
      const transcript = parseTranscript(result.text);
      current = await saveSession(eyeStore, orgId, current, { usage: addUsage(current.usage, result.usage), transcript }, now);
      if (!transcript.length) throw pipelineError("transcript_empty");
      current = await saveSession(eyeStore, orgId, current, { status: "drafting" }, now);
      step = "draft";
    }
    const context = await draftContext(eyeStore, platformStore, orgId, current);
    const result = await voiceEngine.generate(buildDraftRequest({ transcript: current.transcript, speakerRoles: current.speakerRoles, context }));
    current = await saveSession(eyeStore, orgId, current, { usage: addUsage(current.usage, result.usage) }, now);
    const draft = parseDraft(result.text, current.transcript.length);
    current = await saveSession(eyeStore, orgId, current, { status: "ready", draft, model: voiceEngine.model || current.model, promptVersion: VOICE_PROMPT_VERSION, error: null }, now);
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

async function readAudio(blobStore, session) {
  const buffers = [];
  let total = 0;
  for (let index = 0; index < session.chunkCount; index += 1) {
    const body = await blobStore.readObject(`${session.audioPrefix}${voiceChunkFileName(index, session.mimeType)}`).catch((error) => {
      throw error?.statusCode === 404 ? pipelineError("audio_missing") : error;
    });
    total += body.length;
    if (total > VOICE_MAX_AUDIO_BYTES) throw pipelineError("audio_too_large");
    buffers.push(body);
  }
  // 同じ MediaRecorder のチャンクは、順につなぐと 1 本の webm / mp4 になる
  return Buffer.concat(buffers);
}

// 下書きの参考情報（年代・性別・今日の検査値・これまでの病名）。氏名・番号・生年月日そのもの・ID は渡さない。
async function draftContext(eyeStore, platformStore, orgId, session) {
  const [encounter, patient] = await Promise.all([
    eyeStore.getEncounter(orgId, session.encounterId),
    platformStore.getPatient(orgId, session.patientId)
  ]);
  return draftContextFrom({
    birthDate: patient?.birthDate || "",
    sex: patient?.sex || "",
    encounterDate: encounter?.encounterDate || japanDate(new Date(session.createdAt)),
    content: encounter?.content || {}
  });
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

// 画面へ返す形（音声の保管場所は出さない）
export function sessionView(session) {
  if (!session) return null;
  const { audioPrefix, ...view } = session;
  return view;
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
