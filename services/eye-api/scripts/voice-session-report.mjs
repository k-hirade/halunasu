#!/usr/bin/env node
// 録音（音声→SOAP）の処理時間と費用の目安を出す（読むだけ。書き込まない）。
//
//   node services/eye-api/scripts/voice-session-report.mjs --project halunasu-eye-stg            # 直近 3 件
//   node services/eye-api/scripts/voice-session-report.mjs --project halunasu-eye-stg --limit 10
//   node services/eye-api/scripts/voice-session-report.mjs --project halunasu-eye-stg --session evs_xxx
//
// 処理時間は timings を記録するようにした版（2026-12-08）以降の録音だけ。それより前の録音は、使った量（費用）だけを出す。
// 費用は東京の Gemini 3.5 Flash の単価で計算した目安（scripts/voice-rolling-replay.mjs の PRICE・YEN）。
import { Firestore } from "@google-cloud/firestore";
import { yen } from "./voice-rolling-replay.mjs";

const args = new Map();
for (let index = 2; index < process.argv.length; index += 1) {
  const key = process.argv[index];
  if (!key.startsWith("--")) continue;
  const value = process.argv[index + 1] && !process.argv[index + 1].startsWith("--") ? process.argv[(index += 1)] : "true";
  args.set(key.slice(2), value);
}
const project = args.get("project");
if (!project) {
  console.error("Usage: node services/eye-api/scripts/voice-session-report.mjs --project PROJECT [--limit N] [--session evs_xxx]");
  process.exit(2);
}
const limit = Number(args.get("limit") || 3);
const wanted = args.get("session") || "";

const db = new Firestore({ projectId: project });
const snapshot = await db.collectionGroup("eye_voice_sessions").get();
const sessions = snapshot.docs
  .map((doc) => doc.data())
  .filter((session) => !wanted || session.sessionId === wanted)
  .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
  .slice(0, wanted ? 1 : limit);
if (!sessions.length) {
  console.log("録音が見つかりません。");
  process.exit(0);
}

const sec = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}秒` : "—");
for (const session of sessions) console.log(`${report(session)}\n`);

function report(session) {
  const out = [];
  const usage = session.usage || {};
  const cost = yen(usage);
  const minutes = (Number(session.durationSec) || 0) / 60;
  out.push(`■ ${session.sessionId}  ${session.createdAt}  状態 ${session.status}  ${session.promptVersion || ""}`);
  out.push(`  録音 ${session.durationSec ?? "—"}秒 ・ 区間 ${session.chunkCount ?? "—"} ・ 文字起こし ${(session.transcript || []).length}行`);
  const segments = Object.entries(session.timings?.segments || {}).sort((left, right) => Number(left[0]) - Number(right[0]));
  if (segments.length) {
    out.push("  区間ごとの文字起こし:");
    for (const [index, item] of segments) {
      out.push(`    区間${index}  ${sec(item.ms)}  ${item.phase === "recording" ? "録音中" : item.phase === "finish" ? "完了のあと" : item.phase}  ${Math.round((item.bytes || 0) / 1024)}KB  ${yen(item).toFixed(2)}円`);
    }
  }
  const finish = session.timings?.finish;
  if (finish) {
    out.push("  ［完了］から下書きまで:");
    if (finish.stopToFinishMs !== undefined) out.push(`    最後の区間の保存など（画面）  ${sec(finish.stopToFinishMs)}`);
    out.push(`    カルテの情報を集める         ${sec(finish.contextMs)}`);
    out.push(`    残りの区間の文字起こし（${finish.segmentsAtFinish}区間）  ${sec(finish.transcribeMs)}`);
    out.push(`    下書き                       ${sec(finish.draftMs)}`);
    out.push(`    サーバー合計                 ${sec(finish.serverMs)}`);
    if (finish.totalMs !== undefined) out.push(`    合計（［完了］→下書き）       ${sec(finish.totalMs)}`);
  } else {
    out.push("  処理時間: 記録なし（処理時間を記録する前の録音）");
  }
  out.push(`  費用の目安 ${cost.toFixed(2)}円${minutes ? `（5分換算 ${(cost / minutes * 5).toFixed(1)}円）` : ""}  入力 ${usage.inputTokens || 0} / 音声 ${usage.audioTokens || 0} / 出力 ${usage.outputTokens || 0} トークン`);
  return out.join("\n");
}
