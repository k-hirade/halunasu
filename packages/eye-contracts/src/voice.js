// 音声 → 文字起こし → 下書き（eye_voice_consents / eye_voice_sessions）の列挙値と入力検証。
// ブラウザ（eye-web）と eye-api の両方で使う純関数。下書きは医師が確かめて取り込むまでカルテに入らない。

// 録音の形式。MediaRecorder の codecs 付き（audio/webm;codecs=opus）は基本の形にそろえる。
export const VOICE_MIME_TYPES = Object.freeze(["audio/webm", "audio/mp4"]);
export const VOICE_FILE_EXTENSIONS = Object.freeze({ "audio/webm": "webm", "audio/mp4": "mp4" });
// recording → transcribing → drafting → ready | failed、そのあと医師が imported | discarded にする
export const VOICE_STATUSES = Object.freeze(["recording", "transcribing", "drafting", "ready", "failed", "imported", "discarded"]);
export const VOICE_CLOSED_STATUSES = Object.freeze(["imported", "discarded"]);
export const VOICE_SPEAKERS = Object.freeze(["1", "2", "3"]);
export const VOICE_SPEAKER_ROLES = Object.freeze(["doctor", "patient", "family", "staff"]);
export const VOICE_DEFAULT_SPEAKER_ROLES = Object.freeze({ 1: "doctor", 2: "patient", 3: "family" });
// 下書きの欄（画面での取り込み先: 主訴・現病歴・所見の自由記載・評価・方針・説明・次回）
export const VOICE_DRAFT_FIELDS = Object.freeze(["chiefComplaint", "history", "findings", "assessment", "plan", "counselling", "nextVisit"]);
// 1 回の録音は最大 20 分（画面が自動で止める）。チャンクは 30 秒ごと。
export const VOICE_MAX_DURATION_SEC = 20 * 60;
// 自動停止の遅れ・端数のための猶予
export const VOICE_DURATION_GRACE_SEC = 30;
export const VOICE_CHUNK_SECONDS = 30;
export const VOICE_MAX_CHUNKS = 60;
export const VOICE_CONSENT_METHODS = Object.freeze(["verbal"]);
export const VOICE_DEFAULT_MONTHLY_MINUTES = 6000;

const MAX_TEXT = 4000;

// MediaRecorder の型（codecs 付きでも可）を基本の形にする。対応しない形は空文字。
export function normalizeVoiceMimeType(value) {
  const base = String(value ?? "").split(";")[0].trim().toLowerCase();
  return VOICE_MIME_TYPES.includes(base) ? base : "";
}

export function voiceChunkFileName(index, mimeType) {
  return `${String(index).padStart(4, "0")}.${VOICE_FILE_EXTENSIONS[mimeType] || "webm"}`;
}

// 同意が有効か（記録があり、撤回されていない）
export function isVoiceConsentActive(consent) {
  return Boolean(consent && consent.consentedAt && !consent.withdrawnAt);
}

export function validateVoiceConsentInput(input = {}) {
  if (typeof input.consented !== "boolean") throw voiceValidationError("consented must be true or false", "consented");
  return { consented: input.consented };
}

export function validateCreateVoiceSessionInput(input = {}) {
  const mimeType = normalizeVoiceMimeType(input.mimeType);
  if (!mimeType) throw voiceValidationError(`mimeType must be one of: ${VOICE_MIME_TYPES.join(", ")}`, "mimeType");
  return { mimeType };
}

export function validateVoiceChunkInput(input = {}) {
  const index = Number(input.index);
  if (!Number.isInteger(index) || index < 0 || index >= VOICE_MAX_CHUNKS) {
    throw voiceValidationError(`index must be an integer between 0 and ${VOICE_MAX_CHUNKS - 1}`, "index");
  }
  const contentType = normalizeVoiceMimeType(input.contentType);
  if (!contentType) throw voiceValidationError(`contentType must be one of: ${VOICE_MIME_TYPES.join(", ")}`, "contentType");
  return { index, contentType };
}

