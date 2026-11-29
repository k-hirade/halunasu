import { strict as assert } from "node:assert";
import test from "node:test";
import {
  backoffDelay, chooseMimeType, chunkContentType, chunkExtension, createChunkUploader, createVoiceRecorder, describeStartError, elapsedSeconds,
  formatElapsed, isConsentRequired, isGatewayError, levelFromTimeDomain, MAX_RECORDING_SEC, TIMESLICE_MS, withRetry, withTimeout
} from "../lib/voice-recorder.js";
import { guardedLinkTarget, interceptNavigation, isNavigationGuarded, setNavigationGuard } from "../lib/voice-guard.js";

const noSleep = async () => {};

test("形式: webm(opus) を優先し、使えなければ mp4。どちらも無ければ空", () => {
  assert.equal(chooseMimeType((type) => type.startsWith("audio/webm")), "audio/webm;codecs=opus");
  assert.equal(chooseMimeType((type) => type === "audio/mp4"), "audio/mp4");
  assert.equal(chooseMimeType(() => false), "");
  assert.equal(chooseMimeType(undefined), "");
  assert.equal(chooseMimeType(() => { throw new Error("x"); }), "");
  assert.equal(chunkContentType("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(chunkContentType("audio/mp4"), "audio/mp4");
  assert.equal(chunkExtension("audio/webm;codecs=opus"), "webm");
  assert.equal(chunkExtension("audio/mp4"), "mp4");
  assert.equal(TIMESLICE_MS, 30_000);
  assert.equal(MAX_RECORDING_SEC, 1200);
});

test("待ち時間・経過時間・入力の大きさ", () => {
  assert.deepEqual([0, 1, 2].map((attempt) => backoffDelay(attempt)), [1000, 2000, 4000]);
  assert.equal(formatElapsed(192), "03:12");
  assert.equal(formatElapsed(0), "00:00");
  assert.equal(formatElapsed(1200), "20:00");
  assert.equal(formatElapsed(-3), "00:00");
  assert.equal(elapsedSeconds({ accumulatedMs: 5000, startedAt: 1000 }, 3000), 7);
  assert.equal(elapsedSeconds({ accumulatedMs: 5000, startedAt: null }, 3000), 5);
  assert.equal(levelFromTimeDomain(new Uint8Array([128, 128, 128])), 0);
  assert.ok(levelFromTimeDomain(new Uint8Array([160, 96, 160, 96])) > 0.9);
  assert.equal(levelFromTimeDomain(new Uint8Array([255, 0])), 1);
  assert.equal(levelFromTimeDomain(null), 0);
});

test("withRetry: 3 回までやり直し、待ち時間は 1・2・4 秒", async () => {
  const waits = [];
  let calls = 0;
  const value = await withRetry(async () => { calls += 1; if (calls < 3) throw new Error("net"); return "ok"; }, { sleep: async (ms) => waits.push(ms) });
  assert.equal(value, "ok");
  assert.deepEqual(waits, [1000, 2000]);
  waits.length = 0;
  await assert.rejects(withRetry(async () => { throw new Error("down"); }, { sleep: async (ms) => waits.push(ms) }), /down/u);
  assert.deepEqual(waits, [1000, 2000, 4000], "4 attempts in total");
});

test("塊のアップロード: 毎回新しい URL で送り、送れなかった塊は flush でもう一度送る", async () => {
  const requested = [];
  const sent = [];
  let failIndex1 = 5; // 1 番の塊は最初の 5 回（=1 回目の 4 試行＋flush の 1 試行目）失敗する
  const uploader = createChunkUploader({
    sleep: noSleep,
    requestUrl: async (index) => { requested.push(index); return { uploadUrl: `u${requested.length}`, method: "PUT", headers: {} }; },
    put: async (grant, blob) => {
      if (blob === "b1" && failIndex1 > 0) { failIndex1 -= 1; throw new Error("net"); }
      sent.push([grant.uploadUrl, blob]);
    }
  });
  uploader.add(0, "b0");
  uploader.add(1, "b1");
  await uploader.add(2, "b2");
  assert.equal(uploader.pendingCount(), 1, "chunk 1 is kept after 4 failed attempts");
  assert.equal(uploader.uploadedCount(), 2);
  const result = await uploader.flush();
  assert.deepEqual(result, { ok: true, missing: [] });
  assert.deepEqual(sent.map(([, blob]) => blob), ["b0", "b2", "b1"]);
  assert.equal(new Set(sent.map(([url]) => url)).size, 3, "a fresh signed URL per attempt");
  assert.deepEqual(requested, [0, 1, 1, 1, 1, 2, 1, 1]);
});

test("塊のアップロード: flush でも送れなければ missing を返す", async () => {
  const uploader = createChunkUploader({ sleep: noSleep, requestUrl: async () => ({ uploadUrl: "u" }), put: async () => { throw new Error("offline"); } });
  await uploader.add(0, "b0");
  assert.deepEqual(await uploader.flush(), { ok: false, missing: [0] });
});

test("始められない理由の文・同意が必要の判定", () => {
  assert.match(describeStartError({ name: "NotAllowedError" }), /マイクを許可/u);
  assert.match(describeStartError({ name: "NotFoundError" }), /見つかりません/u);
  assert.match(describeStartError({ status: 429, code: "voice_monthly_cap" }), /上限/u);
  assert.match(describeStartError({ code: "voice_unsupported" }), /録音できません/u);
  assert.equal(isConsentRequired({ code: "voice_consent_required" }), true);
  assert.equal(isConsentRequired({ details: { code: "voice_consent_required" } }), true);
  assert.equal(isConsentRequired({ code: "conflict" }), false);
});

// ブラウザの部品の代わり（MediaRecorder・getUserMedia）
function fakeEnv({ supported = true } = {}) {
  const tracks = [];
  class FakeRecorder {
    static isTypeSupported(type) { return supported && type.startsWith("audio/webm"); }
    constructor(stream, options) {
      this.options = options;
      this.state = "inactive";
      this.listeners = {};
      FakeRecorder.last = this;
    }
    addEventListener(name, listener) { (this.listeners[name] ||= []).push(listener); }
    emit(name, event = {}) { for (const listener of this.listeners[name] || []) listener(event); }
    start(timeslice) { this.timeslice = timeslice; this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.emit("dataavailable", { data: { size: 3, tag: "last" } });
      this.emit("stop");
    }
  }
  return {
    FakeRecorder,
    tracks,
    env: {
      MediaRecorder: FakeRecorder,
      navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => tracks.push("stopped") }] }) } }
    }
  };
}

