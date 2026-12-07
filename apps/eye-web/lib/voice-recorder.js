// 診察の録音（MediaRecorder）。30 秒ごとの塊をすぐ署名付き URL でアップロードし、止めたら文字起こし・下書きを頼む。
// 決まり（2026-11 オーナー判断）
// - 形式は audio/webm;codecs=opus（使えなければ audio/mp4）。塊は 30 秒（timeslice）。1 回の録音は 20 分で自動で止める。
// - 塊のアップロードは失敗したら 3 回まで待ち時間を延ばしてやり直す（1・2・4 秒）。それでも送れない塊は覚えておき、
//   finish の前にもう一度送る。送れないまま finish は呼ばない（途中の欠けた音声で文字起こししない）。
// - 録音は始めたカルテ（encounterId・sessionId）に結び付く。画面を離れても、止めた録音は同じセッションで finish する。
// DOM・ブラウザの部品（MediaRecorder・getUserMedia・AudioContext）は env で受け取り、それ以外は純粋な関数にしてテストする。
// 2026-12: 話の切れ目で区切った独立の音声ファイル（区切り）にして、録音しながら文字起こし・下書きを進める（createVoiceRecorder の説明）。

import { createSegmenter, createSegmentSequencer } from "./voice-segmenter.js";
import { createRollingQueue, mergeTranscriptLines, shouldRequestDraft } from "./voice-rolling.js";

export const TIMESLICE_MS = 30_000;
export const MAX_RECORDING_SEC = 20 * 60;
export const UPLOAD_RETRIES = 3;
export const MIME_CANDIDATES = Object.freeze(["audio/webm;codecs=opus", "audio/mp4"]);
// 音声のビットレート。サーバーはつなげた音声を 14MB までに抑える（20 分 × 32kbps ≒ 4.8MB）
export const AUDIO_BITS_PER_SECOND = 32_000;
// finish の通信が切れたとみなす状態（Netlify の中継の時間切れなど）。サーバーでは文字起こしが続いていることがある
const GATEWAY_STATUSES = new Set([408, 502, 503, 504]);
const TICK_MS = 100;

// 使える形式（isTypeSupported が無い古いブラウザは webm を試す）。どれも使えなければ ""
export function chooseMimeType(isTypeSupported) {
  if (typeof isTypeSupported !== "function") return "";
  return MIME_CANDIDATES.find((type) => {
    try {
      return Boolean(isTypeSupported(type));
    } catch {
      return false;
    }
  }) || "";
}

// 塊の content-type（署名付き URL と同じ値を PUT で送る）と拡張子
export function chunkContentType(mimeType) {
  return String(mimeType || "").split(";")[0].trim() || "audio/webm";
}

export function chunkExtension(mimeType) {
  return chunkContentType(mimeType) === "audio/mp4" ? "mp4" : "webm";
}

// やり直しまでの待ち時間（attempt は 0 から）: 1・2・4 秒
export function backoffDelay(attempt, baseMs = 1000) {
  return baseMs * 2 ** Math.max(0, attempt);
}

