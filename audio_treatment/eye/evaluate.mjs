#!/usr/bin/env node
// generate.mjs で作った音声を、本番と同じ経路（東京の Gemini）で文字起こし → 下書きし、scripts.json の採点表で採点する。
// 実際に AI を呼ぶので費用がかかる（5本で数円）。
// 使い方: EYE_VOICE_ENGINE=gemini EYE_VOICE_PROJECT=halunasu-eye-stg node audio_treatment/eye/evaluate.mjs [slug ...]
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const { createVoiceEngineFromEnv, parseDraft, parseTranscript } = await import(join(root, "services/eye-api/src/voice-engine.js"));
const { buildDraftRequest, buildTranscriptionRequest, VOICE_PROMPT_VERSION } = await import(join(root, "services/eye-api/src/voice-prompts.js"));

// 東京の非グローバル料金（Gemini 3.5 Flash、1M トークンあたりの USD）と円の換算
const PRICE = { input: 1.65, output: 9.9 };
const YEN = 155;
const ROLE_NUMBER = { doctor: "1", patient: "2", family: "3", staff: "?" };

const run = promisify(execFile);
const engine = createVoiceEngineFromEnv(process.env, {
  tokenProvider: async () => (await run("gcloud", ["auth", "print-access-token"])).stdout.trim()
});
const { scenarios } = JSON.parse(readFileSync(join(here, "scripts.json"), "utf8"));
const selected = new Set(process.argv.slice(2));

// 全角・半角や「〇・七」などをそろえて照合する
const normalize = (text) => String(text || "").normalize("NFKC").replace(/\s+/gu, "");
const hit = (text, pattern) => pattern.split("|").some((part) => normalize(text).includes(normalize(part)));
const yen = (usage) => ((usage.inputTokens || 0) * PRICE.input + (usage.outputTokens || 0) * PRICE.output) / 1e6 * YEN;

// 東京の窓口は回数の上限が低い（続けて8回ほどで 429）。間を空け、429 はしばらく待ってやり直す
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const generate = async (request) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await engine.generate(request);
    } catch (error) {
      if (error.code !== "engine_http_429" || attempt >= 5) throw error;
      console.log(`  429: ${30 * (attempt + 1)} 秒待ってやり直します`);
      await wait(30_000 * (attempt + 1));
    }
  }
};

const results = [];
const out = join(here, "audio", `results-${VOICE_PROMPT_VERSION}.json`);
for (const scenario of scenarios) {
  if (selected.size && !selected.has(scenario.slug)) continue;
  const file = join(here, "audio", `${scenario.slug}.webm`);
  if (!existsSync(file)) { console.log(`${scenario.slug}: 音声がありません（generate.mjs を先に）`); continue; }
  const turns = JSON.parse(readFileSync(join(here, "audio", `${scenario.slug}.turns.json`), "utf8"));
  const audio = readFileSync(file);

  const t0 = Date.now();
  const transcribed = await generate(buildTranscriptionRequest({ audioBase64: audio.toString("base64"), mimeType: "audio/webm" }));
  const t1 = Date.now();
  const transcript = parseTranscript(transcribed.text);
  const transcriptText = transcript.map((line) => line.text).join("\n");
  const drafted = await generate(buildDraftRequest({ transcript, context: {} }));
  const t2 = Date.now();
  const draft = parseDraft(drafted.text, transcript.length);

  const transcriptKeys = scenario.keys.transcript.map((pattern) => ({ pattern, ok: hit(transcriptText, pattern) }));
  const draftKeys = Object.entries(scenario.keys.draft).flatMap(([field, patterns]) => patterns.map((pattern) => ({ field, pattern, ok: hit(draft[field], pattern) })));
  const draftAll = Object.values(draft).filter((value) => typeof value === "string").join("\n");
  const wrong = scenario.keys.mustNotAppear.filter((pattern) => hit(draftAll, pattern));
  // 話者: 台本の発言数と、話者番号の並び（医師=1、患者=2、家族=3）がどれだけ合うか
  const expected = turns.turns.map((turn) => ROLE_NUMBER[turn.role]);
  const got = transcript.map((line) => line.speaker);
  const speakerMatch = expected.filter((role, index) => role !== "?" && role === got[index]).length;
  const usage = { transcribe: transcribed.usage, draft: drafted.usage };
  const cost = yen(transcribed.usage || {}) + yen(drafted.usage || {});

  const result = {
    slug: scenario.slug, seconds: Number(turns.seconds.toFixed(1)), lines: { script: turns.turns.length, transcript: transcript.length },
    transcriptKeys: `${transcriptKeys.filter((key) => key.ok).length}/${transcriptKeys.length}`,
    draftKeys: `${draftKeys.filter((key) => key.ok).length}/${draftKeys.length}`,
    wrong, speakers: `${speakerMatch}/${expected.filter((role) => role !== "?").length}`,
    ms: { transcribe: t1 - t0, draft: t2 - t1 }, usage, yen: Number(cost.toFixed(2)), yenPer5min: Number((cost / turns.seconds * 300).toFixed(2)),
    missedTranscript: transcriptKeys.filter((key) => !key.ok).map((key) => key.pattern),
    missedDraft: draftKeys.filter((key) => !key.ok).map((key) => `${key.field}:${key.pattern}`),
    transcript, draft
  };
  results.push(result);
  console.log(`${scenario.slug} ${result.seconds}s 文字起こし ${result.transcriptKeys} 下書き ${result.draftKeys} 誤り ${wrong.length} 話者 ${result.speakers} ${result.ms.transcribe + result.ms.draft}ms ${result.yen}円（5分換算 ${result.yenPer5min}円）`);
  if (result.missedTranscript.length) console.log(`  取れなかった語: ${result.missedTranscript.join("、")}`);
  if (result.missedDraft.length) console.log(`  下書きに無い: ${result.missedDraft.join("、")}`);
  if (wrong.length) console.log(`  入ってはいけない語: ${wrong.join("、")}`);
  writeFileSync(out, JSON.stringify(results, null, 1));
  await wait(10_000);
}
console.log(`\n結果: ${out}`);
