// 区切り録音の試験台: 音声ファイルを無音で区間に切り（ffmpeg の silencedetect）、本番と同じ voice.js の処理
// （区間の書き起こし → 録音中の下書き → 終了）を、メモリの保管で順に流す。voice-try.mjs と audio_treatment/eye/evaluate.mjs から使う。
// 区切りの決まりは画面と同じ: 区間が 15 秒を超えたら次の 0.7 秒以上の無音（の真ん中）で切る。無音がなくても 45 秒で切る。
// 録音中の下書きは、新しい行があり、前の下書きから（音声の時間で）30 秒以上たった区間の後に頼む（画面の「1.5 秒の間」は台本の音声では
// 区間の切れ目と重なるため省く）。終了では最後の区間の書き起こしと最後の下書きを行い、その時間を「完了後の待ち時間」として測る。
// 実際の AI を呼ぶのは engine が gemini のときだけ（fake なら費用はかからない）。
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { handleVoiceRoute } from "../src/voice.js";

export const SEGMENT_RULES = Object.freeze({ minSec: 15, maxSec: 45, silenceSec: 0.7, noiseDb: -35, draftEverySec: 30 });

// 東京の非グローバル料金（Gemini 3.5 Flash、1M トークンあたりの USD）と円の換算
export const PRICE = Object.freeze({ input: 1.65, output: 9.9 });
export const YEN = 155;
export const yen = (usage = {}) => ((usage.inputTokens || 0) * PRICE.input + (usage.outputTokens || 0) * PRICE.output) / 1e6 * YEN;

// 音声の長さ（秒）
export function audioSeconds(file) {
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], { encoding: "utf8" });
  if (probe.status !== 0) throw new Error(`ffprobe failed: ${probe.stderr}`);
  return Number(probe.stdout.trim());
}

// 無音の区間 [{ start, end }]（ffmpeg の silencedetect の出力から）
export function detectSilences(file, { silenceSec = SEGMENT_RULES.silenceSec, noiseDb = SEGMENT_RULES.noiseDb } = {}) {
  const run = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", `silencedetect=noise=${noiseDb}dB:d=${silenceSec}`, "-f", "null", "-"], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`ffmpeg silencedetect failed: ${run.stderr.slice(-400)}`);
  const silences = [];
  let open = null;
  for (const line of run.stderr.split("\n")) {
    const start = line.match(/silence_start: ([\d.]+)/u);
    const end = line.match(/silence_end: ([\d.]+)/u);
    if (start) open = Number(start[1]);
    if (end && open !== null) {
      silences.push({ start: open, end: Number(end[1]) });
      open = null;
    }
  }
  return silences;
}

// 切る位置を決める（純関数）。戻り値は区間 [{ start, end, cutSilenceSec }]
export function planSegments(durationSec, silences, { minSec = SEGMENT_RULES.minSec, maxSec = SEGMENT_RULES.maxSec } = {}) {
  const segments = [];
  let start = 0;
  const push = (end, cutSilenceSec) => {
    segments.push({ start, end, cutSilenceSec });
    start = end;
  };
  for (const silence of silences) {
    const middle = (silence.start + silence.end) / 2;
    while (middle - start > maxSec) push(start + maxSec, 0);
    // 終わりの無音（ファイルの最後まで続くもの）では切らない（無音だけの区間を作らない）
    if (silence.start - start >= minSec && silence.end < durationSec - 0.1) push(middle, silence.end - silence.start);
  }
  while (durationSec - start > maxSec) push(start + maxSec, 0);
  if (durationSec - start > 0.05) segments.push({ start, end: durationSec, cutSilenceSec: null });
  return segments;
}

// 音声を区間ごとの webm（Opus、1 本ずつ単独で再生できるもの）に切る
export function cutAtSilences(file, outDir, rules = {}) {
  const options = { ...SEGMENT_RULES, ...rules };
  mkdirSync(outDir, { recursive: true });
  const duration = audioSeconds(file);
  const plan = planSegments(duration, detectSilences(file, options), options);
  return plan.map((segment, index) => {
    const out = join(outDir, `${String(index).padStart(4, "0")}.webm`);
    const run = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", segment.start.toFixed(3), "-to", segment.end.toFixed(3), "-i", file, "-ac", "1", "-c:a", "libopus", "-b:a", "32k", out], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(`ffmpeg cut failed: ${run.stderr}`);
    return { index, ...segment, file: out, bytes: readFileSync(out) };
  });
}

