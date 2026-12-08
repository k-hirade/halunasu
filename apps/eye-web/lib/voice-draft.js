// 音声の下書き（AI）をカルテへ取り込む決まり。DOM を使わない部分だけをここに置き、テストする。
// 決まり（2026-11 オーナー判断）
// - 取り込むのは医師が［取り込む］を押した欄だけ。自動では入れない。
// - 入力済みの欄には末尾に足す（lib/chart-copy.js の appendText。同じ文がもうあれば足さない）。
// - 主訴→主訴、現病歴→現病歴、所見→「主訴・所見」の自由記載（findingsText。眼別所見の構造化欄には触らない）、
//   評価→評価、方針→方針、説明→説明・同意のメモ、次回→「N週」があり次回の週が空なら週に入れる。それ以外は方針に「次回: …」で足す。
// - 戻り値の changed は中身が変わった content のキー（画面で数秒光らせ、元に戻すのトーストを出す）。

import { appendText } from "./chart-copy.js";

// 下書きの欄（表示の順）。label は画面の名前、target は取り込む先の content のキー
export const VOICE_DRAFT_FIELDS = Object.freeze([
  { key: "chiefComplaint", label: "主訴", target: "chiefComplaint" },
  { key: "history", label: "現病歴", target: "history" },
  { key: "findings", label: "所見", target: "findingsText" },
  { key: "assessment", label: "評価", target: "assessment" },
  { key: "plan", label: "方針", target: "plan" },
  { key: "counselling", label: "説明・同意", target: "counselling" },
  { key: "nextVisit", label: "次回", target: "nextVisit" }
]);

export const SPEAKER_ROLES = Object.freeze([
  { value: "doctor", label: "医師" },
  { value: "patient", label: "患者" },
  { value: "family", label: "家族" },
  { value: "staff", label: "スタッフ" }
]);

const MAX_WEEKS = 104;
const KANJI_NUMBERS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function kanjiToNumber(value) {
  if (!value) return NaN;
  if (value === "十") return 10;
  const match = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/u.exec(value);
  if (match) return (match[1] ? KANJI_NUMBERS[match[1]] : 1) * 10 + (match[2] ? KANJI_NUMBERS[match[2]] : 0);
  return value.length === 1 ? KANJI_NUMBERS[value] ?? NaN : NaN;
}

const toHalfWidth = (text) => String(text || "").replace(/[０-９．]/gu, (char) => String.fromCharCode(char.charCodeAt(0) - 0xFEE0));

// 「4週後」「４週間後」「二週間」「1.5週」から週の数。幅（2〜3週）・複数の週・範囲外は null（決めつけない）
export function parseNextVisitWeeks(text) {
  const source = toHalfWidth(text);
  const matches = [...source.matchAll(/(\d+(?:\.\d+)?|[一二三四五六七八九十]+)\s*週/gu)];
  if (matches.length !== 1) return null;
  const match = matches[0];
  // 「2〜3週」「2、3週」のような幅は入れない
  if (/(?:\d|[一二三四五六七八九十])\s*(?:〜|~|～|-|から|、|,)\s*$/u.test(source.slice(0, match.index))) return null;
  // 「週2回」の「週」は次回の週ではない
  if (/^\s*週\s*\d+\s*回/u.test(source.slice(match.index + match[1].length))) return null;
  const weeks = /^\d/u.test(match[1]) ? Number(match[1]) : kanjiToNumber(match[1]);
  if (!Number.isFinite(weeks) || weeks <= 0 || weeks > MAX_WEEKS) return null;
  return weeks;
}

// 次回の取り込み方。weeks: 週に入れられる数（次回の週が空のときだけ）、planText: 方針に足す文
export function nextVisitPlan(text, content = {}) {
  const value = String(text || "").trim();
  if (!value) return { weeks: null, planText: "" };
  const parsed = parseNextVisitWeeks(value);
  const current = content.nextVisit?.intervalWeeks;
  const weeksEmpty = current === undefined || current === null || current === "";
  const weeks = parsed !== null && weeksEmpty ? parsed : null;
  // 週だけの文（「4週後」「2週間後に再診」）は週に入れれば足りる。ほかの言葉があれば方針にも残す
  const rest = weeks !== null ? value.replace(/(\d+(?:\.\d+)?|[０-９．]+|[一二三四五六七八九十]+)\s*週(?:間)?(?:後)?/u, "").replace(/[\s、。,.・]|に|で|くらい|ぐらい|程度|頃|ごろ|再診|再来|受診|来院|経過観察|お越しください|来てください/gu, "") : value;
  return { weeks, planText: rest ? `次回: ${value}` : "" };
}

