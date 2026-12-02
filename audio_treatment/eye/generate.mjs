#!/usr/bin/env node
// 眼科の台本（scripts.json）を AivisSpeech で読み上げ、精度確認用の音声を作る。
// 先に AivisSpeech.app を起動しておく（エンジンは http://127.0.0.1:10101）。必要なもの: ffmpeg。
// 使い方: node audio_treatment/eye/generate.mjs [slug ...]
// 出力: audio_treatment/eye/audio/<slug>.wav（16kHz モノラル）と <slug>.webm（ブラウザの録音と同じ Opus）、<slug>.turns.json（話者と時刻）
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const engine = process.env.AIVIS_ENGINE_URL || "http://127.0.0.1:10101";
const outDir = join(here, "audio");
const workDir = join(outDir, ".work");
const selected = new Set(process.argv.slice(2));

// 以前の台本（audio_treatment/scripts）と同じ声。家族・スタッフは別の話者があればそれを使い、無ければ声の高さを変える
const MODELS = ["baaae3c0-7b22-4605-8ba5-80c959b41a48", "47e53151-a378-46f3-abee-ce13aa07feb1"];
const VOICES = {
  doctor: { speaker: "阿井田 茂", style: "Calm", speed: 0.92, pitch: -0.02, intonation: 0.95 },
  patient: { speaker: "morioki", style: "ノーマル", speed: 0.95, pitch: 0, intonation: 1.05 },
  family: { speaker: null, fallback: "patient", speed: 1.0, pitch: 0.06, intonation: 1.1 },
  staff: { speaker: null, fallback: "doctor", speed: 1.02, pitch: 0.05, intonation: 1.0 }
};

async function api(path, init) {
  const response = await fetch(`${engine}${path}`, init);
  if (!response.ok) throw new Error(`${init?.method || "GET"} ${path} ${response.status} ${await response.text()}`);
  return response;
}

async function ensureModels() {
  const installed = await (await api("/aivm_models")).json();
  for (const uuid of MODELS) {
    if (installed[uuid]) continue;
    console.error(`モデルを入れています: ${uuid}`);
    const form = new FormData();
    form.set("url", `https://api.aivis-project.com/v1/aivm-models/${uuid}/download?model_type=AIVMX`);
    await api("/aivm_models/install", { method: "POST", body: form });
  }
}

async function resolveVoices() {
  const speakers = await (await api("/speakers")).json();
  const find = (name, style) => speakers.find((item) => item.name === name)?.styles.find((item) => item.name === style)?.id;
  const ids = {};
  for (const role of ["doctor", "patient"]) {
    ids[role] = find(VOICES[role].speaker, VOICES[role].style);
    if (ids[role] == null) throw new Error(`${VOICES[role].speaker} / ${VOICES[role].style} が見つかりません`);
  }
  // 家族・スタッフ: 医師・患者以外の話者が入っていれば、その最初のスタイルを使う
  const others = speakers.filter((item) => item.name !== VOICES.doctor.speaker && item.name !== VOICES.patient.speaker);
  for (const [index, role] of ["family", "staff"].entries()) {
    ids[role] = others[index]?.styles?.[0]?.id ?? ids[VOICES[role].fallback];
    if (others[index]) console.error(`${role}: ${others[index].name}`);
  }
  return ids;
}

async function synth(role, styleId, text, outPath) {
  const voice = VOICES[role];
  const query = await (await api(`/audio_query?speaker=${styleId}&text=${encodeURIComponent(text)}`, { method: "POST" })).json();
  Object.assign(query, { speedScale: voice.speed, pitchScale: voice.pitch, intonationScale: voice.intonation, pauseLengthScale: 1.1, prePhonemeLength: 0.12, postPhonemeLength: 0.2 });
  const audio = await api(`/synthesis?speaker=${styleId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(query) });
  writeFileSync(outPath, Buffer.from(await audio.arrayBuffer()));
}

function seconds(path) {
  return Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]).toString().trim());
}

async function build(scenario, ids) {
  const dir = join(workDir, scenario.slug);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const gap = join(dir, "gap.wav");
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-t", "0.6", "-i", "anullsrc=r=16000:cl=mono", "-c:a", "pcm_s16le", gap]);
  const list = [];
  const turns = [];
  let at = 0;
  for (const [index, [role, text]] of scenario.lines.entries()) {
    const raw = join(dir, `${String(index).padStart(2, "0")}.raw.wav`);
    const norm = join(dir, `${String(index).padStart(2, "0")}.wav`);
    await synth(role, ids[role], text, raw);
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", raw, "-ar", "16000", "-ac", "1", norm]);
    const length = seconds(norm);
    turns.push({ i: index, role, text, start: Number(at.toFixed(2)), end: Number((at + length).toFixed(2)) });
    at += length + 0.6;
    list.push(`file '${norm}'`, `file '${gap}'`);
  }
  writeFileSync(join(dir, "concat.txt"), list.join("\n"));
  const wav = join(outDir, `${scenario.slug}.wav`);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(dir, "concat.txt"), "-ar", "16000", "-ac", "1", wav]);
  // ブラウザの MediaRecorder と同じ形式（WebM/Opus 32kbps）も作る
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", wav, "-c:a", "libopus", "-b:a", "32k", join(outDir, `${scenario.slug}.webm`)]);
  writeFileSync(join(outDir, `${scenario.slug}.turns.json`), JSON.stringify({ slug: scenario.slug, title: scenario.title, seconds: seconds(wav), turns }, null, 1));
  console.log(`${scenario.slug}: ${seconds(wav).toFixed(1)} 秒`);
}

const { scenarios } = JSON.parse(readFileSync(join(here, "scripts.json"), "utf8"));
await api("/version").catch(() => { throw new Error(`AivisSpeech のエンジン（${engine}）に繋がりません。AivisSpeech.app を起動してください。`); });
mkdirSync(outDir, { recursive: true });
await ensureModels();
const ids = await resolveVoices();
for (const scenario of scenarios) {
  if (selected.size && !selected.has(scenario.slug)) continue;
  await build(scenario, ids);
}
rmSync(workDir, { recursive: true, force: true });