// voice.js をメモリの保管で動かす（認証・CSRF は省く。患者の情報は年代・性別だけ）
export function createReplay({ engine, patient = {}, encounterContent = {}, onRetry = () => {} }) {
  const orgId = "org_replay";
  const patientId = "pat_replay";
  const encounter = { encounterId: "enc_replay", patientId, status: "draft", encounterDate: new Date().toISOString().slice(0, 10), content: encounterContent };
  const sessions = new Map();
  const objects = new Map();
  const eyeStore = {
    getVoiceConsent: async () => ({ consentedAt: "2026-01-01T00:00:00.000Z", withdrawnAt: null }),
    getEncounter: async () => structuredClone(encounter),
    listVoiceSessionsSince: async () => [],
    listEncounterVoiceSessions: async () => [...sessions.values()].map((item) => structuredClone(item)),
    createVoiceSession: async (_org, session) => { sessions.set(session.sessionId, structuredClone(session)); return structuredClone(session); },
    getVoiceSession: async (_org, sessionId) => (sessions.has(sessionId) ? structuredClone(sessions.get(sessionId)) : null),
    replaceVoiceSession: async (_org, session, expectedRevision) => {
      if (sessions.get(session.sessionId)?.revision !== expectedRevision) throw Object.assign(new Error("conflict"), { name: "ConflictError", statusCode: 409 });
      sessions.set(session.sessionId, structuredClone(session));
      return structuredClone(session);
    }
  };
  const blobStore = {
    listObjects: async (prefix) => [...objects.keys()].filter((path) => path.startsWith(prefix)).map((path) => ({ path, size: objects.get(path).length })),
    readObject: async (path) => {
      if (!objects.has(path)) throw Object.assign(new Error("not found"), { statusCode: 404 });
      return Buffer.from(objects.get(path));
    },
    deleteObjects: async (prefix) => {
      for (const path of [...objects.keys()]) if (path.startsWith(prefix)) objects.delete(path);
    }
  };
  const platformStore = { getPatient: async () => ({ patientId, birthDate: patient.birthDate || "", sex: patient.sex || "" }) };
  // 東京の窓口は回数の上限が低い。429 はしばらく待ってやり直す
  const voiceEngine = {
    kind: engine.kind,
    enabled: true,
    model: engine.model,
    async generate(body) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await engine.generate(body);
        } catch (error) {
          if (error.code !== "engine_http_429" || attempt >= 5) throw error;
          onRetry(attempt);
          await new Promise((resolve) => setTimeout(resolve, 30_000 * (attempt + 1)));
        }
      }
    }
  };
  const call = async (method, path, body) => {
    const response = await handleVoiceRoute({
      method,
      parts: path.split("/").filter(Boolean),
      url: new URL(`http://replay/${path}`),
      input: { body, headers: {} },
      context: {},
      eyeStore,
      platformStore,
      blobStore,
      voiceEngine,
      voiceConfig: { monthlyMinutes: 1e9 },
      orgId,
      actor: { memberId: "m_replay", displayName: "replay" },
      now: new Date().toISOString(),
      audit: async () => {},
      helpers: {
        requireAccess: () => {},
        requireCsrf: () => {},
        requirePatient: async () => ({ patientId }),
        requireEncounter: async () => structuredClone(encounter),
        ok: (payload) => ({ statusCode: 200, body: payload }),
        created: (payload) => ({ statusCode: 201, body: payload })
      }
    });
    return response.body;
  };

  let session = null;
  const store = (index, bytes) => objects.set(`voice/orgs/${orgId}/sessions/${session.sessionId}/${String(index).padStart(4, "0")}.webm`, Buffer.from(bytes));
  return {
    async start() {
      session = (await call("POST", `v1/eye/encounters/${encounter.encounterId}/voice-sessions`, { mimeType: "audio/webm", segmented: true })).session;
      return session;
    },
    async transcribe(index, bytes, context) {
      store(index, bytes);
      const result = await call("POST", `v1/eye/voice-sessions/${session.sessionId}/segments/${index}/transcribe`, context ? { context } : {});
      session = result.session;
      return result;
    },
    async draft(context) {
      session = (await call("POST", `v1/eye/voice-sessions/${session.sessionId}/draft`, context ? { context } : {})).session;
      return session;
    },
    async finish({ lastIndex, lastBytes, chunkCount, durationSec, context }) {
      if (lastBytes) store(lastIndex, lastBytes);
      session = (await call("POST", `v1/eye/voice-sessions/${session.sessionId}/finish`, { chunkCount, durationSec, ...(context ? { context } : {}) })).session;
      return session;
    },
    get session() {
      return session;
    }
  };
}

// 区間を順に流す。録音中は区間ごとに書き起こし、決まりに合えば下書きを頼む。最後の区間は［完了］のあとに回す。
// 戻り値: { session, steps: [{ kind, index?, ms, lines? }], finishMs, segments }
export async function replayRolling({ engine, segments, context = null, patient = {}, encounterContent = {}, log = () => {}, draftEverySec = SEGMENT_RULES.draftEverySec }) {
  const replay = createReplay({ engine, patient, encounterContent, onRetry: (attempt) => log(`  429: ${30 * (attempt + 1)} 秒待ってやり直します`) });
  await replay.start();
  const steps = [];
  let lastDraftAt = 0;
  let linesAtLastDraft = 0;
  const recording = segments.slice(0, -1);
  const last = segments.at(-1);
  for (const segment of recording) {
    const t0 = Date.now();
    const result = await replay.transcribe(segment.index, segment.bytes, context);
    steps.push({ kind: "transcribe", index: segment.index, audioSec: Number((segment.end - segment.start).toFixed(1)), ms: Date.now() - t0, lines: result.lines.length });
    log(`  区間 ${segment.index} (${segment.start.toFixed(1)}–${segment.end.toFixed(1)}s) 書き起こし ${Date.now() - t0}ms ${result.lines.length} 行`);
    const lines = replay.session.transcript.length;
    if (lines > linesAtLastDraft && segment.end - lastDraftAt >= draftEverySec) {
      const t1 = Date.now();
      await replay.draft(context);
      steps.push({ kind: "draft", afterSegment: segment.index, ms: Date.now() - t1, revision: replay.session.draftRevision, basedOn: replay.session.draftBasedOn });
      log(`  下書き（${lines} 行まで）${Date.now() - t1}ms 版 ${replay.session.draftRevision}`);
      lastDraftAt = segment.end;
      linesAtLastDraft = lines;
    }
  }
  const t2 = Date.now();
  const session = await replay.finish({ lastIndex: last.index, lastBytes: last.bytes, chunkCount: segments.length, durationSec: Math.round(last.end), context });
  const finishMs = Date.now() - t2;
  log(`  ［完了］→ 下書きまで ${finishMs}ms（${session.status}${session.error ? ` ${session.error.code}` : ""}）`);
  return { session, steps, finishMs };
}
