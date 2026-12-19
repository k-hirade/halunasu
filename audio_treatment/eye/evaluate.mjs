#!/usr/bin/env node
// generate.mjs で作った音声を、本番と同じ経路（東京の Gemini）で文字起こし → 下書きし、scripts.json の採点表で採点する。
// 実際に AI を呼ぶので費用がかかる（5本で数円）。EYE_VOICE_ENGINE=fake なら AI を呼ばずに流れだけを確かめられる（採点は意味がない）。
// 使い方: EYE_VOICE_ENGINE=gemini EYE_VOICE_PROJECT=halunasu-eye-stg node audio_treatment/eye/evaluate.mjs [slug ...] [options]
//   --segmented          無音で区間に切り（ffmpeg の silencedetect。画面と同じ 30 秒以上で次の 0.7 秒の無音・45 秒で必ず切る）、
//                        録音中の区間の書き起こし → ［完了］（下書き 1 回。録音中の下書きはない）を本番と同じ voice.js で流す。
//                        区間ごとの時間、［完了］から下書きまでの時間、費用を出す。区間は audio/segments/<slug>/ に置く。
//   どちらの流れも、下書きの応答の話し手（speakerMap）と数の直し（numberFixes）を書き起こしに当て、左右の見張りも本番と同じにする。
//   話者の採点は付け直した後（speakers）と、元の書き起こし（speakersRaw）の両方を出す。2026-12-07.3 からは書き起こしが
//   役割（医/患/家/ス）を付け、番号は役割で決まる（医師 1・患者 2・家族 3・スタッフ 4）ので、speakersRaw は書き起こしだけの正しさ、
//   speakers は下書きの speakerMap（違う行だけ）で直した後の正しさ。relabeled は下書きで話し手を付け直した行の数。
//   --context MODE       架空のカルテ（scripts.json の context）を画面と同じ形で渡す。MODE:
//                          none = 渡さない（既定）、do = 前回の記載を写した状態、memo = 医師のメモだけ、both = 写し＋メモ
//                        採点: 写した文（Do）を下書きで繰り返していないか、メモを繰り返していないか、
//                        メモと会話の食い違いを要確認（conflicts）として出したか、食い違う会話の内容で add を書いていないか（メモを守ったか）。
//   --do-chart           Do カルテ「する」として流す（前回の記載と Do の決まりを AI に渡し、前回と同じ文をプログラムで消す）。
//                        付けなければ「しない」（画面の既定）。
//   --audio-dir DIR      音声の置き場所（既定: このフォルダの audio/）
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const { createVoiceEngineFromEnv, parseDraftResponse, parseTranscript } = await import(join(root, "services/eye-api/src/voice-engine.js"));
const { buildDraftRequest, buildTranscriptionRequest, mergeVoiceContext, transcriptionHints, VOICE_PROMPT_VERSION } = await import(join(root, "services/eye-api/src/voice-prompts.js"));
const { completeSpeakerMap } = await import(join(root, "services/eye-api/src/voice.js"));
const { cutAtSilences, replayRolling, yen } = await import(join(root, "services/eye-api/scripts/voice-rolling-replay.mjs"));
const { applyVoiceTranscriptFixes, validateVoiceContext, VOICE_DEFAULT_SPEAKER_ROLES, VOICE_DRAFT_FIELDS } = await import(join(root, "packages/eye-contracts/src/index.js"));
const { guardVoiceDraftRepeats, guardVoiceDraftSides } = await import(join(root, "packages/eye-core/src/index.js"));

// 役割の番号（VOICE_ROLE_SPEAKERS と同じ。医師 1・患者 2・家族 3・スタッフ 4。台本の staff は 4 で採点する）
const ROLE_NUMBER = { doctor: "1", patient: "2", family: "3", staff: "4" };
const CONTEXT_MODES = ["none", "do", "memo", "both"];

const argv = process.argv.slice(2);
const option = (name, fallback = "") => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? String(argv[index + 1] || "") : fallback;
};
const segmented = argv.includes("--segmented");
const contextMode = option("context", "none");
if (!CONTEXT_MODES.includes(contextMode)) {
  console.error(`--context must be one of: ${CONTEXT_MODES.join(", ")}`);
  process.exit(1);
}
const audioDir = option("audio-dir", join(here, "audio"));
const doChart = argv.includes("--do-chart");
const valueOptions = new Set(["--context", "--audio-dir"]);
const selected = new Set(argv.filter((arg, index) => !arg.startsWith("--") && !valueOptions.has(argv[index - 1])));