// 経過時間の表示（03:12。20 分までなので分は 2 桁）
export function formatElapsed(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

// 入力の大きさ（0〜1）。AnalyserNode の getByteTimeDomainData の値（128 が無音）から RMS を出し、話し声で振れるよう少し持ち上げる
export function levelFromTimeDomain(bytes) {
  if (!bytes?.length) return 0;
  let sum = 0;
  for (const value of bytes) {
    const centered = (value - 128) / 128;
    sum += centered * centered;
  }
  return Math.min(1, Math.sqrt(sum / bytes.length) * 4);
}

// 録音の経過（止めた時間は数えない）。startedAt はいま録っている区間の始まり
export function elapsedSeconds({ accumulatedMs = 0, startedAt = null }, now) {
  return (accumulatedMs + (startedAt === null ? 0 : Math.max(0, now - startedAt))) / 1000;
}

// 一時停止: いまの区間を足し込んで時計を止める（止めている間は経過にも 20 分の上限にも数えない）
export function pauseClock(clock, now) {
  if (clock.startedAt === null) return clock;
  return { accumulatedMs: elapsedSeconds(clock, now) * 1000, startedAt: null };
}

// 再開: 新しい区間を始める
export function resumeClock(clock, now) {
  if (clock.startedAt !== null) return clock;
  return { accumulatedMs: clock.accumulatedMs, startedAt: now };
}

// finish に送る長さ（秒。録った時間だけ。最低 1 秒）
export function recordedDurationSec(clock, now) {
  return Math.max(1, Math.round(elapsedSeconds(clock, now)));
}

// 波形に出す入力の大きさの履歴（100ms ごと・直近 3 秒）
export const LEVEL_HISTORY = 30;
export function pushLevel(levels, level, max = LEVEL_HISTORY) {
  const next = [...(levels || []), Math.max(0, Math.min(1, Number(level) || 0))];
  return next.length > max ? next.slice(next.length - max) : next;
}

// 無音の見張り: 入力の大きさが threshold 未満のまま holdMs 続いたら silent。音が戻ればすぐ解ける。
// 一時停止の間は reset() で数え直す（止めている間の無音で警告しない）
export const SILENCE_THRESHOLD = 0.03;
export const SILENCE_HOLD_MS = 10_000;
export function createSilenceDetector({ threshold = SILENCE_THRESHOLD, holdMs = SILENCE_HOLD_MS } = {}) {
  let quietSince = null;
  return {
    update(level, now) {
      if (level >= threshold) {
        quietSince = null;
        return false;
      }
      if (quietSince === null) quietSince = now;
      return now - quietSince >= holdMs;
    },
    reset() {
      quietSince = null;
    }
  };
}

// タブの見出し（document.title）の頭に録音中・一時停止中の印を付ける。前に付けた印は外してから付け直す
export const VOICE_TITLE_PREFIXES = Object.freeze({ recording: "● 録音中 ", paused: "❚❚ 一時停止中 " });
export function stripVoiceTitle(title) {
  let text = String(title || "");
  for (const prefix of Object.values(VOICE_TITLE_PREFIXES)) {
    if (text.startsWith(prefix)) text = text.slice(prefix.length);
  }
  return text;
}
export function voiceTitle(title, phase) {
  const base = stripVoiceTitle(title);
  const prefix = phase === "starting" ? "" : VOICE_TITLE_PREFIXES[phase] || "";
  return `${prefix}${base}`;
}

// 失敗したらやり直す（retries 回まで。待ち時間は backoffDelay）
export async function withRetry(task, { retries = UPLOAD_RETRIES, sleep = defaultSleep, delay = backoffDelay } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await task(attempt);
    } catch (error) {
      lastError = error;
      if (attempt < retries) await sleep(delay(attempt));
    }
  }
  throw lastError;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 塊（区切り）のアップロードの順番待ち。1 つずつ順に送り、送れなかった塊は pending に残す。送れたら onUploaded(index)。
