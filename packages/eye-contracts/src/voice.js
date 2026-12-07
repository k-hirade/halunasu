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
// 1 回の録音は最大 20 分（画面が自動で止める）。チャンクは 30 秒ごと（区切り録音では無音で区切った 1 区間が 1 チャンク）。
export const VOICE_MAX_DURATION_SEC = 20 * 60;
// 自動停止の遅れ・端数のための猶予
export const VOICE_DURATION_GRACE_SEC = 30;
export const VOICE_CHUNK_SECONDS = 30;
// 区切り録音の区間は 15 秒以上（無音で区切る）・最長 45 秒。一時停止でも区切るため、20 分で 80 区間＋一時停止の分を見込む。
export const VOICE_MAX_CHUNKS = 160;
// 1 区間の音声の上限（45 秒なら 128kbps でも約 0.7MB）
export const VOICE_MAX_SEGMENT_BYTES = 4 * 1024 * 1024;
// 1 回の録音で頼める下書きの回数（録音中の更新は 30 秒に 1 回まで。20 分で 40 回＋α）。終了のときの下書きは数えない。
export const VOICE_MAX_DRAFTS_PER_SESSION = 60;
// 下書きの形の版（2 = 欄ごとに { add, conflicts, unchanged, evidence }）。1（欄が文字列）は古い録音にだけある。
export const VOICE_DRAFT_FORMAT = 2;
export const VOICE_CONSENT_METHODS = Object.freeze(["verbal"]);
export const VOICE_DEFAULT_MONTHLY_MINUTES = 6000;

const MAX_TEXT = 4000;
const MAX_CONFLICTS = 10;
const MAX_CONFLICT_TEXT = 500;
const MAX_CONFLICT_REASON = 300;
// 画面から送るカルテの文脈の上限（長すぎる文・多すぎる項目は切り詰める。形が違えば 400）
export const VOICE_CONTEXT_LIMITS = Object.freeze({
  current: 4000,
  previous: 4000,
  listItems: 30,
  listItemLength: 120,
  examValue: 60
});
export const VOICE_CONTEXT_EYES = Object.freeze(["R", "L"]);
export const VOICE_CONTEXT_EXAM_KINDS = Object.freeze(["va", "iop", "refraction"]);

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
  if (input.segmented !== undefined && typeof input.segmented !== "boolean") throw voiceValidationError("segmented must be true or false", "segmented");
  return { mimeType, segmented: input.segmented === true };
}

// 区間の番号（URL の :index）
export function validateVoiceSegmentIndex(value) {
  const text = String(value ?? "");
  const index = /^\d{1,4}$/u.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(index) || index < 0 || index >= VOICE_MAX_CHUNKS) {
    throw voiceValidationError(`segment index must be an integer between 0 and ${VOICE_MAX_CHUNKS - 1}`, "index");
  }
  return index;
}

// POST /voice-sessions/:id/segments/:index/transcribe { context? }・POST /voice-sessions/:id/draft { context }
export function validateVoiceContextInput(input = {}) {
  return { context: input.context === undefined || input.context === null ? null : validateVoiceContext(input.context) };
}

// 画面から送るカルテの文脈（氏名・番号・生年月日は入れない）。
// { fields: { <欄>: { current, previous } }, prescriptions: [文字列], diagnoses: [文字列],
//   exam: { va: { R, L }, iop: { R, L }, refraction: { R, L } }（画面に出ている文字のまま）, ageBand, sex }
// current = 今のカルテの欄（前回から写した文・医師が書いた文）、previous = 前回の受診の同じ欄。
// 知らないキーは捨てる。形が違えば 400、長すぎる文・多すぎる項目は切り詰める（切ったところは truncated に残す）。
export function validateVoiceContext(raw) {
  if (!isPlainObject(raw)) throw voiceValidationError("context must be an object", "context");
  const truncated = [];
  const text = (value, limit, path) => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string" && typeof value !== "number") throw voiceValidationError(`${path} must be a string`, path);
    const clean = String(value).replace(/\r\n?/gu, "\n").trim();
    if (clean.length <= limit) return clean;
    truncated.push(path);
    return clean.slice(0, limit);
  };
  if (raw.fields !== undefined && raw.fields !== null && !isPlainObject(raw.fields)) throw voiceValidationError("context.fields must be an object", "context.fields");
  const fields = {};
  for (const field of VOICE_DRAFT_FIELDS) {
    const value = raw.fields?.[field];
    if (value === undefined || value === null) {
      fields[field] = { current: "", previous: "" };
      continue;
    }
    if (!isPlainObject(value)) throw voiceValidationError(`context.fields.${field} must be an object`, `context.fields.${field}`);
    fields[field] = {
      current: text(value.current, VOICE_CONTEXT_LIMITS.current, `context.fields.${field}.current`),
      previous: text(value.previous, VOICE_CONTEXT_LIMITS.previous, `context.fields.${field}.previous`)
    };
  }
  const list = (value, path) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw voiceValidationError(`${path} must be an array`, path);
    if (value.length > VOICE_CONTEXT_LIMITS.listItems) truncated.push(path);
    return [...new Set(value.slice(0, VOICE_CONTEXT_LIMITS.listItems).map((item, index) => {
      // 処方は { name, eye, usage } でも受ける（文字列にしてそろえる）
      const joined = isPlainObject(item) ? [item.name, item.eye, item.usage].filter((part) => typeof part === "string" && part.trim()).join(" ") : item;
      return text(joined, VOICE_CONTEXT_LIMITS.listItemLength, `${path}.${index}`);
    }).filter(Boolean))];
  };
  if (raw.exam !== undefined && raw.exam !== null && !isPlainObject(raw.exam)) throw voiceValidationError("context.exam must be an object", "context.exam");
  const exam = {};
  for (const kind of VOICE_CONTEXT_EXAM_KINDS) {
    const sides = raw.exam?.[kind];
    if (sides !== undefined && sides !== null && !isPlainObject(sides)) throw voiceValidationError(`context.exam.${kind} must be an object`, `context.exam.${kind}`);
    exam[kind] = {};
    for (const eye of VOICE_CONTEXT_EYES) exam[kind][eye] = text(sides?.[eye], VOICE_CONTEXT_LIMITS.examValue, `context.exam.${kind}.${eye}`);
  }
  const ageBand = typeof raw.ageBand === "string" && /^(?:10歳未満|[1-9]0代|1[0-2]0代)$/u.test(raw.ageBand.trim()) ? raw.ageBand.trim() : "";
  const sex = { male: "男性", female: "女性", 男性: "男性", 女性: "女性" }[String(raw.sex ?? "").trim()] || "";
  return {
    fields,
    prescriptions: list(raw.prescriptions, "context.prescriptions"),
    diagnoses: list(raw.diagnoses, "context.diagnoses"),
    exam,
    ageBand,
    sex,
    truncated
  };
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
  const { context } = validateVoiceContextInput(input);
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
  return { chunkCount, durationSec: Math.round(durationSec), context };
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
  // 医師が下書きの欄を直した文 { <欄>: 文 }（空文字は「消した」）
  if (input.edits !== undefined) {
    if (!isPlainObject(input.edits)) throw voiceValidationError("edits must be an object", "edits");
    result.edits = {};
    for (const [field, value] of Object.entries(input.edits)) {
      if (!VOICE_DRAFT_FIELDS.includes(field)) throw voiceValidationError(`edits keys must be one of: ${VOICE_DRAFT_FIELDS.join(", ")}`, "edits");
      if (typeof value !== "string") throw voiceValidationError(`edits.${field} must be a string`, `edits.${field}`);
      const text = value.replace(/\r\n?/gu, "\n");
      if (text.length > MAX_TEXT) throw voiceValidationError(`edits.${field} must be at most ${MAX_TEXT} characters`, `edits.${field}`);
      result.edits[field] = text;
    }
    if (!Object.keys(result.edits).length) delete result.edits;
  }
  if (!Object.keys(result).length) throw voiceValidationError("nothing to update", "status");
  return result;
}