// 下書きの 1 欄（2026-12 の形）: { add（足す文）, conflicts（要確認: [{ text, reason }]）, unchanged（変わりなし）, evidence（根拠の行）}。
// 前の形（欄が文字列・根拠は draft.evidence）の下書きも同じ形にそろえて読む（古い録音もそのまま出す）
export function draftField(draft, key) {
  const value = draft?.[key] ?? draft?.fields?.[key];
  const legacyEvidence = Array.isArray(draft?.evidence?.[key]) ? draft.evidence[key] : [];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const conflicts = (Array.isArray(value.conflicts) ? value.conflicts : [])
      .map((item) => (typeof item === "string" ? { text: item, reason: "" } : { text: String(item?.text ?? "").trim(), reason: String(item?.reason ?? "").trim() }))
      .filter((item) => item.text || item.reason);
    return {
      add: String(value.add ?? "").trim(),
      conflicts,
      unchanged: value.unchanged === true,
      evidence: Array.isArray(value.evidence) ? value.evidence : legacyEvidence
    };
  }
  return { add: String(typeof value === "string" ? value : "").trim(), conflicts: [], unchanged: false, evidence: legacyEvidence };
}

// 欄の文（足す文）。空・空白だけは "" にする
export function draftText(draft, key) {
  return draftField(draft, key).add;
}

// 「変更なし」の欄（足す文も要確認も無く、AI が変わりなしとした欄）のキー
export function unchangedFields(draft) {
  return VOICE_DRAFT_FIELDS.filter((field) => {
    const item = draftField(draft, field.key);
    return item.unchanged && !item.add && !item.conflicts.length;
  }).map((field) => field.key);
}

// 医師が窓の中で直した文（PATCH の edits。サーバーは doctorEdits に { text, editedAt } か文字列で持つ）。無ければ null
export function doctorEditText(session, key) {
  const value = session?.doctorEdits?.[key];
  if (typeof value === "string") return value;
  if (value && typeof value.text === "string") return value.text;
  return null;
}

// 直したときの AI の文（サーバーは doctorEdits に aiText として残す）。無ければ null
export function doctorEditBase(session, key) {
  const value = session?.doctorEdits?.[key];
  return value && typeof value.aiText === "string" ? value.aiText : null;
}

// 医師が直した欄に、あとから新しい AI の文が来たか（直し始めたときの AI の文 base と、いまの AI の文 add が違う）。
// 直した欄は上書きしない。「新しい内容があります［反映］」を出す
export function hasNewerDraft({ touched, base, add }) {
  return Boolean(touched) && String(add || "").trim() !== "" && String(base ?? "").trim() !== String(add || "").trim();
}

// 取り込む文（医師が直していればその文、直していなければ AI の文）の下書き。applyVoiceDraft に渡す形（欄 → 文字列）
export function effectiveDraft(draft, edits = {}) {
  const result = {};
  for (const field of VOICE_DRAFT_FIELDS) {
    result[field.key] = typeof edits[field.key] === "string" ? edits[field.key] : draftText(draft, field.key);
  }
  return result;
}

// 数値の照合（@halunasu/eye-core の checkVoiceNumbers）の結果を短い文にする。text は下書きに書かれたままの数値
export function numberWarningText(warning = {}) {
  const eye = warning.eye === "R" ? "右" : warning.eye === "L" ? "左" : "";
  const shown = `${eye ? `${eye} ` : ""}${warning.text ?? ""}`;
  if (warning.status === "missing") return `「${shown}」検査の欄に記録がありません`;
  return `「${shown}」検査の値と違います（検査：${eye ? `${eye} ` : ""}${warning.examValue ?? ""}）`;
}

// 数値の警告を短くまとめる（同じ種類は 1 行に）。「検査の欄に記録がない」ものは数値を並べて 1 行、値が違うものは 1 つずつ。
export function numberWarningLines(warnings = []) {
  const missing = warnings.filter((warning) => warning.status === "missing");
  const others = warnings.filter((warning) => warning.status !== "missing");
  const lines = others.map(numberWarningText);
  if (missing.length === 1) lines.push(numberWarningText(missing[0]));
  if (missing.length > 1) {
    const shown = missing.map((warning) => {
      const eye = warning.eye === "R" ? "右" : warning.eye === "L" ? "左" : "";
      return `${eye ? `${eye} ` : ""}${warning.text ?? ""}`;
    });
    lines.push(`検査の欄に記録がありません：${shown.join("・")}`);
  }
  return lines;
}

// 取り込める欄（文があるもの）のキー
export function importableFields(draft) {
  return VOICE_DRAFT_FIELDS.filter((field) => draftText(draft, field.key)).map((field) => field.key);
}

// 欄の根拠（文字起こしの行）。evidence の行番号のうち、文字起こしにある行だけを順に返す
export function evidenceLines(session, key) {
  const lines = session?.transcript || [];
  const wanted = new Set(draftField(session?.draft || {}, key).evidence.map(Number));
  return lines.filter((line) => wanted.has(Number(line.i)));
}

