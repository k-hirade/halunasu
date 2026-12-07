// 録音しながらの文字起こし（2026-12 オーナー判断）。DOM を使わない部分。
// - 区切りの音声を送ったら、その区切りの文字起こしを頼む（POST /voice-sessions/:id/segments/:index/transcribe）。
//   頼みごとはセッションごとに 1 つずつ順に送る。429・5xx・通信の切れは待ち時間を延ばしてやり直す。
// - 下書きは録音中には頼まない（2026-12-07 の調整: 費用を抑えるため）。完了したら finish が 1 回だけ作る。
//   POST /voice-sessions/:id/draft はサーバーに残してある（やり直し・手動用）。

export const ROLLING_RETRIES = 3;

// やり直してよい誤りか（混んでいる 429・サーバーの 5xx・通信の切れ（status なし））。
// 下書きの回数の上限（429 voice_draft_limit）・月の上限はやり直さない
export const NO_RETRY_CODES = Object.freeze(["voice_draft_limit", "voice_monthly_cap"]);
export function isRetryableError(error) {
  const status = Number(error?.status || 0);
  const code = String(error?.code || error?.details?.code || "");
  if (NO_RETRY_CODES.includes(code)) return false;
  return !status || status === 429 || status >= 500;
}

// 文字起こしの行を合わせる（i で重ねない）。区切り → 行の順（i の順）に並べる
export function mergeTranscriptLines(current = [], added = []) {
  const byIndex = new Map();
  for (const line of [...current, ...added]) {
    if (!line || !Number.isFinite(Number(line.i))) continue;
    byIndex.set(Number(line.i), line);
  }
  return [...byIndex.values()].sort((a, b) => (Number(a.segment ?? 0) - Number(b.segment ?? 0)) || (Number(a.i) - Number(b.i)));
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 頼みごとの順番待ち（1 つずつ）。add(kind, task) は task(attempt) を順に動かし、やり直せる誤りは 1・2・4 秒待ってやり直す。
// drop() はまだ始めていない頼みごとを捨てる（完了・中止のとき。始めた 1 つは idle() で待てる）
export function createRollingQueue({ sleep = defaultSleep, retries = ROLLING_RETRIES, baseMs = 1000, onError = () => {} } = {}) {
  let queue = Promise.resolve();
  let generation = 0;
  const queued = new Map();
  const run = async (kind, task, mine) => {
    if (mine !== generation) return undefined;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        return await task(attempt);
      } catch (error) {
        if (attempt >= retries || !isRetryableError(error) || mine !== generation) {
          onError(kind, error);
          return undefined;
        }
        await sleep(baseMs * 2 ** attempt);
        if (mine !== generation) return undefined;
      }
    }
    return undefined;
  };
  return {
    add(kind, task) {
      const mine = generation;
      queued.set(kind, (queued.get(kind) || 0) + 1);
      const result = queue.then(() => run(kind, task, mine)).finally(() => queued.set(kind, Math.max(0, (queued.get(kind) || 0) - 1)));
      queue = result.catch(() => {});
      return result;
    },
    // その種類の頼みごとが並んでいる・動いているか
    has: (kind) => (queued.get(kind) || 0) > 0,
    drop() {
      generation += 1;
    },
    idle: () => queue
  };
}
