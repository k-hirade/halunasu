import { strict as assert } from "node:assert";
import test from "node:test";
import { createSegmenter, createSegmentSequencer, SEGMENT_MAX_MS, SEGMENT_MIN_MS, SEGMENT_SILENCE_MS } from "../lib/voice-segmenter.js";
import * as rolling from "../lib/voice-rolling.js";
import { createRollingQueue, isRetryableError, mergeTranscriptLines } from "../lib/voice-rolling.js";
import { createVoiceRecorder } from "../lib/voice-recorder.js";

const noSleep = async () => {};

// 大きさの列を 100ms ごとに入れ、区切った時刻を返す
function feed(segmenter, samples, from = 0) {
  const cuts = [];
  let at = from;
  for (const level of samples) {
    const step = segmenter.update(level, at);
    if (step.cut) {
      cuts.push([at, step.cut]);
      segmenter.cut(at);
    }
    at += 100;
  }
  return { cuts, at };
}
const repeat = (level, ms) => Array(Math.round(ms / 100)).fill(level);

test("区切り: 30 秒を超えてから 0.7 秒の無音で区切る。30 秒より前の無音では区切らない", () => {
  assert.deepEqual([SEGMENT_MIN_MS, SEGMENT_SILENCE_MS, SEGMENT_MAX_MS], [30_000, 700, 45_000]);
  const segmenter = createSegmenter();
  segmenter.start(0);
  // 10 秒話して 2 秒黙る → 8 秒話して 1 秒黙る（どちらも 30 秒前なので区切らない）→ 12 秒話す → 0.7 秒黙る
  const { cuts } = feed(segmenter, [...repeat(0.3, 10_000), ...repeat(0, 2000), ...repeat(0.3, 8000), ...repeat(0, 1000), ...repeat(0.3, 12_000), ...repeat(0.01, 1000)]);
  assert.equal(cuts.length, 1);
  const [at, reason] = cuts[0];
  assert.equal(reason, "silence");
  assert.ok(at >= 33_000 + 700 && at <= 33_000 + 800, `cut in the silence after 30 s (${at})`);
});

test("区切り: 30 秒ちょうどに続いている無音でも 0.7 秒たてば区切る（30 秒の前から黙っていても良い）", () => {
  const segmenter = createSegmenter();
  segmenter.start(0);
  const { cuts } = feed(segmenter, [...repeat(0.3, 29_500), ...repeat(0, 2000)]);
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0][1], "silence");
  assert.ok(cuts[0][0] >= 30_000 && cuts[0][0] <= 30_300, `cut right after 30 s (${cuts[0][0]})`);
});

test("区切り: 無音が来なければ 45 秒で区切る。話し声の無い区切りは無音では区切らない", () => {
  const segmenter = createSegmenter();
  segmenter.start(0);
  const talk = feed(segmenter, repeat(0.4, 50_000));
  assert.deepEqual(talk.cuts, [[45_000, "max"]]);
  const quiet = createSegmenter();
  quiet.start(0);
  const silent = feed(quiet, repeat(0, 50_000));
  assert.deepEqual(silent.cuts, [[45_000, "max"]], "a silent stretch is cut only at 45 s");
});

test("区切り: 話の間（pauseMs）は区切ったあとも数え続け、再開で数え直す", () => {
  const segmenter = createSegmenter();
  segmenter.start(0);
  feed(segmenter, repeat(0.3, 31_000));
  let step;
  for (let at = 31_000; at <= 32_600; at += 100) {
    step = segmenter.update(0, at);
    if (step.cut) segmenter.cut(at);
  }
  assert.equal(step.pauseMs, 1600);
  assert.equal(step.cut, false);
  segmenter.resume();
  assert.equal(segmenter.update(0, 32_700).pauseMs, 0, "resume starts counting the pause again");
});

test("区切りの並び: stop の知らせが前後しても作った順に番号を振り、空の区切りは飛ばす", () => {
  const out = [];
  const sequencer = createSegmentSequencer((index, blob) => out.push([index, blob.tag]));
  sequencer.put(1, { size: 3, tag: "b" });
  assert.deepEqual(out, [], "waits for segment 0");
  sequencer.put(0, { size: 3, tag: "a" });
  sequencer.put(2, { size: 0, tag: "empty" });
  sequencer.put(3, null);
  sequencer.put(4, { size: 5, tag: "c" });
  assert.deepEqual(out, [[0, "a"], [1, "b"], [2, "c"]]);
  assert.equal(sequencer.count(), 3);
  assert.equal(sequencer.waiting(), 0);
});

test("録音中の下書きの合図は無い（下書きは finish で 1 回だけ）", () => {
  assert.equal(rolling.shouldRequestDraft, undefined);
  assert.equal(rolling.DRAFT_PAUSE_MS, undefined);
  assert.equal(rolling.DRAFT_INTERVAL_MS, undefined);
});

