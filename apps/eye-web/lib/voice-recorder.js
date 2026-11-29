// 診察の録音（MediaRecorder）。30 秒ごとの塊をすぐ署名付き URL でアップロードし、止めたら文字起こし・下書きを頼む。
// 決まり（2026-11 オーナー判断）
// - 形式は audio/webm;codecs=opus（使えなければ audio/mp4）。塊は 30 秒（timeslice）。1 回の録音は 20 分で自動で止める。
// - 塊のアップロードは失敗したら 3 回まで待ち時間を延ばしてやり直す（1・2・4 秒）。それでも送れない塊は覚えておき、
//   finish の前にもう一度送る。送れないまま finish は呼ばない（途中の欠けた音声で文字起こししない）。
// - 録音は始めたカルテ（encounterId・sessionId）に結び付く。画面を離れても、止めた録音は同じセッションで finish する。
// DOM・ブラウザの部品（MediaRecorder・getUserMedia・AudioContext）は env で受け取り、それ以外は純粋な関数にしてテストする。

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

// 塊のアップロードの順番待ち。1 つずつ順に送り、送れなかった塊は pending に残す。
// requestUrl(index) → { uploadUrl, method, headers }（毎回新しい URL。開発用のメモリ保管は 1 回きりのトークン）
// put(grant, blob) → 失敗なら throw
export function createChunkUploader({ requestUrl, put, sleep = defaultSleep, retries = UPLOAD_RETRIES, onChange = () => {} }) {
  const pending = new Map();
  // 送った塊も録音が終わるまで持っておく（サーバーが「届いていない」と返したとき送り直す）
  const blobs = new Map();
  const uploaded = new Set();
  let queue = Promise.resolve();
  const sendOne = async (index) => {
    const blob = pending.get(index);
    if (!blob) return;
    try {
      await withRetry(async () => {
        const grant = await requestUrl(index);
        await put(grant, blob);
      }, { retries, sleep });
      pending.delete(index);
      uploaded.add(index);
    } catch {
      // 残しておき、finish の前（flush）にもう一度送る
    }
    onChange();
  };
  return {
    add(index, blob) {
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

// 録音 1 回分。api は useEyeApi の関数、transfer は useEyeFileTransfer の関数。
// 状態 phase: idle → starting → recording → uploading → transcribing → done（session に結果）| error（error に理由。retryFinish でやり直せる）
export function createVoiceRecorder({ api, transfer, encounterId, onChange = () => {}, env = globalThis, now = () => Date.now(), sleep = defaultSleep }) {
  const state = { phase: "idle", elapsedSec: 0, level: 0, session: null, error: "", autoStopped: false, pending: 0 };
  let stream = null;
  let recorder = null;
  let audio = null;
  let timer = null;
  let clock = { accumulatedMs: 0, startedAt: null };
  let nextIndex = 0;
  let stopping = null;
  let mimeType = "";
  const emit = () => onChange({ ...state });
  const set = (patch) => {
    Object.assign(state, patch);
    emit();
  };
  const uploader = createChunkUploader({
    sleep,
    requestUrl: async (index) => api(`/v1/eye/voice-sessions/${state.session.sessionId}/chunks`, { method: "POST", body: { index, contentType: chunkContentType(mimeType) } }),
    put: (grant, blob) => transfer(grant.uploadUrl, { method: grant.method || "PUT", headers: grant.headers || { "content-type": chunkContentType(mimeType) }, body: blob }),
    onChange: () => set({ pending: uploader.pendingCount() })
  });

  const releaseDevices = () => {
    if (timer) clearInterval(timer);
    timer = null;
    for (const track of stream?.getTracks?.() || []) track.stop();
    stream = null;
    audio?.context?.close?.().catch?.(() => {});
    audio = null;
  };

  const tick = () => {
    const elapsedSec = elapsedSeconds(clock, now());
    let level = 0;
    if (audio?.analyser) {
      audio.analyser.getByteTimeDomainData(audio.buffer);
      level = levelFromTimeDomain(audio.buffer);
    }
    set({ elapsedSec, level });
    if (elapsedSec >= MAX_RECORDING_SEC) stop({ auto: true }).catch(() => {});
  };

  async function start() {
    if (state.phase !== "idle") return state.session;
    set({ phase: "starting", error: "" });
    try {
      mimeType = chooseMimeType(env.MediaRecorder?.isTypeSupported?.bind(env.MediaRecorder));
      if (!mimeType || !env.navigator?.mediaDevices?.getUserMedia) throw Object.assign(new Error("unsupported"), { code: "voice_unsupported" });
      // マイクの許可が返ってこないまま止まることがある（許可の窓を閉じたまま・機器の取り合いなど）。10 秒で諦めて理由を出す
      stream = await withTimeout(env.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }), MIC_TIMEOUT_MS, (late) => late?.getTracks?.().forEach((track) => track.stop()));
      const payload = await api(`/v1/eye/encounters/${encounterId}/voice-sessions`, { method: "POST", body: { mimeType } });
      state.session = payload.session;
      recorder = new env.MediaRecorder(stream, { mimeType, audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
      recorder.addEventListener("dataavailable", (event) => {
        if (!event.data || !event.data.size) return;
        uploader.add(nextIndex, event.data);
        nextIndex += 1;
      });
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
      recorder.start(TIMESLICE_MS);
      clock = { accumulatedMs: 0, startedAt: now() };
      timer = setInterval(tick, TICK_MS);
      set({ phase: "recording", elapsedSec: 0 });
      return state.session;
    } catch (error) {
      releaseDevices();
      recorder = null;
      set({ phase: "idle", error: describeStartError(error) });
      throw error;
    }
  }

  // 止めて、残りを送り、文字起こし・下書きを頼む（同じ録音に何度呼んでも 1 回だけ動く）
  function stop({ auto = false } = {}) {
    if (stopping) return stopping;
    if (state.phase !== "recording") return Promise.resolve(state.session);
    stopping = (async () => {
      clock = { accumulatedMs: elapsedSeconds(clock, now()) * 1000, startedAt: null };
      set({ phase: "uploading", autoStopped: auto, elapsedSec: clock.accumulatedMs / 1000, level: 0 });
      if (recorder && recorder.state !== "inactive") {
        await new Promise((resolve) => {
          recorder.addEventListener("stop", resolve, { once: true });
          try {
            recorder.stop();
          } catch {
            resolve();
          }
        });
      }
      releaseDevices();
      return finish();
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
    set({ phase: "transcribing" });
    try {
      const payload = await api(`/v1/eye/voice-sessions/${state.session.sessionId}/finish`, {
        method: "POST",
        body: { chunkCount: nextIndex, durationSec: Math.max(1, Math.round(clock.accumulatedMs / 1000)) }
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
    // 送れなかった塊の再送・finish のやり直し
    retryFinish: () => (state.phase === "error" ? finish() : Promise.resolve(state.session)),
    snapshot: () => ({ ...state }),
    get encounterId() { return encounterId; },
    get sessionId() { return state.session?.sessionId || ""; },
    isRecording: () => state.phase === "recording" || state.phase === "starting",
    isBusy: () => ["starting", "recording", "uploading"].includes(state.phase)
  };
}
