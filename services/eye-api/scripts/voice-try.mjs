#!/usr/bin/env node
// 音声ファイル 1 本で、本番と同じ経路（東京の Vertex AI の Gemini）の文字起こし → 下書きを試す。
// 使い方:
//   EYE_VOICE_ENGINE=gemini EYE_VOICE_PROJECT=halunasu-eye-stg \
//     node services/eye-api/scripts/voice-try.mjs <audio.webm|audio.mp4|audio.m4a> [--age 70代] [--sex male|female]
// 認証は `gcloud auth print-access-token`（ローカルの gcloud のログイン）。患者の情報は渡さない（年代・性別は任意で指定）。
// 実際に AI を呼ぶので費用がかかる。テストからは呼ばない。
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { promisify } from "node:util";
import { createVoiceEngineFromEnv, parseDraft, parseTranscript } from "../src/voice-engine.js";
import { buildDraftRequest, buildTranscriptionRequest, VOICE_PROMPT_VERSION } from "../src/voice-prompts.js";

const MIME_BY_EXTENSION = { ".webm": "audio/webm", ".weba": "audio/webm", ".mp4": "audio/mp4", ".m4a": "audio/mp4" };

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((arg, index) => !arg.startsWith("--") && !String(args[index - 1] || "").startsWith("--"));
  const option = (name) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? String(args[index + 1] || "") : "";
  };
  if (!file) fail("usage: voice-try.mjs <audio file> [--age 70代] [--sex male|female]");
  if (process.env.EYE_VOICE_ENGINE !== "gemini" || !process.env.EYE_VOICE_PROJECT) fail("set EYE_VOICE_ENGINE=gemini and EYE_VOICE_PROJECT=<project>");
  const mimeType = MIME_BY_EXTENSION[extname(file).toLowerCase()];
  if (!mimeType) fail(`unsupported file type: ${extname(file)} (webm / mp4 / m4a)`);

  // 東京以外の設定ならここで止まる
  const engine = createVoiceEngineFromEnv(process.env, { tokenProvider: gcloudTokenProvider() });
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