test("録音: 始める → 30 秒ごとの塊を送る → 止める → 残りを送って finish（塊の数・秒数）", async () => {
  const calls = [];
  const puts = [];
  const api = async (path, options = {}) => {
    calls.push([options.method || "GET", path, options.body]);
    if (path.endsWith("/voice-sessions") && options.method === "POST") return { session: { sessionId: "vs1", status: "recording" } };
    if (path.endsWith("/chunks")) return { uploadUrl: `https://storage.example/${options.body.index}`, method: "PUT", headers: { "content-type": options.body.contentType } };
    if (path.endsWith("/finish")) return { session: { sessionId: "vs1", status: "ready" } };
    throw new Error(`unexpected ${path}`);
  };
  const transfer = async (url, options) => { puts.push([url, options.method, options.headers["content-type"], options.body.tag]); };
  let clock = 1_000;
  const { env, FakeRecorder, tracks } = fakeEnv();
  const states = [];
  const recorder = createVoiceRecorder({ api, transfer, encounterId: "enc1", env, now: () => clock, sleep: noSleep, onChange: (state) => states.push(state.phase) });
  await recorder.start();
  assert.equal(FakeRecorder.last.timeslice, 30_000);
  assert.equal(FakeRecorder.last.options.mimeType, "audio/webm;codecs=opus");
  assert.equal(FakeRecorder.last.options.audioBitsPerSecond, 32_000, "keeps 20 minutes well under the 14MB server cap");
  assert.deepEqual(calls[0], ["POST", "/v1/eye/encounters/enc1/voice-sessions", { mimeType: "audio/webm;codecs=opus" }]);
  FakeRecorder.last.emit("dataavailable", { data: { size: 10, tag: "c0" } });
  FakeRecorder.last.emit("dataavailable", { data: { size: 0, tag: "empty" } });
  FakeRecorder.last.emit("dataavailable", { data: { size: 10, tag: "c1" } });
  clock += 65_400;
  const session = await recorder.stop();
  assert.equal(session.status, "ready");
  assert.deepEqual(puts, [
    ["https://storage.example/0", "PUT", "audio/webm", "c0"],
    ["https://storage.example/1", "PUT", "audio/webm", "c1"],
    ["https://storage.example/2", "PUT", "audio/webm", "last"]
  ]);
  assert.deepEqual(calls.at(-1), ["POST", "/v1/eye/voice-sessions/vs1/finish", { chunkCount: 3, durationSec: 65 }]);
  assert.deepEqual(tracks, ["stopped"], "the microphone is released");
  assert.deepEqual([...new Set(states)], ["starting", "recording", "uploading", "transcribing", "done"]);
  assert.equal(recorder.snapshot().phase, "done");
  // 2 回目の stop は何もしない
  assert.equal((await recorder.stop()).status, "ready");
});

