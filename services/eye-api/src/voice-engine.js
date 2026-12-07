// 音声 → 下書きの AI の呼び出し口。使うのは東京（asia-northeast1）の Vertex AI の Gemini だけ。
// グローバルのエンドポイント・ほかのリージョン・ほかの会社の AI には送らない（設定がそうなっていれば起動しない）。
// 開発・テストは fake（決まった文を返す。要求の本文は本物と同じものを記録する）。
// fake は音声が「fake-transcript:」で始まる文なら、その後ろを書き起こしとして返す（区切り録音のテスト・試験台本の再生用）。
import { normalizeVoiceDraft, normalizeVoiceTranscriptFixes, VOICE_ROLE_SPEAKERS, VOICE_SPEAKERS } from "../../../packages/eye-contracts/src/index.js";

export const VOICE_LOCATION = "asia-northeast1";
export const VOICE_DEFAULT_MODEL = "gemini-3.5-flash";
const VOICE_HOST = `https://${VOICE_LOCATION}-aiplatform.googleapis.com`;
const METADATA_TOKEN_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const CALL_TIMEOUT_MS = 120 * 1000;

// EYE_VOICE_ENGINE: gemini | fake | off。未設定は fake。ただし本番（HALUNASU_ENV=prod）で gemini 以外は off（固定の文を患者のカルテに出さない）。
export function createVoiceEngineFromEnv(env = process.env, options = {}) {
  const kind = String(env.EYE_VOICE_ENGINE || "").trim().toLowerCase();
  const production = String(env.HALUNASU_ENV || "").toLowerCase() === "prod";
  if (kind === "gemini") {
    return new GeminiVoiceEngine({
      project: env.EYE_VOICE_PROJECT || env.EYE_GOOGLE_CLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT || "",
      location: env.EYE_VOICE_LOCATION || VOICE_LOCATION,
      model: env.EYE_VOICE_MODEL || VOICE_DEFAULT_MODEL,
      endpoint: env.EYE_VOICE_ENDPOINT || "",
      ...options
    });
  }
  if (kind && !["fake", "off"].includes(kind)) throw voiceConfigError(`Unsupported EYE_VOICE_ENGINE: ${kind}`);
  if (kind === "off" || production) return new DisabledVoiceEngine();
  return new FakeVoiceEngine({ model: env.EYE_VOICE_MODEL || VOICE_DEFAULT_MODEL });
}

// 東京の generateContent の URL だけを作る。リージョン・プロジェクト・モデルの形が違えば止める。
export function geminiEndpoint({ project, location = VOICE_LOCATION, model = VOICE_DEFAULT_MODEL }) {
  if (location !== VOICE_LOCATION) throw voiceConfigError(`voice AI must run in ${VOICE_LOCATION} (got ${location || "empty"})`);
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(String(project || ""))) throw voiceConfigError("EYE_VOICE_PROJECT must be a GCP project id");
  if (!/^gemini-[a-z0-9.-]+$/u.test(String(model || ""))) throw voiceConfigError("EYE_VOICE_MODEL must be a Gemini model name");
  return `${VOICE_HOST}/v1/projects/${project}/locations/${VOICE_LOCATION}/publishers/google/models/${model}:generateContent`;
}

// 送る直前にも確かめる（東京の Vertex AI の generateContent 以外へは送らない）。
export function assertTokyoEndpoint(url, { project, model } = {}) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw voiceConfigError("voice AI endpoint is not a valid URL");
  }
  const expected = new RegExp(`^/v1/projects/([a-z0-9-]+)/locations/${VOICE_LOCATION}/publishers/google/models/(gemini-[a-z0-9.-]+):generateContent$`, "u");
  const match = parsed.pathname.match(expected);
  if (parsed.protocol !== "https:" || parsed.host !== `${VOICE_LOCATION}-aiplatform.googleapis.com` || parsed.search || parsed.username || !match
    || (project && match[1] !== project) || (model && match[2] !== model)) {
    throw voiceConfigError(`voice AI endpoint must be ${VOICE_HOST}/v1/projects/{project}/locations/${VOICE_LOCATION}/publishers/google/models/{model}:generateContent`);
  }
  return url;
}