// requestUrl(index) → { uploadUrl, method, headers }（毎回新しい URL。開発用のメモリ保管は 1 回きりのトークン）
// put(grant, blob) → 失敗なら throw
export function createChunkUploader({ requestUrl, put, sleep = defaultSleep, retries = UPLOAD_RETRIES, onChange = () => {}, onUploaded = () => {} }) {
  const pending = new Map();
  // 送った塊も録音が終わるまで持っておく（サーバーが「届いていない」と返したとき送り直す）
  const blobs = new Map();
  const uploaded = new Set();
  let queue = Promise.resolve();
  let aborted = false;
  const sendOne = async (index) => {
    const blob = pending.get(index);
    if (!blob || aborted) return;
    try {
      await withRetry(async () => {
        const grant = await requestUrl(index);
        await put(grant, blob);
      }, { retries, sleep });
      pending.delete(index);
      uploaded.add(index);
    } catch {
      // 残しておき、finish の前（flush）にもう一度送る
      onChange();
      return;
    }
    onChange();
    // 送れた区切りの文字起こしを頼む（区切りの録音のとき）
    onUploaded(index);
  };
  return {
    add(index, blob) {
      if (aborted) return queue;
      pending.set(index, blob);
      blobs.set(index, blob);
      queue = queue.then(() => sendOne(index));
      onChange();
      return queue;
    },
    // いま並んでいる分を送り終えてから、残った塊をもう一度送る。{ ok, missing }
    async flush() {
      await queue;
      for (const index of [...pending.keys()].sort((a, b) => a - b)) {
        queue = queue.then(() => sendOne(index));
      }
      await queue;
      return { ok: pending.size === 0, missing: [...pending.keys()].sort((a, b) => a - b) };
    },
    // サーバーに届いていない塊（voice_chunks_missing の details.missing）をもう一度並べる
    requeue(indices = []) {
      for (const index of indices) {
        const blob = blobs.get(Number(index));
        if (!blob) continue;
        uploaded.delete(Number(index));
        pending.set(Number(index), blob);
      }
      onChange();
    },
    // 中止: 並んでいる塊は送らない（いま送っている 1 つは終わるまで待てる: idle()）
    abort() {
      aborted = true;
      pending.clear();
      onChange();
    },
    idle: () => queue,
    pendingCount: () => pending.size,
    uploadedCount: () => uploaded.size
  };
}

// API の誤りの理由（eye-api は本文の error か code、または details.code に入れる）
export function voiceErrorCode(error) {
  return String(error?.code || error?.details?.code || "");
}

// 同意が必要という誤り（409 voice_consent_required）
export function isConsentRequired(error) {
  return voiceErrorCode(error) === "voice_consent_required";
}

// 始められなかった理由（画面の短い文）
export const MIC_TIMEOUT_MS = 10_000;

// promise が ms 以内に終わらなければ voice_mic_timeout で失敗させる。遅れて届いた値は onLate で片付ける
export function withTimeout(promise, ms, onLate) {
  let timer;
  let timedOut = false;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(Object.assign(new Error("mic timeout"), { code: "voice_mic_timeout" }));
    }, ms);
    promise.then(
      (value) => { clearTimeout(timer); if (timedOut) onLate?.(value); else resolve(value); },
      (error) => { clearTimeout(timer); if (!timedOut) reject(error); }
    );
  });
}

export function describeStartError(error) {
  const name = error?.name || "";
  const code = voiceErrorCode(error);
  if (code === "voice_unsupported") return "このブラウザでは録音できません。";
  if (code === "voice_mic_timeout") return "マイクの準備ができませんでした。ブラウザのマイクの許可を確かめて、もう一度押してください。";
  if (name === "NotAllowedError" || name === "SecurityError") return "マイクを使えません。ブラウザの設定でマイクを許可してください。";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "マイクが見つかりません。";
  if (name === "NotReadableError") return "マイクをほかのアプリが使っています。";
  if (code === "voice_monthly_cap" || error?.status === 429) return "今月の録音の上限に達しました。";
  if (code === "voice_consent_required") return "録音の同意が記録されていません。";
  if (code === "encounter_finalized") return "確定済みのカルテには録音できません。";
  if (code === "voice_disabled") return "音声入力はこの環境では使えません。";
  if (code === "voice_too_long") return "録音が長すぎます（20分まで）。";
  if (code === "audio_too_large") return "録音が大きすぎます。";
  return error?.message || "録音を始められませんでした。";
}

// finish の誤りが通信の切れ（中継の時間切れ・切断）か。サーバーでは進んでいることがあるので、一覧を読み直して確かめる
export function isGatewayError(error) {
  return !error?.status || GATEWAY_STATUSES.has(Number(error.status));
}