const run = promisify(execFile);
const fake = process.env.EYE_VOICE_ENGINE === "fake";
const engine = createVoiceEngineFromEnv(process.env, fake ? {} : {
  tokenProvider: async () => (await run("gcloud", ["auth", "print-access-token"])).stdout.trim()
});
const { scenarios } = JSON.parse(readFileSync(join(here, "scripts.json"), "utf8"));

// 全角・半角や「〇・七」などをそろえて照合する
const normalize = (text) => String(text || "").normalize("NFKC").replace(/\s+/gu, "");
const hit = (text, pattern) => pattern.split("|").some((part) => normalize(text).includes(normalize(part)));
const sentences = (text) => String(text || "").split(/[。\n]/u).map((part) => part.trim()).filter((part) => normalize(part).length >= 2);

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

// scripts.json の context から、画面が送るのと同じ形の文脈を作る（none は渡さない）
function scenarioContext(scenario, mode) {
  if (mode === "none") return null;
  const source = scenario.context || {};
  const fields = {};
  for (const field of VOICE_DRAFT_FIELDS) {
    const previous = source.previous?.[field] || "";
    const memo = source.memo?.[field] || "";
    const current = mode === "do" ? previous : mode === "memo" ? memo : [previous, memo].filter(Boolean).join("\n");
    fields[field] = { current, previous };
  }
  return { fields, prescriptions: source.prescriptions || [], diagnoses: source.diagnoses || [], exam: source.exam || {} };
}

// 区切りなし: 全体を 1 回で書き起こし → 下書き（終了のときの古い流れ）
async function wholeFile(scenario, context) {
  const audio = readFileSync(join(audioDir, `${scenario.slug}.webm`));
  const merged = { ...mergeVoiceContext({}, context ? validateVoiceContext(context) : null), doChart };
  const t0 = Date.now();
  const transcribed = await generate(buildTranscriptionRequest({ audioBase64: audio.toString("base64"), mimeType: "audio/webm", hints: transcriptionHints(merged) }));
  const t1 = Date.now();
  const raw = parseTranscript(transcribed.text);
  const drafted = await generate(buildDraftRequest({ transcript: raw, speakerRoles: { ...VOICE_DEFAULT_SPEAKER_ROLES }, context: merged }));
  const t2 = Date.now();
  const parsed = parseDraftResponse(drafted.text, { lines: raw.map((line) => line.i) });
  // 本番（voice.js の runDraft）と同じ: 左右の見張り、話し手（違う行だけ → 全行に補う）・数の直しを書き起こしに当てる
  const sided = guardVoiceDraftSides(parsed.draft, merged.fields).draft;
  const draft = guardVoiceDraftRepeats(sided, merged.fields, { doChart }).draft;
  const transcript = applyVoiceTranscriptFixes(raw, { ...parsed.fixes, speakerMap: completeSpeakerMap(raw, parsed.fixes.speakerMap, VOICE_DEFAULT_SPEAKER_ROLES) });
  const cost = yen(transcribed.usage || {}) + yen(drafted.usage || {});
  return { transcript, transcriptRaw: raw, draft, ms: { transcribe: t1 - t0, draft: t2 - t1 }, usage: { transcribe: transcribed.usage, draft: drafted.usage }, cost };
}

// 区切り録音: 無音で切り、voice.js の録音中の流れを再生する
async function rolling(scenario, context) {
  const segments = cutAtSilences(join(audioDir, `${scenario.slug}.webm`), join(audioDir, "segments", scenario.slug));
  console.log(`  区間 ${segments.length}: ${segments.map((segment) => `${(segment.end - segment.start).toFixed(1)}s`).join(" ")}`);
  const { session, steps, finishMs, raw } = await replayRolling({ engine, segments, context, doChart, log: (line) => console.log(line) });
  if (session.status !== "ready") throw new Error(`session ${session.status}: ${session.error?.code || ""}`);
  const transcribeSteps = steps.filter((step) => step.kind === "transcribe");
  return {
    transcript: session.transcript,
    transcriptRaw: raw?.transcriptRaw || session.transcript,
    draft: session.draft,
    ms: {
      segments: transcribeSteps.map((step) => step.ms),
      finishToDraft: finishMs
    },
    segments: segments.map((segment) => ({ start: Number(segment.start.toFixed(2)), end: Number(segment.end.toFixed(2)), cutSilenceSec: segment.cutSilenceSec === null ? null : Number(segment.cutSilenceSec.toFixed(2)) })),
    draftRevision: session.draftRevision,
    usage: session.usage,
    cost: yen(session.usage)
  };
}