export class GeminiVoiceEngine {
  constructor({ project, location = VOICE_LOCATION, model = VOICE_DEFAULT_MODEL, endpoint = "", fetchImpl = globalThis.fetch, tokenProvider = metadataTokenProvider(fetchImpl), timeoutMs = CALL_TIMEOUT_MS } = {}) {
    this.kind = "gemini";
    this.enabled = true;
    this.model = model;
    this.project = project;
    this.url = geminiEndpoint({ project, location, model });
    // 明示の URL は同じものでなければ止める（別の場所へ向ける設定は受けない）
    if (endpoint && assertTokyoEndpoint(endpoint, { project, model }) !== this.url) throw voiceConfigError("EYE_VOICE_ENDPOINT does not match the Tokyo endpoint");
    this.fetchImpl = fetchImpl;
    this.tokenProvider = tokenProvider;
    this.timeoutMs = timeoutMs;
  }

  async generate(body) {
    assertTokyoEndpoint(this.url, { project: this.project, model: this.model });
    assertNoTools(body);
    const token = await this.tokenProvider();
    let response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      throw engineError(error?.name === "TimeoutError" || error?.name === "AbortError" ? "engine_timeout" : "engine_unreachable");
    }
    if (!response.ok) throw engineError(`engine_http_${response.status}`);
    return readGenerateResponse(await response.json());
  }
}

export class FakeVoiceEngine {
  constructor({ model = VOICE_DEFAULT_MODEL, transcript = FAKE_TRANSCRIPT, draft = FAKE_DRAFT } = {}) {
    this.kind = "fake";
    this.enabled = true;
    this.model = model;
    this.transcript = transcript;
    this.draft = draft;
    // テストで本文を確かめるため、送るはずだった要求を残す
    this.requests = [];
    // 次の n 回を失敗させる（再実行のテスト用）
    this.failNext = 0;
  }

  async generate(body) {
    assertNoTools(body);
    this.requests.push(JSON.parse(JSON.stringify(body)));
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw engineError("engine_http_503");
    }
    const audio = body.contents?.[0]?.parts?.find((part) => part.inlineData);
    if (audio) {
      const decoded = Buffer.from(String(audio.inlineData.data || ""), "base64").toString("utf8");
      const text = decoded.startsWith(FAKE_AUDIO_PREFIX) ? decoded.slice(FAKE_AUDIO_PREFIX.length) : this.transcript;
      return { text, usage: { inputTokens: 1200, audioTokens: 1000, outputTokens: 150 } };
    }
    const draft = typeof this.draft === "function" ? this.draft(body) : this.draft;
    return { text: typeof draft === "string" ? draft : JSON.stringify(draft), usage: { inputTokens: 400, audioTokens: 0, outputTokens: 120 } };
  }
}

export class DisabledVoiceEngine {
  constructor() {
    this.kind = "off";
    this.enabled = false;
    this.model = "";
  }

  async generate() {
    throw engineError("engine_disabled");
  }
}

// generateContent の応答から文字と使った量を取り出す。
export function readGenerateResponse(payload = {}) {
  const candidate = payload.candidates?.[0];
  const text = (candidate?.content?.parts || []).map((part) => (typeof part.text === "string" ? part.text : "")).join("").trim();
  if (!text) throw engineError(candidate?.finishReason && candidate.finishReason !== "STOP" ? "engine_blocked" : "engine_empty");
  const usage = payload.usageMetadata || {};
  const audioTokens = (usage.promptTokensDetails || []).filter((item) => item.modality === "AUDIO").reduce((sum, item) => sum + (Number(item.tokenCount) || 0), 0);
  return {
    text,
    usage: {
      inputTokens: Number(usage.promptTokenCount) || 0,
      audioTokens,
      outputTokens: (Number(usage.candidatesTokenCount) || 0) + (Number(usage.thoughtsTokenCount) || 0)
    }
  };
}

// 書き起こしの行の話し手の印 → 役割（2026-12-07.3 から「医:」「患:」「家:」「ス:」。長い書き方も読む）
const SPEAKER_MARK_ROLES = Object.freeze({
  医: "doctor", 医師: "doctor", 患: "patient", 患者: "patient", 家: "family", 家族: "family",
  ス: "staff", スタッフ: "staff", 職員: "staff", 看護師: "staff"
});
const SPEAKER_LINE = /^(医師|医|患者|患|家族|家|スタッフ|ス|職員|看護師|[1-4１-４])\s*[:：]\s*(.*)$/u;