test("録音: 送れない塊があれば finish を呼ばず error。retryFinish で再送して finish", async () => {
  let online = false;
  const finishes = [];
  const api = async (path, options = {}) => {
    if (path.endsWith("/voice-sessions")) return { session: { sessionId: "vs2", status: "recording" } };
    if (path.endsWith("/chunks")) return { uploadUrl: "u", method: "PUT", headers: {} };
    if (path.endsWith("/finish")) { finishes.push(options.body); return { session: { sessionId: "vs2", status: "ready" } }; }
    return {};
  };
  const transfer = async () => { if (!online) throw new Error("offline"); };
  const { env } = fakeEnv();
  const recorder = createVoiceRecorder({ api, transfer, encounterId: "enc2", env, sleep: noSleep });
  await recorder.start();
  await recorder.stop();
  assert.equal(recorder.snapshot().phase, "error");
  assert.match(recorder.snapshot().error, /送れなかった音声/u);
  assert.deepEqual(finishes, []);
  online = true;
  const session = await recorder.retryFinish();
  assert.equal(session.status, "ready");
  assert.equal(finishes.length, 1);
});

test("録音: 20 分で自動で止まる", async () => {
  const api = async (path) => (path.endsWith("/voice-sessions") ? { session: { sessionId: "vs3" } } : path.endsWith("/chunks") ? { uploadUrl: "u" } : { session: { sessionId: "vs3", status: "ready" } });
  let clock = 0;
  const { env } = fakeEnv();
  const recorder = createVoiceRecorder({ api, transfer: async () => {}, encounterId: "enc3", env, now: () => clock, sleep: noSleep });
  await recorder.start();
  clock = MAX_RECORDING_SEC * 1000;
  await new Promise((resolve) => setTimeout(resolve, 150));
  await recorder.stop();
  assert.equal(recorder.snapshot().autoStopped, true);
  assert.equal(recorder.snapshot().phase, "done");
});

test("録音: 使えないブラウザ・セッションを作れないときはマイクを放して idle に戻る", async () => {
  const unsupported = createVoiceRecorder({ api: async () => ({}), transfer: async () => {}, encounterId: "e", env: fakeEnv({ supported: false }).env });
  await assert.rejects(unsupported.start(), (error) => error.code === "voice_unsupported");
  assert.equal(unsupported.snapshot().phase, "idle");
  const { env, tracks } = fakeEnv();
  const consent = Object.assign(new Error("同意が必要です"), { status: 409, code: "voice_consent_required" });
  const recorder = createVoiceRecorder({ api: async () => { throw consent; }, transfer: async () => {}, encounterId: "e", env });
  await assert.rejects(recorder.start(), (error) => isConsentRequired(error));
  assert.deepEqual(tracks, ["stopped"]);
  assert.equal(recorder.snapshot().phase, "idle");
});