// 区切りの音声をまとめる（MediaRecorder が 1 つの区切りで dataavailable を何度か出したとき）
function joinParts(parts, env, mimeType) {
  if (parts.length <= 1) return parts[0] || null;
  return env.Blob ? new env.Blob(parts, { type: parts[0].type || chunkContentType(mimeType) }) : parts[0];
}

// 録音 1 回分。api は useEyeApi の関数、transfer は useEyeFileTransfer の関数、getContext はカルテの中身（lib/voice-context.js）を返す関数。
// 状態 phase: idle → starting → recording ⇄ paused → uploading → transcribing → done（session に結果）| error（error に理由。retryFinish でやり直せる）
//            recording / paused → cancelling → cancelled（中止: 送らずに止め、セッションを discarded にする）
// 録音中の表示用: levels（直近 3 秒の入力の大きさ）・silent（10 秒音が無い）・micLabel・uploaded / produced（保存できた区切り / できた区切り）・
// lineCount（文字起こしできた行の数）
// 区切りの録音（2026-12）: セッションを { segmented: true } で作り、サーバーが segmented を返したら、話の切れ目（lib/voice-segmenter.js）で
// MediaRecorder を止めて次を始め、区切りごとに独立した音声ファイルにする。送ったら区切りの文字起こしを頼み、話の間で下書きを読み直す。
// サーバーが segmented を返さない（古い eye-api）ときは、前のとおり 30 秒ごとの塊を送り、finish でまとめて文字起こしする。
export function createVoiceRecorder({ api, transfer, encounterId, onChange = () => {}, env = globalThis, now = () => Date.now(), sleep = defaultSleep, getContext = () => undefined }) {
  const state = {
    phase: "idle", elapsedSec: 0, level: 0, levels: [], silent: false, micLabel: "", uploaded: 0, produced: 0, session: null, error: "", autoStopped: false, pending: 0,
    segmented: false, lineCount: 0
  };
  let stream = null;
  let recorder = null;
  let audio = null;
  let timer = null;
  let clock = { accumulatedMs: 0, startedAt: null };
  let nextIndex = 0;
  let stopping = null;
  let mimeType = "";
  let segmented = false;
  let segmentSeq = 0;
  // 止めたがまだ stop の知らせが来ていない区切りの録音（完了の前に待つ）
  const live = new Set();
  const settlers = new WeakMap();
  // 録音しながらの文字起こし・下書き
  let lines = [];
  let draftedLines = 0;
  let lastDraftAt = null;
  let rollingOff = false;
  let draftOff = false;
  const silence = createSilenceDetector();
  const segmenter = createSegmenter();
  const emit = () => onChange({ ...state });
  const set = (patch) => {
    Object.assign(state, patch);
    emit();
  };
  const contextNow = () => {
    try {
      return getContext?.() || undefined;
    } catch {
      return undefined;
    }
  };
  const withContext = (body) => {
    const context = contextNow();
    return context ? { ...body, context } : body;
  };
  const sessionPath = (suffix = "") => `/v1/eye/voice-sessions/${state.session.sessionId}${suffix}`;
  const rolling = createRollingQueue({
    sleep,
    // 区切りの文字起こしの受け口が無い（404・405）ときは、録音しながらの文字起こしをやめる（finish がまとめて文字起こしする）
    // 下書きの回数の上限（voice_draft_limit）に達したら録音しながらの下書きをやめる（finish の最後の下書きは作られる）
    onError: (kind, error) => {
      if (kind === "transcribe" && [404, 405].includes(Number(error?.status))) rollingOff = true;
      if (kind === "draft" && voiceErrorCode(error) === "voice_draft_limit") draftOff = true;
    }
  });
  const uploader = createChunkUploader({
    sleep,
    requestUrl: async (index) => api(sessionPath("/chunks"), { method: "POST", body: { index, contentType: chunkContentType(mimeType) } }),
    put: (grant, blob) => transfer(grant.uploadUrl, { method: grant.method || "PUT", headers: grant.headers || { "content-type": chunkContentType(mimeType) }, body: blob }),
    onUploaded: (index) => { if (segmented) transcribeSegment(index); },
    onChange: () => set({ pending: uploader.pendingCount(), uploaded: uploader.uploadedCount() })
  });
  const sequencer = createSegmentSequencer((index, blob) => {
    if (state.phase === "cancelling" || state.phase === "cancelled") return;
    uploader.add(index, blob);
    set({ produced: sequencer.count() });
  });

  // 区切りの文字起こしを頼む（送り終えた区切りから順に）。完了を押したあとは頼まない（finish が残りを文字起こしする）
  function transcribeSegment(index) {
    if (rollingOff || stopping) return;
    rolling.add("transcribe", async () => {
      if (rollingOff) return;
      const payload = await api(sessionPath(`/segments/${index}/transcribe`), { method: "POST", body: withContext({}) });
      lines = mergeTranscriptLines(lines, [...(payload?.session?.transcript || []), ...(payload?.lines || [])]);
      set({ lineCount: lines.length });
    });
  }

  // 話の間に下書きを読み直す（lib/voice-rolling.js の shouldRequestDraft）。2 つ同時には頼まない
  function maybeDraft(pauseMs) {
    if (!segmented || rollingOff || draftOff || stopping) return;
    const at = now();
    if (!shouldRequestDraft({ pauseMs, lineCount: lines.length, draftedLines, lastRequestAt: lastDraftAt, now: at, inFlight: rolling.has("draft") })) return;
    lastDraftAt = at;
    const used = lines.length;
    rolling.add("draft", async () => {
      const payload = await api(sessionPath("/draft"), { method: "POST", body: withContext({}) });
      const basedOn = Number(payload?.session?.draftBasedOn);
      draftedLines = Number.isFinite(basedOn) ? basedOn : used;
      if (payload?.session && !stopping) set({ session: payload.session });
    });
  }

  // 区切りの録音を 1 つ始める。止めたら（stop の知らせ）その区切りの音声を順番に並べて送る
  const startSegment = () => {
    const seq = segmentSeq;
    segmentSeq += 1;
    const instance = new env.MediaRecorder(stream, { mimeType, audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
    const parts = [];
    let settle;
    const done = new Promise((resolve) => {
      settle = () => {
        if (!live.has(done)) return;
        live.delete(done);
        sequencer.put(seq, joinParts(parts, env, mimeType));
        resolve();
      };
    });
    live.add(done);
    settlers.set(instance, settle);
    instance.addEventListener("dataavailable", (event) => { if (event.data && event.data.size) parts.push(event.data); });
    instance.addEventListener("stop", () => settle());
    instance.addEventListener("error", () => settle());
    instance.start();
    return instance;
  };

  const stopInstance = (instance) => {
    try {
      if (instance.state !== "inactive") instance.stop();
      else settlers.get(instance)?.();
    } catch {
      settlers.get(instance)?.();
    }
  };

  // 話の切れ目で区切る: 次の録音を先に始めてから前の録音を止める（間は無音の中なので言葉は欠けない）
  const cutSegment = (atMs) => {
    const previous = recorder;
    try {
      recorder = startSegment();
    } catch {
      recorder = previous;
      return;
    }
    segmenter.cut(atMs);
    stopInstance(previous);
  };

  const releaseDevices = () => {
    if (timer) clearInterval(timer);
    timer = null;
    for (const track of stream?.getTracks?.() || []) track.stop();
    stream = null;
    audio?.context?.close?.().catch?.(() => {});
    audio = null;
  };

  const tick = () => {
    // 一時停止中は経過も波形も止める（話の間とみなし、新しい行があれば下書きを読み直す）
    if (state.phase === "paused") {
      maybeDraft(Infinity);
      return;
    }
    if (state.phase !== "recording") return;
    const at = now();
    const elapsedSec = elapsedSeconds(clock, at);
    let level = 0;
    if (audio?.analyser) {
      audio.analyser.getByteTimeDomainData(audio.buffer);
      level = levelFromTimeDomain(audio.buffer);
    }
    // 大きさを測れない環境（AudioContext が無い）では無音の警告を出さない
    const silent = audio?.analyser ? silence.update(level, at) : false;
    set({ elapsedSec, level, levels: pushLevel(state.levels, level), silent });
    if (elapsedSec >= MAX_RECORDING_SEC) {
      stop({ auto: true }).catch(() => {});
      return;
    }
    if (segmented) {
      // 大きさを測れない環境では無音で区切らない（45 秒で区切る）
      const atMs = elapsedSec * 1000;
      const step = segmenter.update(audio?.analyser ? level : 1, atMs);
      if (step.cut) cutSegment(atMs);
      maybeDraft(audio?.analyser ? step.pauseMs : 0);
    }
  };

  async function start() {
    if (state.phase !== "idle") return state.session;
    set({ phase: "starting", error: "" });
    try {
      mimeType = chooseMimeType(env.MediaRecorder?.isTypeSupported?.bind(env.MediaRecorder));
      if (!mimeType || !env.navigator?.mediaDevices?.getUserMedia) throw Object.assign(new Error("unsupported"), { code: "voice_unsupported" });
      // マイクの許可が返ってこないまま止まることがある（許可の窓を閉じたまま・機器の取り合いなど）。10 秒で諦めて理由を出す
      stream = await withTimeout(env.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }), MIC_TIMEOUT_MS, (late) => late?.getTracks?.().forEach((track) => track.stop()));
      const payload = await api(`/v1/eye/encounters/${encounterId}/voice-sessions`, { method: "POST", body: { mimeType, segmented: true } });
      state.session = payload.session;
      segmented = payload.session?.segmented === true;
      try {
        const Context = env.AudioContext || env.webkitAudioContext;
        if (Context) {
          const context = new Context();
          const analyser = context.createAnalyser();
          analyser.fftSize = 512;
          context.createMediaStreamSource(stream).connect(analyser);
          audio = { context, analyser, buffer: new Uint8Array(analyser.fftSize) };
        }
      } catch {
        audio = null;
      }
      if (segmented) {
        recorder = startSegment();
        segmenter.start(0);
      } else {
        recorder = new env.MediaRecorder(stream, { mimeType, audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
        recorder.addEventListener("dataavailable", (event) => {
          if (!event.data || !event.data.size || state.phase === "cancelling" || state.phase === "cancelled") return;
          uploader.add(nextIndex, event.data);
          nextIndex += 1;
          set({ produced: nextIndex });
        });
        recorder.start(TIMESLICE_MS);
      }
      clock = { accumulatedMs: 0, startedAt: now() };
      timer = setInterval(tick, TICK_MS);
      const micLabel = stream.getAudioTracks?.()?.[0]?.label || "";
      set({ phase: "recording", elapsedSec: 0, micLabel, segmented });
      return state.session;
    } catch (error) {
      releaseDevices();
      recorder = null;
      set({ phase: "idle", error: describeStartError(error) });
      throw error;
    }
  }

  // 一時停止・再開（MediaRecorder.pause / resume）。止めている時間は経過・finish の長さ・20 分の上限に数えない
  function pause() {
    if (state.phase !== "recording" || stopping) return;
    try {
      recorder?.pause?.();
    } catch {
      return;
    }
    clock = pauseClock(clock, now());
    silence.reset();
    set({ phase: "paused", elapsedSec: clock.accumulatedMs / 1000, level: 0, silent: false });
  }

  function resume() {
    if (state.phase !== "paused" || stopping) return;
    try {
      recorder?.resume?.();
    } catch {
      return;
    }
    clock = resumeClock(clock, now());
    silence.reset();
    segmenter.resume();
    set({ phase: "recording" });
  }

  const stopRecorder = async () => {
    if (recorder && recorder.state !== "inactive") {
      const current = recorder;
      await new Promise((resolve) => {
        current.addEventListener("stop", resolve, { once: true });
        try {
          current.stop();
        } catch {
          settlers.get(current)?.();
          resolve();
        }
      });
    }
    // 区切りで止めた前の録音の知らせも待つ（最後の区切りまで並べてから送る）
    await Promise.all([...live]);
    releaseDevices();
  };

  // 止めて、残りを送り、文字起こし・下書きを頼む（同じ録音に何度呼んでも 1 回だけ動く。一時停止中からも止められる）
  function stop({ auto = false } = {}) {
    if (stopping) return stopping;
    if (state.phase !== "recording" && state.phase !== "paused") return Promise.resolve(state.session);
    stopping = (async () => {
      clock = pauseClock(clock, now());
      // 録音しながらの頼みごとは、まだ始めていないものを捨てる（finish が残りの文字起こしと最後の下書きをまとめてする）
      rolling.drop();
      set({ phase: "uploading", autoStopped: auto, elapsedSec: clock.accumulatedMs / 1000, level: 0, silent: false });
      await stopRecorder();
      return finish();
    })();
    return stopping;
  }

  // 中止: 文字起こしを頼まずに止め、セッションを破棄する（サーバーが届いた音声を消す）。
  // 並んでいる塊は送らず、いま送っている塊が終わるのを待ってから破棄する（破棄のあとに音声が残らないように）
  function cancel() {
    if (stopping) return stopping;
    if (state.phase !== "recording" && state.phase !== "paused") return Promise.resolve(state.session);
    stopping = (async () => {
      clock = pauseClock(clock, now());
      set({ phase: "cancelling", level: 0, silent: false });
      rolling.drop();
      uploader.abort();
      await stopRecorder();
      await uploader.idle();
      await rolling.idle();
      try {
        const payload = await api(sessionPath(), { method: "PATCH", body: { status: "discarded" } });
        set({ phase: "cancelled", session: payload.session });
      } catch (error) {
        set({ phase: "cancelled", error: describeStartError(error) || "録音を破棄できませんでした。" });
        throw error;
      }
      return state.session;
    })();
    return stopping;
  }

  async function finish(resent = false) {
    set({ phase: "uploading", error: "", gateway: false });
    const result = await uploader.flush();
    if (!result.ok) {
      set({ phase: "error", error: `送れなかった音声があります（${result.missing.length}件）。通信を確かめて［再送］を押してください。` });
      return state.session;
    }
    // いま動いている文字起こし・下書きの 1 つが終わるのを待つ（同じセッションに同時に書かない）
    await rolling.idle();
    set({ phase: "transcribing" });
    try {
      const payload = await api(sessionPath("/finish"), {
        method: "POST",
        body: withContext({ chunkCount: segmented ? sequencer.count() : nextIndex, durationSec: recordedDurationSec(clock, now()) })
      });
      set({ phase: "done", session: payload.session });
    } catch (error) {
      // サーバーに届いていない塊があれば、その塊だけ送り直してもう一度頼む（1 回だけ）
      const missing = error?.details?.missing;
      if (!resent && voiceErrorCode(error) === "voice_chunks_missing" && Array.isArray(missing) && missing.length) {
        uploader.requeue(missing);
        return finish(true);
      }
      // 通信が切れても、サーバーでは文字起こしが進んでいることがある（gateway）。画面側で一覧を読み直して確かめる
      set({ phase: "error", gateway: isGatewayError(error), error: describeStartError(error) || "文字起こしを頼めませんでした。" });
    }
    return state.session;
  }

  return {
    start,
    stop,
    pause,
    resume,
    cancel,
    // 送れなかった塊の再送・finish のやり直し
    retryFinish: () => (state.phase === "error" ? finish() : Promise.resolve(state.session)),
    snapshot: () => ({ ...state }),
    get encounterId() { return encounterId; },
    get sessionId() { return state.session?.sessionId || ""; },
    isRecording: () => ["starting", "recording", "paused"].includes(state.phase),
    isBusy: () => ["starting", "recording", "paused", "uploading", "cancelling"].includes(state.phase)
  };
}