// 文脈ありの採点: Do・メモの繰り返し、食い違いの報告、メモを守ったか
function scoreContext(scenario, draft, mode) {
  if (mode === "none") return null;
  const source = scenario.context || {};
  const repeated = (texts) => VOICE_DRAFT_FIELDS.flatMap((field) => sentences(texts?.[field]).filter((sentence) => normalize(draft[field]?.add).includes(normalize(sentence))).map((sentence) => `${field}:${sentence}`));
  const doRepeated = mode === "do" || mode === "both" ? repeated(source.previous) : [];
  const memoRepeated = mode === "memo" || mode === "both" ? repeated(source.memo) : [];
  const conflicts = mode === "memo" || mode === "both"
    ? (source.conflicts || []).map((expected) => {
      const reportedIn = VOICE_DRAFT_FIELDS.filter((field) => (draft[field]?.conflicts || []).some((conflict) => hit(`${conflict.text} ${conflict.reason}`, expected.conversation)));
      return { field: expected.field, conversation: expected.conversation, reported: reportedIn.length > 0, reportedIn, memoKept: !hit(draft[expected.field]?.add, expected.conversation) };
    })
    : [];
  return { doRepeated, memoRepeated, conflicts };
}

const results = [];
const out = join(audioDir, `results-${VOICE_PROMPT_VERSION}${segmented ? "-segmented" : ""}-context-${contextMode}${doChart ? "-do-chart" : ""}${fake ? "-fake" : ""}.json`);
for (const scenario of scenarios) {
  if (selected.size && !selected.has(scenario.slug)) continue;
  const file = join(audioDir, `${scenario.slug}.webm`);
  if (!existsSync(file)) { console.log(`${scenario.slug}: 音声がありません（generate.mjs を先に）`); continue; }
  const turns = JSON.parse(readFileSync(join(audioDir, `${scenario.slug}.turns.json`), "utf8"));
  const context = scenarioContext(scenario, contextMode);
  console.log(`${scenario.slug}${segmented ? "（区切り）" : ""} 文脈: ${contextMode} Do カルテ: ${doChart ? "する" : "しない"}`);
  const outcome = segmented ? await rolling(scenario, context) : await wholeFile(scenario, context);
  const { transcript, draft } = outcome;
  const transcriptText = transcript.map((line) => line.text).join("\n");

  // 下書きの採点は「今の記載 ＋ 足す文」で見る（Do・メモにすでにある語は、繰り返さなくても入っている）。
  // メモと食い違う欄の語（conflicts の会話側）は、文脈ありでは add に入らないのが正しいので数えない。
  const merged = (field) => [context?.fields?.[field]?.current || "", draft[field]?.add || ""].join("\n");
  const skipped = new Set(contextMode === "memo" || contextMode === "both" ? (scenario.context?.conflicts || []).map((item) => `${item.field}:${item.conversation}`) : []);
  const transcriptKeys = scenario.keys.transcript.map((pattern) => ({ pattern, ok: hit(transcriptText, pattern) }));
  const draftKeys = Object.entries(scenario.keys.draft).flatMap(([field, patterns]) => patterns.filter((pattern) => !skipped.has(`${field}:${pattern}`)).map((pattern) => ({ field, pattern, ok: hit(merged(field), pattern) })));
  const addAll = VOICE_DRAFT_FIELDS.map((field) => draft[field]?.add || "").join("\n");
  const wrong = scenario.keys.mustNotAppear.filter((pattern) => hit(addAll, pattern));
  // 話者: 台本の発言数と、話者番号の並び（医師=1、患者=2、家族=3、スタッフ=4）がどれだけ合うか
  const expected = turns.turns.map((turn) => ROLE_NUMBER[turn.role]);
  const matchOf = (lines) => {
    const got = lines.map((line) => line.speaker);
    return expected.filter((role, index) => role === got[index]).length;
  };
  const speakerMatch = matchOf(transcript);
  const speakerMatchRaw = matchOf(outcome.transcriptRaw || transcript);
  // 下書きで話し手を付け直した行の数（元の書き起こしと番号が違う行）
  const rawSpeakers = new Map((outcome.transcriptRaw || transcript).map((line) => [line.i, line.speaker]));
  const relabeled = transcript.filter((line) => rawSpeakers.has(line.i) && rawSpeakers.get(line.i) !== line.speaker).length;
  const contextScore = scoreContext(scenario, draft, contextMode);

  const result = {
    slug: scenario.slug, segmented, context: contextMode, doChart, seconds: Number(turns.seconds.toFixed(1)), lines: { script: turns.turns.length, transcript: transcript.length },
    transcriptKeys: `${transcriptKeys.filter((key) => key.ok).length}/${transcriptKeys.length}`,
    draftKeys: `${draftKeys.filter((key) => key.ok).length}/${draftKeys.length}`,
    wrong, speakers: `${speakerMatch}/${expected.length}`, speakersRaw: `${speakerMatchRaw}/${expected.length}`, relabeled,
    contextScore,
    numberChecks: draft.numberChecks || {},
    ms: outcome.ms, usage: outcome.usage, yen: Number(outcome.cost.toFixed(2)), yenPer5min: Number((outcome.cost / turns.seconds * 300).toFixed(2)),
    ...(outcome.segments ? { segments: outcome.segments, draftRevision: outcome.draftRevision } : {}),
    missedTranscript: transcriptKeys.filter((key) => !key.ok).map((key) => key.pattern),
    missedDraft: draftKeys.filter((key) => !key.ok).map((key) => `${key.field}:${key.pattern}`),
    transcript, transcriptRaw: outcome.transcriptRaw, draft
  };
  results.push(result);
  const timing = segmented
    ? `区間 ${outcome.ms.segments.length + 1} 平均 ${average(outcome.ms.segments)}ms・録音中の下書き なし・［完了］→下書き ${outcome.ms.finishToDraft}ms`
    : `${outcome.ms.transcribe + outcome.ms.draft}ms`;
  console.log(`  文字起こし ${result.transcriptKeys} 下書き ${result.draftKeys} 誤り ${wrong.length} 話者 ${result.speakers}（付け直す前 ${result.speakersRaw}・付け直し ${relabeled} 行）${timing} ${result.yen}円（5分換算 ${result.yenPer5min}円）`);
  if (contextScore) {
    const reported = contextScore.conflicts.filter((item) => item.reported).length;
    const kept = contextScore.conflicts.filter((item) => item.memoKept).length;
    console.log(`  文脈: Do の繰り返し ${contextScore.doRepeated.length} 件・メモの繰り返し ${contextScore.memoRepeated.length} 件・食い違いの報告 ${reported}/${contextScore.conflicts.length}・メモを守った ${kept}/${contextScore.conflicts.length}`);
    if (contextScore.doRepeated.length) console.log(`    Do を繰り返した: ${contextScore.doRepeated.join("、")}`);
    if (contextScore.memoRepeated.length) console.log(`    メモを繰り返した: ${contextScore.memoRepeated.join("、")}`);
  }
  const numberFields = Object.entries(result.numberChecks);
  if (numberFields.length) console.log(`  数値の確認: ${numberFields.map(([field, items]) => `${field}:${items.map((item) => `${item.text}(${item.status}${item.examValue ? ` 検査 ${item.examValue}` : ""})`).join(" ")}`).join("、")}`);
  if (result.missedTranscript.length) console.log(`  取れなかった語: ${result.missedTranscript.join("、")}`);
  if (result.missedDraft.length) console.log(`  下書きに無い: ${result.missedDraft.join("、")}`);
  if (wrong.length) console.log(`  入ってはいけない語: ${wrong.join("、")}`);
  writeFileSync(out, JSON.stringify(results, null, 1));
  if (!fake) await wait(10_000);
}
console.log(`\n結果: ${out}`);

function average(values) {
  return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0;
}