test("見張り: 受け手があるときだけ移動を止める。リンクの行き先", () => {
  assert.equal(interceptNavigation("/", () => {}), false);
  const seen = [];
  const release = setNavigationGuard((href, proceed) => seen.push([href, typeof proceed]));
  assert.equal(isNavigationGuarded(), true);
  assert.equal(interceptNavigation("/patients/p1", () => {}), true);
  assert.deepEqual(seen, [["/patients/p1", "function"]]);
  const other = setNavigationGuard(() => {});
  release();
  assert.equal(isNavigationGuarded(), true, "releasing a replaced guard keeps the new one");
  other();
  assert.equal(isNavigationGuarded(), false);

  const location = { href: "http://app.test/encounters/e1", origin: "http://app.test", pathname: "/encounters/e1" };
  const link = (href, extra = {}) => ({ getAttribute: () => href, target: extra.target || "", hasAttribute: (name) => Boolean(extra[name]) });
  const click = (anchor, extra = {}) => ({ button: 0, defaultPrevented: false, target: { closest: () => anchor }, ...extra });
  assert.equal(guardedLinkTarget(click(link("/patients/p1?x=1")), location), "/patients/p1?x=1");
  assert.equal(guardedLinkTarget(click(link("/encounters/e1#top")), location), "", "same page");
  assert.equal(guardedLinkTarget(click(link("https://other.test/")), location), "", "other site");
  assert.equal(guardedLinkTarget(click(link("/x", { target: "_blank" })), location), "");
  assert.equal(guardedLinkTarget(click(link("/x", { download: true })), location), "");
  assert.equal(guardedLinkTarget(click(link("/x"), { metaKey: true }), location), "");
  assert.equal(guardedLinkTarget(click(null), location), "");
});

test("録音: finish が voice_chunks_missing なら、その塊だけ送り直してもう一度 finish", async () => {
  const puts = [];
  let finishes = 0;
  const api = async (path, options = {}) => {
    if (path.endsWith("/voice-sessions")) return { session: { sessionId: "vs4" } };
    if (path.endsWith("/chunks")) return { uploadUrl: `u${options.body.index}`, method: "PUT", headers: { "content-type": "audio/webm" } };
    if (path.endsWith("/finish")) {
      finishes += 1;
      if (finishes === 1) throw Object.assign(new Error("missing"), { status: 409, code: "voice_chunks_missing", details: { missing: [0] } });
      return { session: { sessionId: "vs4", status: "ready" } };
    }
    return {};
  };
  const { env, FakeRecorder } = fakeEnv();
  const recorder = createVoiceRecorder({ api, transfer: async (url, options) => puts.push([url, options.body.tag]), encounterId: "e4", env, sleep: noSleep });
  await recorder.start();
  FakeRecorder.last.emit("dataavailable", { data: { size: 5, tag: "c0" } });
  const session = await recorder.stop();
  assert.equal(session.status, "ready");
  assert.equal(finishes, 2);
  assert.deepEqual(puts, [["u0", "c0"], ["u1", "last"], ["u0", "c0"]]);
});

test("録音: finish の通信切れ（504・切断）は gateway として error にする（画面が一覧を読み直す）", async () => {
  const api = async (path) => {
    if (path.endsWith("/voice-sessions")) return { session: { sessionId: "vs5" } };
    if (path.endsWith("/chunks")) return { uploadUrl: "u" };
    throw Object.assign(new Error("Gateway Timeout"), { status: 504 });
  };
  const { env } = fakeEnv();
  const recorder = createVoiceRecorder({ api, transfer: async () => {}, encounterId: "e5", env, sleep: noSleep });
  await recorder.start();
  await recorder.stop();
  assert.equal(recorder.snapshot().phase, "error");
  assert.equal(recorder.snapshot().gateway, true);
  assert.equal(isGatewayError({ status: 502 }), true);
  assert.equal(isGatewayError(new TypeError("Failed to fetch")), true);
  assert.equal(isGatewayError({ status: 409 }), false);
  assert.match(describeStartError({ status: 409, code: "encounter_finalized" }), /確定済み/u);
  assert.match(describeStartError({ status: 503, code: "voice_disabled" }), /使えません/u);
  assert.match(describeStartError({ status: 400, code: "voice_too_long" }), /20分/u);
});


test("マイクの許可が返らないときは時間切れにし、遅れて届いたマイクは止める", async () => {
  let stopped = 0;
  let deliver;
  const late = new Promise((resolve) => { deliver = resolve; });
  await assert.rejects(withTimeout(late, 20, (stream) => stream.getTracks().forEach((track) => track.stop())), (error) => error.code === "voice_mic_timeout");
  deliver({ getTracks: () => [{ stop: () => { stopped += 1; } }] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(stopped, 1);
  assert.match(describeStartError({ code: "voice_mic_timeout" }), /マイクの準備ができませんでした/u);
  assert.equal(await withTimeout(Promise.resolve("ok"), 20), "ok");
});