// AI の出力（JSON）を下書きの形にそろえる。知らない欄は捨て、根拠は文字起こしの行番号（整数）だけにする。
// 形（format 2）: { format: 2, <欄>: { add, conflicts: [{ text, reason }], unchanged, evidence: [行番号] } }
//   add = 今のカルテに足す文（今の記載にある文は繰り返さない）、conflicts = 今の記載と会話が食い違うところ（要確認）、
//   unchanged = 話題には出たが変わりがない（足すものなし）。
// 古い形（欄が文字列、evidence が { <欄>: [...] }）も読める（古い録音の表示用）: 文字列は add にする。
// options.lines: 文字起こしの行番号の一覧（区切り録音では行番号が順に並ばないことがある）。なければ lineCount 未満の整数。
export function normalizeVoiceDraft(raw, { lineCount = Infinity, lines = null } = {}) {
  const source = isPlainObject(raw) ? raw : {};
  const evidenceSource = isPlainObject(source.evidence) ? source.evidence : {};
  const known = Array.isArray(lines) ? new Set(lines) : null;
  const validLine = (line) => Number.isInteger(line) && line >= 0 && (known ? known.has(line) : line < lineCount);
  const draft = { format: VOICE_DRAFT_FORMAT };
  for (const field of VOICE_DRAFT_FIELDS) {
    const value = source[field];
    const legacy = typeof value === "string";
    const item = isPlainObject(value) ? value : {};
    const add = cleanText(legacy ? value : item.add, MAX_TEXT);
    const conflicts = (Array.isArray(item.conflicts) ? item.conflicts : [])
      .map((conflict) => (typeof conflict === "string" ? { text: conflict, reason: "" } : isPlainObject(conflict) ? conflict : null))
      .filter(Boolean)
      .map((conflict) => ({ text: cleanText(conflict.text, MAX_CONFLICT_TEXT), reason: cleanText(conflict.reason, MAX_CONFLICT_REASON) }))
      .filter((conflict) => conflict.text)
      .slice(0, MAX_CONFLICTS);
    const unchanged = !add && item.unchanged === true;
    const rawEvidence = legacy ? evidenceSource[field] : item.evidence;
    const evidence = [...new Set((Array.isArray(rawEvidence) ? rawEvidence : []).map(Number).filter(validLine))].sort((a, b) => a - b);
    draft[field] = { add, conflicts, unchanged, evidence: add || conflicts.length || unchanged ? evidence : [] };
  }
  // 数値の照らし合わせの結果（API が監査用に残す。画面は自分でも計算する）
  if (isPlainObject(source.numberChecks)) draft.numberChecks = source.numberChecks;
  return draft;
}

// 古い形（欄が文字列）の下書きか
export function isLegacyVoiceDraft(draft) {
  return isPlainObject(draft) && draft.format !== VOICE_DRAFT_FORMAT && VOICE_DRAFT_FIELDS.some((field) => typeof draft[field] === "string");
}

function cleanText(value, limit) {
  return typeof value === "string" ? value.replace(/\r\n?/gu, "\n").trim().slice(0, limit) : "";
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function voiceValidationError(message, field) {
  const error = new Error(message);
  error.name = "ValidationError";
  error.statusCode = 400;
  error.field = field;
  return error;
}