// 話者の名前（役割が決まっていれば 医師・患者 など、なければ 話者1）
export function speakerLabel(speaker, roles = {}) {
  const role = SPEAKER_ROLES.find((item) => item.value === roles?.[speaker]);
  return role ? role.label : `話者${speaker}`;
}

// 話者の一覧（出てきた順）。行の数と最初の発言を付ける（どの声かを見分けるため）。
// 番号は役割ごとに決まっている（1 医師・2 患者・3 家族・4 スタッフ）ので飛ぶことがある。画面では出てきた順に 声A・声B… と呼ぶ。
export function speakerSummary(transcript = []) {
  const map = new Map();
  for (const line of transcript) {
    const speaker = String(line.speaker || "");
    if (!speaker) continue;
    const item = map.get(speaker) || { speaker, lines: 0, first: String(line.text || "") };
    item.lines += 1;
    map.set(speaker, item);
  }
  return [...map.values()].map((item, index) => ({ ...item, name: `声${String.fromCharCode(65 + (index % 26))}` }));
}

// 文字起こしに出てくる話者（"1"・"2"・"3" の順）
export function speakersOf(transcript = []) {
  return [...new Set(transcript.map((line) => String(line.speaker || "")).filter(Boolean))].sort();
}

// 下書きの欄をカルテへ取り込む。keys は取り込む欄（下書きのキー）。options.setWeeks=false で次回の週を入れない。
// 戻り値: { content, changed（content のキー）, imported（下書きのキー）}
export function applyVoiceDraft(content, draft, keys, options = {}) {
  let next = content;
  const changed = new Set();
  const imported = [];
  const appendTo = (target, text) => {
    const before = String(next[target] || "");
    const value = appendText(before, text);
    if (value === before) return false;
    next = { ...next, [target]: value };
    changed.add(target);
    return true;
  };
  for (const field of VOICE_DRAFT_FIELDS) {
    if (!keys.includes(field.key)) continue;
    const text = draftText(draft, field.key);
    if (!text) continue;
    imported.push(field.key);
    if (field.key === "counselling") {
      const now = next.counselling || {};
      const note = appendText(now.note, text);
      if (note !== (now.note || "")) {
        next = { ...next, counselling: { ...now, note } };
        changed.add("counselling");
      }
      continue;
    }
    if (field.key === "nextVisit") {
      const plan = nextVisitPlan(text, next);
      if (plan.weeks !== null && options.setWeeks !== false) {
        next = { ...next, nextVisit: { ...(next.nextVisit || {}), intervalWeeks: plan.weeks } };
        changed.add("nextVisit");
        if (plan.planText) appendTo("plan", plan.planText);
      } else {
        appendTo("plan", `次回: ${text}`);
      }
      continue;
    }
    appendTo(field.target, text);
  }
  return { content: next, changed: [...changed], imported };
}

// これまでに取り込んだ欄と合わせた一覧（PATCH の importedFields）。下書きの欄の順にそろえる
export function mergeImported(previous = [], added = []) {
  const all = new Set([...previous, ...added]);
  return VOICE_DRAFT_FIELDS.map((field) => field.key).filter((key) => all.has(key));
}

// 取り込める欄がすべて取り込み済みか（取り込み済みにする合図）
export function allImported(draft, importedFields = []) {
  const done = new Set(importedFields);
  const fields = importableFields(draft);
  return fields.length > 0 && fields.every((key) => done.has(key));
}

// 文字起こし・下書きの途中で止まっているか（6 分より前から transcribing / drafting のまま）。止まっていれば［やり直す］を出す
export const VOICE_STALE_MS = 6 * 60 * 1000;
export function isStaleSession(session, now = Date.now()) {
  if (!session || !["transcribing", "drafting"].includes(session.status)) return false;
  const updated = Date.parse(session.updatedAt || "");
  return Number.isFinite(updated) && now - updated > VOICE_STALE_MS;
}

// 録音のあとの進み具合（録音 → 文字起こし → 下書き）。phase は録音の部品の状態、status はサーバーのセッションの状態。
// 各段は done（済み）・active（いま）・todo（まだ）
export const VOICE_STEPS = Object.freeze([
  { key: "record", label: "録音" },
  { key: "transcribe", label: "文字起こし" },
  { key: "draft", label: "下書き" }
]);
export function voiceSteps(phase, status) {
  const at = ["starting", "recording", "paused"].includes(phase) ? 0
    : status === "drafting" ? 2
      : ["ready", "imported"].includes(status) ? 3
        : 1;
  return VOICE_STEPS.map((step, index) => ({ ...step, state: index < at ? "done" : index === at ? "active" : "todo" }));
}
