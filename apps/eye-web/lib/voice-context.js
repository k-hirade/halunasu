// 音声の下書きに添えるカルテの中身（2026-12 オーナー判断）。文字起こし・下書き・finish に一緒に送る。
// - fields: 欄ごとの current（いまカルテに入っている文。Do で写した文・医師が書いた文）と previous（前回の同じ欄）。
//   AI は current を消したり書き換えたりせず、前回の文を土台として変わったところだけを出し、食い違いは「要確認」にする。
// - prescriptions（薬の名前・眼・使い方）・diagnoses（病名）は聞き取りの手がかり。exam は今日の検査の帯の値（画面の表示のまま）。
// - 患者の氏名・患者番号・生年月日・住所などは入れない（年代と性別だけ）。大きさは欄ごとに切り詰める。

import { ageOn, EYE_LABELS, formatRefraction, formatVisualAcuityLine } from "./format.js";
import { displayDrugName } from "./drug-name.js";

export const CONTEXT_FIELD_MAX = 2000;
export const CONTEXT_LIST_MAX = 30;
export const CONTEXT_EXAM_MAX = 60;
const CONTEXT_ITEM_MAX = 120;
const SEXES = new Set(["male", "female", "other"]);

// 下書きの欄 → カルテの中身から文を取り出す
const FIELD_TEXT = {
  chiefComplaint: (content) => content?.chiefComplaint,
  history: (content) => content?.history,
  findings: (content) => content?.findingsText,
  assessment: (content) => content?.assessment,
  plan: (content) => content?.plan,
  counselling: (content) => content?.counselling?.note,
  nextVisit: (content) => nextVisitText(content?.nextVisit)
};
export const CONTEXT_FIELDS = Object.freeze(Object.keys(FIELD_TEXT));

const clip = (value, max) => {
  const text = String(value ?? "").replace(/\r\n?/gu, "\n").trim();
  return text.length > max ? text.slice(0, max) : text;
};

function nextVisitText(nextVisit = {}) {
  if (!nextVisit || typeof nextVisit !== "object") return "";
  const weeks = Number(nextVisit.intervalWeeks);
  return [
    Number.isFinite(weeks) && nextVisit.intervalWeeks !== null && nextVisit.intervalWeeks !== "" && weeks > 0 ? `${weeks}週後` : "",
    nextVisit.date ? String(nextVisit.date) : "",
    nextVisit.note ? String(nextVisit.note) : ""
  ].filter(Boolean).join(" ");
}

// 年代（70代）。生年月日・受診日が無ければ ""
export function ageBand(birthDate, onDate) {
  if (!birthDate) return "";
  const age = ageOn(birthDate, onDate || undefined);
  if (age === null || !Number.isFinite(age) || age < 0) return "";
  if (age < 10) return "10歳未満";
  return `${Math.min(Math.floor(age / 10) * 10, 100)}代`;
}

// 薬の 1 行（名前・眼・回数・使い方。量・日数は入れない）
export function prescriptionHint(item = {}) {
  if (!item || item.kind === "comment" || !item.name) return "";
  const parts = [
    displayDrugName(item.name),
    item.eye ? EYE_LABELS[item.eye] || "" : "",
    item.timesPerDay ? `1日${item.timesPerDay}回` : "",
    item.usage || ""
  ].filter(Boolean);
  return clip(parts.join(" "), CONTEXT_ITEM_MAX);
}

const unique = (items) => [...new Set(items.filter(Boolean))].slice(0, CONTEXT_LIST_MAX);

// 今日の検査の帯の値（視力・眼圧・屈折。右 R・左 L）。値が無ければ ""
export function examContext(exam = {}) {
  const side = (key) => exam?.[key] || {};
  const iop = (key) => (Number.isFinite(side(key).iop) ? String(side(key).iop) : "");
  const short = (value) => clip(value, CONTEXT_EXAM_MAX);
  return {
    va: { R: short(formatVisualAcuityLine(side("od"))), L: short(formatVisualAcuityLine(side("os"))) },
    iop: { R: iop("od"), L: iop("os") },
    refraction: { R: short(formatRefraction(side("od").refraction || {})), L: short(formatRefraction(side("os").refraction || {})) }
  };
}

// content: いまのカルテの中身、previous: 前回のカルテの中身（無ければ null）、diagnoses: 患者の病名の一覧、
// patient: { birthDate, sex }（年代と性別にだけ使う）、encounterDate: 受診日
export function buildVoiceContext({ content = {}, previous = null, diagnoses = [], patient = {}, encounterDate = "" } = {}) {
  const fields = {};
  for (const key of CONTEXT_FIELDS) {
    fields[key] = { current: clip(FIELD_TEXT[key](content || {}), CONTEXT_FIELD_MAX), previous: clip(FIELD_TEXT[key](previous || {}), CONTEXT_FIELD_MAX) };
  }
  const prescriptions = unique([
    ...(content?.prescriptions || []).map(prescriptionHint),
    ...(previous?.prescriptions || []).map(prescriptionHint)
  ]);
  const names = unique((diagnoses || [])
    .filter((item) => item && item.name && item.status !== "resolved")
    .map((item) => clip(`${item.name}${item.eye && EYE_LABELS[item.eye] ? `（${EYE_LABELS[item.eye]}）` : ""}`, CONTEXT_ITEM_MAX)));
  return {
    fields,
    prescriptions,
    diagnoses: names,
    exam: examContext(content?.exam || {}),
    ageBand: ageBand(patient?.birthDate, encounterDate),
    sex: SEXES.has(patient?.sex) ? patient.sex : ""
  };
}
