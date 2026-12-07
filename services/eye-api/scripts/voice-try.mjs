#!/usr/bin/env node
// 音声ファイル 1 本で、本番と同じ経路（東京の Vertex AI の Gemini）の文字起こし → 下書きを試す。
// 使い方:
//   EYE_VOICE_ENGINE=gemini EYE_VOICE_PROJECT=halunasu-eye-stg \
//     node services/eye-api/scripts/voice-try.mjs <audio.webm|audio.mp4|audio.m4a> [--age 70代] [--sex male|female]
//   区切り録音（無音で区間に切り、録音中の書き起こし・下書き → ［完了］を本番と同じ voice.js で流す。ffmpeg が要る）:
//     ... voice-try.mjs <audio> --segmented [--context context.json] [--segments-dir <dir>]
//     context.json は画面が送る文脈と同じ形（{ fields: { plan: { current, previous } }, prescriptions, diagnoses, exam }）。
// 認証は `gcloud auth print-access-token`（ローカルの gcloud のログイン）。患者の情報は渡さない（年代・性別は任意で指定）。
// 実際に AI を呼ぶので費用がかかる。テストからは呼ばない。EYE_VOICE_ENGINE=fake なら AI を呼ばずに流れだけを確かめられる。
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import { createVoiceEngineFromEnv, parseDraft, parseTranscript } from "../src/voice-engine.js";
import { buildDraftRequest, buildTranscriptionRequest, VOICE_PROMPT_VERSION } from "../src/voice-prompts.js";
import { cutAtSilences, replayRolling, yen } from "./voice-rolling-replay.mjs";

const MIME_BY_EXTENSION = { ".webm": "audio/webm", ".weba": "audio/webm", ".mp4": "audio/mp4", ".m4a": "audio/mp4" };

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((arg, index) => !arg.startsWith("--") && !String(args[index - 1] || "").startsWith("--"));
  const option = (name) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? String(args[index + 1] || "") : "";
  };
  if (!file) fail("usage: voice-try.mjs <audio file> [--age 70代] [--sex male|female] [--segmented [--context context.json]]");
  const fake = process.env.EYE_VOICE_ENGINE === "fake";
  if (!fake && (process.env.EYE_VOICE_ENGINE !== "gemini" || !process.env.EYE_VOICE_PROJECT)) fail("set EYE_VOICE_ENGINE=gemini and EYE_VOICE_PROJECT=<project> (or EYE_VOICE_ENGINE=fake for a dry run)");
  const mimeType = MIME_BY_EXTENSION[extname(file).toLowerCase()];
  if (!mimeType) fail(`unsupported file type: ${extname(file)} (webm / mp4 / m4a)`);

  // 東京以外の設定ならここで止まる
  const engine = createVoiceEngineFromEnv(process.env, fake ? {} : { tokenProvider: gcloudTokenProvider() });
  if (args.includes("--segmented")) return segmented(engine, file, option);
  const audio = await readFile(file);
  console.log(`endpoint: ${engine.url}`);
  console.log(`model: ${engine.model} / prompt: ${VOICE_PROMPT_VERSION} / audio: ${mimeType} ${(audio.length / 1024).toFixed(0)} KB`);

  const started = Date.now();
  const transcribed = await engine.generate(buildTranscriptionRequest({ audioBase64: audio.toString("base64"), mimeType }));
  const transcribeMs = Date.now() - started;
  const transcript = parseTranscript(transcribed.text);
  console.log("\n== 文字起こし ==");
  for (const line of transcript) console.log(`[${line.i}] ${line.speaker}: ${line.text}`);

  const sex = option("sex");
  const context = { ageBand: option("age"), sex: sex === "male" ? "男性" : sex === "female" ? "女性" : "", exam: "", diagnoses: [] };
  const draftStarted = Date.now();
  const drafted = await engine.generate(buildDraftRequest({ transcript, speakerRoles: { 1: "doctor", 2: "patient", 3: "family" }, context }));
  const draftMs = Date.now() - draftStarted;
  console.log("\n== 下書き ==");
  console.log(JSON.stringify(parseDraft(drafted.text, transcript.length), null, 2));

  console.log("\n== 使った量 ==");
  console.log(`文字起こし: ${JSON.stringify(transcribed.usage)} ${transcribeMs} ms`);
  console.log(`下書き:     ${JSON.stringify(drafted.usage)} ${draftMs} ms`);
  console.log(`合計:       input ${transcribed.usage.inputTokens + drafted.usage.inputTokens} (audio ${transcribed.usage.audioTokens}) / output ${transcribed.usage.outputTokens + drafted.usage.outputTokens}`);
}

// 区切り録音: 無音で切った区間を、録音中の書き起こし・下書き → ［完了］の順に流す
async function segmented(engine, file, option) {
  const contextFile = option("context");
  const context = contextFile ? JSON.parse(await readFile(contextFile, "utf8")) : null;
  const dir = option("segments-dir") || join(tmpdir(), `voice-try-${basename(file, extname(file))}-${Date.now()}`);
  const segments = cutAtSilences(file, dir);
  console.log(`endpoint: ${engine.url || engine.kind} / model: ${engine.model} / prompt: ${VOICE_PROMPT_VERSION}`);
  console.log(`区間: ${segments.length}（${segments.map((segment) => `${(segment.end - segment.start).toFixed(1)}s`).join(" ")}）→ ${dir}`);
  const sex = option("sex");
  const { session, steps, finishMs } = await replayRolling({
    engine,
    segments,
    context,
    patient: { sex: sex === "male" || sex === "female" ? sex : "" },
    log: (line) => console.log(line)
  });
  console.log("\n== 文字起こし ==");
  for (const line of session.transcript) console.log(`[${line.i}] (区間 ${line.segment}) ${line.speaker}: ${line.text}`);
  console.log("\n== 下書き ==");
  console.log(JSON.stringify(session.draft, null, 2));
  const transcribeMs = steps.filter((step) => step.kind === "transcribe").map((step) => step.ms);
  const draftMs = steps.filter((step) => step.kind === "draft").map((step) => step.ms);
  console.log("\n== 時間・使った量 ==");
  console.log(`録音中の書き起こし: ${transcribeMs.length} 回 平均 ${average(transcribeMs)}ms 最大 ${Math.max(0, ...transcribeMs)}ms`);
  console.log(`録音中の下書き:     ${draftMs.length} 回 平均 ${average(draftMs)}ms 最大 ${Math.max(0, ...draftMs)}ms`);
  console.log(`［完了］→ 下書き:   ${finishMs}ms（版 ${session.draftRevision}、${session.draftBasedOn} 行）`);
  console.log(`使った量: ${JSON.stringify(session.usage)} 約 ${yen(session.usage).toFixed(2)} 円`);
}

function average(values) {
  return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0;
}

function gcloudTokenProvider() {
  const run = promisify(execFile);
  let cached = null;
  return async () => {
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    const { stdout } = await run("gcloud", ["auth", "print-access-token"]);
    cached = { token: stdout.trim(), expiresAt: Date.now() + 30 * 60 * 1000 };
    return cached.token;
  };
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

main().catch((error) => {
  console.error(`failed: ${error.code || error.name}: ${error.message}`);
  process.exit(1);
});