// 書き起こし（「医: …」の行。古い指示の「1: …」も読む）を [{ i, speaker, role?, text }] にする。番号のない行は前の話者の続きとして扱う。
// 役割の印の行は、番号を役割で決め（1 医師・2 患者・3 家族・4 スタッフ）、role を付ける。番号の行は番号だけ（役割は話者の役割の表で決まる）。
export function parseTranscript(text) {
  const lines = [];
  for (const raw of String(text || "").replace(/^```[a-z]*\n?|```$/gmu, "").split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(SPEAKER_LINE);
    if (match) {
      if (!match[2].trim()) continue;
      const role = SPEAKER_MARK_ROLES[match[1]];
      if (role) {
        lines.push({ i: lines.length, speaker: VOICE_ROLE_SPEAKERS[role], role, text: match[2].trim() });
      } else {
        const speaker = String.fromCharCode(match[1].charCodeAt(0) > 0xff ? match[1].charCodeAt(0) - 0xfee0 : match[1].charCodeAt(0));
        lines.push({ i: lines.length, speaker: VOICE_SPEAKERS.includes(speaker) ? speaker : "1", text: match[2].trim() });
      }
    } else if (lines.length) {
      const previous = lines.at(-1);
      lines.push({ i: lines.length, speaker: previous.speaker, ...(previous.role ? { role: previous.role } : {}), text: line });
    } else {
      lines.push({ i: 0, speaker: "1", text: line });
    }
  }
  return lines.slice(0, 2000);
}

// 下書きの JSON を読む（```json の囲みがあっても読む）。options は normalizeVoiceDraft と同じ（{ lines } か { lineCount }。数だけでも可）。
export function parseDraft(text, options = {}) {
  return parseDraftResponse(text, options).draft;
}

// 下書きの応答の全部: { draft, fixes: { speakerMap, numberFixes } }（fixes は書き起こしの行の話し手と数の直し）
export function parseDraftResponse(text, options = {}) {
  const body = String(text || "").trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw engineError("engine_bad_json");
  }
  const normalized = typeof options === "number" ? { lineCount: options } : options;
  return { draft: normalizeVoiceDraft(parsed, normalized), fixes: normalizeVoiceTranscriptFixes(parsed, { lines: normalized.lines || null }) };
}

export function addUsage(left = {}, right = {}) {
  return {
    inputTokens: (Number(left.inputTokens) || 0) + (Number(right.inputTokens) || 0),
    audioTokens: (Number(left.audioTokens) || 0) + (Number(right.audioTokens) || 0),
    outputTokens: (Number(left.outputTokens) || 0) + (Number(right.outputTokens) || 0)
  };
}

// Cloud Run のサービスアカウントのトークン（メタデータサーバー）。期限の 1 分前まで使い回す。
export function metadataTokenProvider(fetchImpl = globalThis.fetch) {
  let cached = null;
  return async () => {
    if (cached && cached.expiresAt > Date.now() + 60 * 1000) return cached.token;
    let response;
    try {
      response = await fetchImpl(METADATA_TOKEN_URL, { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(5000) });
    } catch {
      throw engineError("engine_auth_unavailable");
    }
    if (!response.ok) throw engineError("engine_auth_unavailable");
    const payload = await response.json();
    cached = { token: payload.access_token, expiresAt: Date.now() + (Number(payload.expires_in) || 0) * 1000 };
    return cached.token;
  };
}

// 検索・ツール・グラウンディングは使わない
function assertNoTools(body) {
  if (body?.tools || body?.toolConfig) throw voiceConfigError("voice AI requests must not use tools or grounding");
}

function engineError(code) {
  const error = new Error(code);
  error.name = "VoiceEngineError";
  error.code = code;
  error.statusCode = 502;
  return error;
}

function voiceConfigError(message) {
  const error = new Error(message);
  error.name = "VoiceConfigError";
  error.statusCode = 500;
  return error;
}

const FAKE_TRANSCRIPT = [
  "医: 今日はどうされましたか。",
  "患: 右眼がかすんで見えにくいです。",
  "患: 一か月くらい前からです。",
  "医: 眼圧は右が15、左が16で落ち着いています。",
  "医: 右眼に軽い白内障がありますね。",
  "医: 今の点眼はそのまま続けましょう。",
  "医: 4週後にまた見せてください。",
  "患: わかりました。"
].join("\n");

export const FAKE_AUDIO_PREFIX = "fake-transcript:";

const FAKE_DRAFT = {
  chiefComplaint: { add: "右眼のかすみ", conflicts: [], unchanged: false, evidence: [1] },
  history: { add: "1か月前から右眼がかすむ", conflicts: [], unchanged: false, evidence: [2] },
  findings: { add: "眼圧 右15 左16。右眼に軽度の白内障", conflicts: [], unchanged: false, evidence: [3, 4] },
  assessment: { add: "", conflicts: [], unchanged: false, evidence: [] },
  plan: { add: "", conflicts: [], unchanged: true, evidence: [5] },
  counselling: { add: "", conflicts: [], unchanged: false, evidence: [] },
  nextVisit: { add: "4週後", conflicts: [], unchanged: false, evidence: [6] }
};