test("頼みごとの順番待ち: 1 つずつ。429・5xx・通信切れはやり直し、ほかの誤りはやり直さない。drop で並びを捨てる", async () => {
  const waits = [];
  const errors = [];
  const queue = createRollingQueue({ sleep: async (ms) => waits.push(ms), onError: (kind, error) => errors.push([kind, error.status]) });
  const order = [];
  let busy = 0;
  let attempts = 0;
  const first = queue.add("transcribe", async () => {
    busy += 1;
    assert.equal(busy, 1, "serial");
    attempts += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    busy -= 1;
    if (attempts < 3) throw Object.assign(new Error("busy"), { status: attempts === 1 ? 429 : 503 });
    order.push("t0");
  });
  queue.add("draft", async () => { busy += 1; assert.equal(busy, 1); order.push("d"); busy -= 1; });
  assert.equal(queue.has("draft"), true);
  queue.add("transcribe", async () => { throw Object.assign(new Error("gone"), { status: 409 }); });
  await first;
  await queue.idle();
  assert.deepEqual(order, ["t0", "d"]);
  assert.deepEqual(waits, [1000, 2000]);
  assert.deepEqual(errors, [["transcribe", 409]]);
  assert.equal(queue.has("draft"), false);
  // drop: まだ始めていないものは動かさない
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ran = [];
  queue.add("transcribe", async () => { await gate; ran.push("running"); });
  queue.add("draft", async () => ran.push("queued"));
  await new Promise((resolve) => setTimeout(resolve, 5));
  queue.drop();
  release();
  await queue.idle();
  assert.deepEqual(ran, ["running"]);
  assert.equal(isRetryableError({ status: 500 }), true);
  assert.equal(isRetryableError(new TypeError("Failed to fetch")), true);
  assert.equal(isRetryableError({ status: 400 }), false);
  // 下書きの回数の上限（429 voice_draft_limit）はやり直さない
  assert.equal(isRetryableError({ status: 429, code: "voice_draft_limit" }), false);
  assert.equal(isRetryableError({ status: 429, details: { code: "voice_draft_limit" } }), false);
  assert.equal(isRetryableError({ status: 429 }), true);
});

test("文字起こしの行: i で重ねず、区切り → 行の順", () => {
  const merged = mergeTranscriptLines(
    [{ i: 0, segment: 0, text: "a" }, { i: 2, segment: 1, text: "c" }],
    [{ i: 1, segment: 0, text: "b" }, { i: 2, segment: 1, text: "c2" }, { text: "bad" }]
  );
  assert.deepEqual(merged.map((line) => line.text), ["a", "b", "c2"]);
});

// 区切りの録音（MediaRecorder を区切りごとに作り直す）の偽物。大きさは level で変える
function fakeSegmentEnv() {
  const recorders = [];
  const audio = { level: 0 };
  class FakeRecorder {
    static isTypeSupported(type) { return type.startsWith("audio/webm"); }
    constructor(stream, options) {
      this.options = options;
      this.state = "inactive";
      this.listeners = {};
      this.n = recorders.length;
      recorders.push(this);
    }
    addEventListener(name, listener) { (this.listeners[name] ||= []).push(listener); }
    emit(name, event = {}) { for (const listener of this.listeners[name] || []) listener(event); }
    start(timeslice) { this.timeslice = timeslice; this.state = "recording"; }
    pause() { this.state = "paused"; }
    resume() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.emit("dataavailable", { data: { size: 4, tag: `seg${this.n}` } });
      this.emit("stop");
    }
  }
  class FakeAudioContext {
    createAnalyser() {
      return { fftSize: 0, getByteTimeDomainData: (buffer) => { for (let index = 0; index < buffer.length; index += 1) buffer[index] = index % 2 ? 128 + audio.level * 100 : 128 - audio.level * 100; } };
    }
    createMediaStreamSource() { return { connect() {} }; }
    close() { return Promise.resolve(); }
  }
  return {
    recorders,
    audio,
    env: {
      MediaRecorder: FakeRecorder,
      AudioContext: FakeAudioContext,
      navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } }
    }
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 130));