export function validateFinishVoiceSessionInput(input = {}) {
  const chunkCount = Number(input.chunkCount);
  if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > VOICE_MAX_CHUNKS) {
    throw voiceValidationError(`chunkCount must be an integer between 1 and ${VOICE_MAX_CHUNKS}`, "chunkCount");
  }
  const durationSec = Number(input.durationSec);
  if (!Number.isFinite(durationSec) || durationSec < 0) throw voiceValidationError("durationSec must be a non-negative number", "durationSec");
  if (durationSec > VOICE_MAX_DURATION_SEC + VOICE_DURATION_GRACE_SEC) {
    const error = voiceValidationError(`a recording must be at most ${VOICE_MAX_DURATION_SEC / 60} minutes`, "durationSec");
    error.name = "VoiceTooLongError";
    throw error;
  }
  return { chunkCount, durationSec: Math.round(durationSec) };
}

export function validateUpdateVoiceSessionInput(input = {}) {
  const result = {};
  if (input.speakerRoles !== undefined) {
    if (!input.speakerRoles || typeof input.speakerRoles !== "object" || Array.isArray(input.speakerRoles)) {
      throw voiceValidationError("speakerRoles must be an object", "speakerRoles");
    }
    result.speakerRoles = {};
    for (const [speaker, role] of Object.entries(input.speakerRoles)) {
      if (!VOICE_SPEAKERS.includes(speaker)) throw voiceValidationError(`speakerRoles keys must be one of: ${VOICE_SPEAKERS.join(", ")}`, "speakerRoles");
      if (!VOICE_SPEAKER_ROLES.includes(role)) throw voiceValidationError(`speakerRoles.${speaker} must be one of: ${VOICE_SPEAKER_ROLES.join(", ")}`, `speakerRoles.${speaker}`);
      result.speakerRoles[speaker] = role;
    }
  }
  if (input.status !== undefined) {
    if (!VOICE_CLOSED_STATUSES.includes(input.status)) throw voiceValidationError(`status must be one of: ${VOICE_CLOSED_STATUSES.join(", ")}`, "status");
    result.status = input.status;
  }
  if (input.importedFields !== undefined) {
    if (!Array.isArray(input.importedFields)) throw voiceValidationError("importedFields must be an array", "importedFields");
    for (const field of input.importedFields) {
      if (!VOICE_DRAFT_FIELDS.includes(field)) throw voiceValidationError(`importedFields must contain only: ${VOICE_DRAFT_FIELDS.join(", ")}`, "importedFields");
    }
    result.importedFields = [...new Set(input.importedFields)];
  }
  if (!Object.keys(result).length) throw voiceValidationError("nothing to update", "status");
  return result;
}

// AI の出力（JSON）を下書きの形にそろえる。知らない欄は捨て、欄は文字列、根拠は文字起こしの行番号（整数）だけにする。
export function normalizeVoiceDraft(raw, { lineCount = Infinity } = {}) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const evidenceSource = source.evidence && typeof source.evidence === "object" && !Array.isArray(source.evidence) ? source.evidence : {};
  const draft = {};
  const evidence = {};
  for (const field of VOICE_DRAFT_FIELDS) {
    const value = source[field];
    draft[field] = typeof value === "string" ? value.replace(/\r\n?/gu, "\n").trim().slice(0, MAX_TEXT) : "";
    const lines = Array.isArray(evidenceSource[field]) ? evidenceSource[field] : [];
    const valid = [...new Set(lines.map(Number).filter((line) => Number.isInteger(line) && line >= 0 && line < lineCount))].sort((a, b) => a - b);
    if (draft[field] && valid.length) evidence[field] = valid;
  }
  return { ...draft, evidence };
}

function voiceValidationError(message, field) {
  const error = new Error(message);
  error.name = "ValidationError";
  error.statusCode = 400;
  error.field = field;
  return error;
}
