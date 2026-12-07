// 録音を「話の切れ目（無音）」で区切る決まり（2026-12 オーナー判断）。入力の大きさ（0〜1）と時刻を順に入れる純粋な状態機械。
// - 区切りの長さが 30 秒を超えたら、次の 0.7 秒以上の無音で区切る（区切りの間は無音に落ちるので言葉は欠けない）。
//   （15〜20 秒の区切りでは、要の語の聞き取り・話者の番号・区切りの頭の発言が落ち、1 回ごとの指示文の分だけ費用も増えたため 30 秒にした）
// - 無音が来なくても 45 秒で区切る。
// - 区切りの中にまだ話し声が無い（ずっと静か）ときは無音では区切らない（静かな間の空の区切りを作らない。45 秒では区切る）。
// - 時刻は録った時間（一時停止の間は進まない）で入れる。再開したら resume() で無音の数え直しをする。

export const SEGMENT_MIN_MS = 30_000;
export const SEGMENT_SILENCE_MS = 700;
export const SEGMENT_MAX_MS = 45_000;
// 無音とみなす大きさ（levelFromTimeDomain の値）。マイクの雑音抑制のあとの静かな部屋は 0.01〜0.03、話し声は 0.1 以上
export const SEGMENT_SILENCE_LEVEL = 0.05;

export function createSegmenter({ minMs = SEGMENT_MIN_MS, silenceMs = SEGMENT_SILENCE_MS, maxMs = SEGMENT_MAX_MS, threshold = SEGMENT_SILENCE_LEVEL } = {}) {
  let segmentStart = null;
  let quietSince = null;
  let hadSpeech = false;
  let last = 0;
  return {
    // 録音の始まり（区切りの始まり）
    start(at = 0) {
      segmentStart = at;
      quietSince = null;
      hadSpeech = false;
      last = at;
    },
    // 大きさを 1 つ入れる。戻り値 { cut: false | "silence" | "max", pauseMs（いまの無音の長さ）, segmentMs（区切りの長さ）}
    update(level, at) {
      if (segmentStart === null) this.start(at);
      last = at;
      if (Number(level) >= threshold) {
        hadSpeech = true;
        quietSince = null;
      } else if (quietSince === null) {
        quietSince = at;
      }
      const segmentMs = at - segmentStart;
      const pauseMs = quietSince === null ? 0 : at - quietSince;
      let cut = false;
      if (segmentMs >= maxMs) cut = "max";
      else if (segmentMs >= minMs && hadSpeech && pauseMs >= silenceMs) cut = "silence";
      return { cut, pauseMs, segmentMs };
    },
    // 区切った: 新しい区切りを始める。無音の長さはそのまま数え続ける（話の間の長さに使う）
    cut(at = last) {
      segmentStart = at;
      hadSpeech = false;
    },
    // 一時停止から戻った: 無音を数え直す（止めている間は数えない）
    resume() {
      quietSince = null;
    },
    snapshot: () => ({ segmentStart, quietSince, hadSpeech })
  };
}

// 区切りの音声を、作った順（seq）に並べて渡す。MediaRecorder の stop の知らせは前後することがあるので、
// 先に届いた後ろの区切りは前の区切りを待つ。空の区切り（大きさ 0）は番号を使わずに飛ばす。
// onSegment(index, blob): index は 0 からの通し番号（サーバーのチャンク番号）
export function createSegmentSequencer(onSegment) {
  const waiting = new Map();
  let nextSeq = 0;
  let nextIndex = 0;
  return {
    put(seq, blob) {
      waiting.set(seq, blob || null);
      while (waiting.has(nextSeq)) {
        const item = waiting.get(nextSeq);
        waiting.delete(nextSeq);
        nextSeq += 1;
        if (item && item.size) {
          onSegment(nextIndex, item);
          nextIndex += 1;
        }
      }
    },
    count: () => nextIndex,
    waiting: () => waiting.size
  };
}