test("区切りの録音: 無音で区切って送り、区切りごとに文字起こし、録音中は下書きを頼まず、完了で finish（カルテの中身を添える）", async () => {
  const calls = [];
  const puts = [];
  let draftRequests = 0;
  const api = async (path, options = {}) => {
    calls.push([options.method || "GET", path, options.body]);
    if (path.endsWith("/voice-sessions") && options.method === "POST") return { session: { sessionId: "vs", status: "recording", segmented: true } };
    if (path.endsWith("/chunks")) return { uploadUrl: `u${options.body.index}`, method: "PUT", headers: {} };
    const transcribe = /segments\/(\d+)\/transcribe$/u.exec(path);
    if (transcribe) {
      const segment = Number(transcribe[1]);
      return { lines: [{ i: segment * 2, segment, speaker: "1", text: "a" }, { i: segment * 2 + 1, segment, speaker: "2", text: "b" }], session: { sessionId: "vs" } };
    }
    if (path.endsWith("/draft")) { draftRequests += 1; return { session: { sessionId: "vs", status: "recording", draftRevision: draftRequests, draftBasedOn: 2 } }; }
    if (path.endsWith("/finish")) return { session: { sessionId: "vs", status: "ready" } };
    throw new Error(`unexpected ${path}`);
  };
  let clock = 0;
  const { env, recorders, audio } = fakeSegmentEnv();
  const context = { fields: {}, exam: { iop: { R: "22", L: "16" } } };
  const recorder = createVoiceRecorder({ api, transfer: async (url, options) => puts.push([url, options.body.tag]), encounterId: "e", env, now: () => clock, sleep: noSleep, getContext: () => context });
  await recorder.start();
  assert.equal(recorder.snapshot().segmented, true);
  assert.equal(recorders[0].timeslice, undefined, "one file per segment (no timeslice)");
  // 20 秒話して 2 秒黙る（30 秒前なので区切らない）
  audio.level = 0.5;
  clock = 10_000;
  await tick();
  clock = 20_000;
  await tick();
  audio.level = 0;
  clock = 20_100;
  await tick();
  clock = 22_000;
  await tick();
  assert.equal(recorders.length, 1, "no cut before 30 s");
  // 31 秒まで話す → 黙る（0.7 秒で区切る）
  audio.level = 0.5;
  clock = 31_000;
  await tick();
  audio.level = 0;
  clock = 31_100;
  await tick();
  clock = 31_900;
  await tick();
  assert.equal(recorders.length, 2, "a new MediaRecorder starts at the cut");
  assert.equal(recorders[0].state, "inactive");
  assert.equal(recorders[1].state, "recording");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(puts, [["u0", "seg0"]]);
  assert.equal(recorder.snapshot().lineCount, 2, "segment 0 is transcribed while recording");
  const transcribeCall = calls.find(([, path]) => path.endsWith("/segments/0/transcribe"));
  assert.deepEqual(transcribeCall[2], { context });
  // 話の間が長くても、一時停止しても、録音中は下書きを頼まない
  clock = 34_000;
  await tick();
  recorder.pause();
  await tick();
  await tick();
  recorder.resume();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(draftRequests, 0, "no draft while recording");
  // 完了: 最後の区切りを送り、finish（区切りの数・カルテの中身）
  clock = 40_000;
  const session = await recorder.stop();
  assert.equal(session.status, "ready");
  assert.deepEqual(puts, [["u0", "seg0"], ["u1", "seg1"]]);
  assert.equal(calls.filter(([, path]) => path.includes("/segments/1/")).length, 0, "the last segment is left to finish");
  // stopToFinishMs は［完了］から finish を送るまでの実時間（記録だけ）
  const [finishMethod, finishPath, { stopToFinishMs, ...finishBody }] = calls.at(-1);
  assert.ok(Number.isInteger(stopToFinishMs) && stopToFinishMs >= 0);
  assert.deepEqual([finishMethod, finishPath, finishBody], ["POST", "/v1/eye/voice-sessions/vs/finish", { chunkCount: 2, durationSec: 40, doChart: false, context }]);
  assert.equal(draftRequests, 0, "the draft is made once by finish, not by the web");
});

test("区切りの録音: 区切りの文字起こしの受け口が無い（404）ときは録音しながらの文字起こしをやめ、finish に任せる", async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push(path);
    if (path.endsWith("/voice-sessions")) return { session: { sessionId: "v4", segmented: true } };
    if (path.endsWith("/chunks")) return { uploadUrl: "u" };
    if (path.includes("/segments/")) throw Object.assign(new Error("not found"), { status: 404 });
    if (path.endsWith("/finish")) return { session: { sessionId: "v4", status: "ready" } };
    throw new Error(`unexpected ${path}`);
  };
  let clock = 0;
  const { env, audio } = fakeSegmentEnv();
  const recorder = createVoiceRecorder({ api, transfer: async () => {}, encounterId: "e", env, now: () => clock, sleep: noSleep });
  await recorder.start();
  audio.level = 0.5;
  clock = 45_000;
  await tick();
  clock = 90_000;
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  clock = 91_000;
  await recorder.stop();
  assert.equal(calls.filter((path) => path.includes("/segments/")).length, 1, "stops asking after a 404");
  assert.equal(recorder.snapshot().phase, "done");
});

test("区切りの録音: 中止は並んだ文字起こしを捨て、discarded にする", async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push([options.method || "GET", path]);
    if (path.endsWith("/voice-sessions")) return { session: { sessionId: "v5", segmented: true } };
    if (options.method === "PATCH") return { session: { sessionId: "v5", status: "discarded" } };
    return { uploadUrl: "u" };
  };
  const { env, recorders } = fakeSegmentEnv();
  const recorder = createVoiceRecorder({ api, transfer: async () => {}, encounterId: "e", env, sleep: noSleep });
  await recorder.start();
  const session = await recorder.cancel();
  assert.equal(session.status, "discarded");
  assert.equal(recorders[0].state, "inactive");
  assert.equal(calls.some(([, path]) => path.endsWith("/chunks") || path.endsWith("/finish") || path.includes("/segments/")), false);
});
