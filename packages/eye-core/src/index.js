import {
  ADHERENCE_LABELS,
  ALIGNMENT_LABELS,
  CONSENT_LABELS,
  COMMENT_KIND,
  COUNSELLING_TOPIC_LABELS,
  EYE_SIDES,
  isSuspectedDiagnosis,
  MOTILITY_LABELS,
  PUPIL_REACTION_LABELS,
  RAPD_LABELS,
  validateEncounterContent
} from "../../eye-contracts/src/index.js";
import { examRecordHighlights, hasExamRecords } from "./exam-records.js";

// 5mL 点眼瓶はおよそ 100〜150 滴。足りなくならないよう少ない側を既定にし、薬剤ごとに上書きできる。
export const DEFAULT_DROPS_PER_BOTTLE = 100;
export const DEFAULT_NEXT_VISIT_WEEKS = 4;

const NON_NUMERIC_VA = Object.freeze([
  [/^(指数弁|cf|n\.?d\.?)/iu, "指数弁"],
  [/^(手動弁|hm)/iu, "手動弁"],
  [/^(光覚弁|sl|lp)/iu, "光覚弁"],
  [/^(光覚なし|0|nlp)$/iu, "光覚なし"]
]);

export function emptyEncounterContent() {
  return validateEncounterContent({});
}

// 小数視力の表記（例: "1.2", "0.7p", "(1.0×S-1.00D)"）から数値を取り出す。指数弁などはグラフに載せない。
export function parseVisualAcuity(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { decimal: null, label: "" };
  const unwrapped = text.replace(/^[(（]/u, "").replace(/[)）]$/u, "").trim();
  for (const [pattern, label] of NON_NUMERIC_VA) {
    if (pattern.test(unwrapped)) return { decimal: null, label };
  }
  const match = unwrapped.match(/^(\d+(?:\.\d+)?)/u);
  if (!match) return { decimal: null, label: text };
  const decimal = Number(match[1]);
  if (!Number.isFinite(decimal) || decimal <= 0 || decimal > 2.5) return { decimal: null, label: text };
  return { decimal, label: text };
}

export function daysUntilNextVisit(encounterDate, nextVisit = {}) {
  if (nextVisit.date) {
    const days = Math.round((Date.parse(`${nextVisit.date}T00:00:00Z`) - Date.parse(`${encounterDate}T00:00:00Z`)) / 86400000);
    return days > 0 ? days : null;
  }
  const weeks = Number(nextVisit.intervalWeeks);
  return Number.isFinite(weeks) && weeks > 0 ? Math.round(weeks * 7) : null;
}

// 点眼本数 = ceil(日数 × 1日回数 × 眼の数 ÷ 1本あたりの滴数)。1回1滴として計算する。
export function calculateEyeDropBottles({ timesPerDay, eye, days, dropsPerBottle } = {}) {
  const perDay = Number(timesPerDay);
  const totalDays = Number(days);
  const eyes = eye === "ou" ? 2 : eye === "od" || eye === "os" ? 1 : null;
  const capacity = Number(dropsPerBottle) > 0 ? Number(dropsPerBottle) : DEFAULT_DROPS_PER_BOTTLE;
  if (!(perDay > 0) || !(totalDays > 0) || !eyes) {
    return { bottles: null, dropsNeeded: null, dropsPerBottle: capacity, reason: "insufficient_input" };
  }
  const dropsNeeded = perDay * totalDays * eyes;
  return {
    bottles: Math.max(1, Math.ceil(dropsNeeded / capacity)),
    dropsNeeded,
    dropsPerBottle: capacity,
    reason: "calculated"
  };
}

// 次回受診間隔の提案。決めるのは医師で、ここは前回の判断を引き継ぐ根拠付きの候補だけを返す。
export function suggestNextVisit(previousEncounters = [], encounterDate) {
  const finalized = sortByDate(previousEncounters.filter((encounter) => encounter.status === "finalized"))
    .filter((encounter) => !encounterDate || encounter.encounterDate < encounterDate);
  const latest = finalized.at(-1);
  if (latest?.content?.nextVisit?.intervalWeeks) {
    return {
      intervalWeeks: Number(latest.content.nextVisit.intervalWeeks),
      basis: "previous_plan",
      sourceEncounterId: latest.encounterId,
      explanation: `前回（${latest.encounterDate}）の指示「${latest.content.nextVisit.intervalWeeks}週後」を引き継いだ候補です。`
    };
  }
  if (latest && encounterDate) {
    const days = Math.round((Date.parse(`${encounterDate}T00:00:00Z`) - Date.parse(`${latest.encounterDate}T00:00:00Z`)) / 86400000);
    if (days >= 7) {
      const intervalWeeks = Math.max(1, Math.round(days / 7));
      return {
        intervalWeeks,
        basis: "previous_interval",
        sourceEncounterId: latest.encounterId,
        explanation: `前回受診（${latest.encounterDate}）から今回までの間隔（約${intervalWeeks}週）を候補にしました。`
      };
    }
  }
  return {
    intervalWeeks: DEFAULT_NEXT_VISIT_WEEKS,
    basis: "default",
    sourceEncounterId: "",
    explanation: `過去の指示がないため、既定の${DEFAULT_NEXT_VISIT_WEEKS}週を候補にしました。`
  };
}

// 所見の「前回と同じ」で写す欄。C/D 比・隅角は測り直す値なので写さない（画面に前回値として出す）。
export const COPYABLE_FINDING_KEYS = Object.freeze(["anterior", "lens", "fundus", "other"]);

// 再診の「前回コピー」。視力・眼圧などの測定値は毎回測り直すためコピーしない。
// 診察してから書く欄（所見の自由記載 findingsText・眼別所見・シェーマ）も写さない（2026-11 オーナー判断）。
// 画面は各欄の横に前回の内容を薄く出し、診察のあと欄ごとの「前回と同じ」で入れる。
// 写すのは 評価・方針、次回の週数、処方（「引継」として確認前）だけ。
// 追加の項目も同じ方針: 近見・瞳孔・ケラト・眼位（検査）、C/D 比・隅角、説明・同意、点眼アドヒアランスは写さない。
// 既に作られた再診カルテ（前の決まりで写した所見）はそのまま（作り直さない）。
export function copyContentForRevisit(previousContent = {}) {
  const source = validateEncounterContent(previousContent);
  return {
    ...emptyEncounterContent(),
    assessment: source.assessment,
    plan: source.plan,
    prescriptions: source.prescriptions.map((item) => (item.kind === COMMENT_KIND ? { ...item } : { ...item, carriedOver: true })),
    nextVisit: { intervalWeeks: source.nextVisit.intervalWeeks, date: "", note: "" },
    ...carriedOverMarks(source)
  };
}

// 前回から写した欄の印（処方の carriedOver と同じ考え方）。触るか確認するまでカルテガイドで ✓ にしない。
// 写した中身のある欄だけに付ける。欄を書き換えると clearCarriedOver で外す。
// findingsText・findings・sketches は今は写さないが、前の決まりで作った下書きの印を読めるよう残す。
export const CARRIED_OVER_SECTIONS = Object.freeze(["findingsText", "findings", "sketches", "assessment", "plan", "nextVisit"]);

function carriedOverMarks(source) {
  const has = {
    assessment: Boolean(String(source.assessment || "").trim()),
    plan: Boolean(String(source.plan || "").trim()),
    nextVisit: Boolean(source.nextVisit?.intervalWeeks)
  };
  const marks = Object.fromEntries(CARRIED_OVER_SECTIONS.filter((key) => has[key]).map((key) => [key, true]));
  return Object.keys(marks).length ? { carriedOverSections: marks } : {};
}

// 「前回から N件［確認］」の対象（カルテ上部の 1 本の帯）。欄ごとに 1 件、処方は引継の剤があれば 1 件。
// target は画面の欄の id。keys は確認で外す印（処方は prescriptions の carriedOver）。
const CARRIED_OVER_ITEMS = Object.freeze([
  { id: "findingsText", label: "主訴・所見", keys: ["findingsText"], target: "sec-findings" },
  { id: "sketches", label: "シェーマ", keys: ["sketches"], target: "sec-sketches" },
  { id: "findings", label: "眼別の所見", keys: ["findings"], target: "field-eyes" },
  { id: "plan", label: "評価・方針", keys: ["assessment", "plan"], target: "field-plan" },
  { id: "prescriptions", label: "処方", keys: [], target: "sec-acts" },
  { id: "nextVisit", label: "次回", keys: ["nextVisit"], target: "sec-next-visit" }
]);

export function carriedOverItems(content = {}) {
  const rx = (content?.prescriptions || []).filter((item) => item.carriedOver && item.kind !== COMMENT_KIND).length;
  return CARRIED_OVER_ITEMS
    .filter((item) => (item.id === "prescriptions" ? rx > 0 : item.keys.some((key) => isCarriedOver(content, key))))
    .map((item) => (item.id === "prescriptions" ? { ...item, count: rx } : { ...item }));
}

// 対象 1 件を確認する（印を外す。処方は引継の剤をすべて確認）
export function confirmCarriedOverItem(content, id) {
  if (id === "prescriptions") {
    return { ...content, prescriptions: (content.prescriptions || []).map((item) => (item.carriedOver ? { ...item, carriedOver: false } : item)) };
  }
  const item = CARRIED_OVER_ITEMS.find((entry) => entry.id === id);
  return item ? clearCarriedOver(content, item.keys) : content;
}

function hasFindingText(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "object") return Object.values(value).some(hasFindingText);
  return false;
}

// 前回から写したままの欄か
export function isCarriedOver(content = {}, key) {
  return Boolean(content?.carriedOverSections?.[key]);
}

// 書き換えた欄（keys）の「前回から」の印を外す。保存で送れるよう、印が無くなっても空の {} で残す。
export function clearCarriedOver(content, keys = CARRIED_OVER_SECTIONS) {
  const marks = content?.carriedOverSections;
  if (!marks || !keys.some((key) => marks[key])) return content;
  const rest = Object.fromEntries(Object.entries(marks).filter(([key, value]) => value && !keys.includes(key)));
  return { ...content, carriedOverSections: rest };
}

// 処方・オーダーの行を Rp（まとまり）ごとに分ける。rpId の無い行は 1 行で 1 Rp（legacy）。
// rows の index は元の配列の位置。Rp の共有項目（用法・日数など）は先頭の薬剤行の値を使う。
export function groupRps(rows = []) {
  const groups = [];
  const byId = new Map();
  rows.forEach((row, index) => {
    if (row?.rpId && byId.has(row.rpId)) {
      byId.get(row.rpId).rows.push({ row, index });
      return;
    }
    const group = { rpId: row?.rpId || `row-${index}`, legacy: !row?.rpId, rows: [{ row, index }] };
    if (row?.rpId) byId.set(row.rpId, group);
    groups.push(group);
  });
  return groups.map((group) => {
    const head = group.rows.find((item) => item.row?.kind !== COMMENT_KIND)?.row || null;
    return {
      ...group,
      head,
      items: group.rows.filter((item) => item.row?.kind !== COMMENT_KIND),
      comments: group.rows.filter((item) => item.row?.kind === COMMENT_KIND)
    };
  });
}

const FIELD_LABELS = Object.freeze({
  chiefComplaint: "主訴",
  history: "現病歴・経過",
  assessment: "評価",
  plan: "方針",
  staffNote: "スタッフメモ",
  vaUncorrected: "裸眼視力",
  vaCorrected: "矯正視力",
  iop: "眼圧",
  iopMethod: "眼圧の測定法",
  anterior: "前眼部",
  lens: "中間透光体",
  fundus: "眼底",
  other: "所見その他",
  cdRatio: "C/D 比",
  angle: "隅角",
  vaNear: "近見視力",
  intervalWeeks: "次回（週後）",
  date: "次回日付"
});
const SIDE_LABELS = Object.freeze({ od: "右眼", os: "左眼" });

// 前回と今回の差分。再診で「変わった所」を一目で見せるための一覧を返す。
export function diffEncounterContent(previousContent = {}, currentContent = {}) {
  const before = validateEncounterContent(previousContent);
  const after = validateEncounterContent(currentContent);
  const changes = [];
  // 主訴や測定値は毎回入力し直す項目なので、今回まだ空欄なら「変更」には数えない。
  const push = (path, label, oldValue, newValue, { perVisit = false } = {}) => {
    if (perVisit && (newValue === "" || newValue === null || newValue === undefined || (Array.isArray(newValue) && newValue.length === 0))) return;
    if (stableJson(oldValue) !== stableJson(newValue)) {
      changes.push({ path, label, before: displayValue(oldValue), after: displayValue(newValue) });
    }
  };

  for (const key of ["chiefComplaint", "history"]) {
    push(key, FIELD_LABELS[key], before[key], after[key], { perVisit: true });
  }
  for (const key of ["assessment", "plan"]) {
    push(key, FIELD_LABELS[key], before[key], after[key]);
  }
  for (const side of EYE_SIDES) {
    for (const key of ["vaUncorrected", "vaCorrected", "iop"]) {
      push(`exam.${side}.${key}`, `${SIDE_LABELS[side]} ${FIELD_LABELS[key]}`, before.exam[side][key], after.exam[side][key], { perVisit: true });
    }
    for (const key of ["anterior", "lens", "fundus", "other"]) {
      push(`findings.${side}.${key}`, `${SIDE_LABELS[side]} ${FIELD_LABELS[key]}`, before.findings[side][key] ?? "", after.findings[side][key] ?? "");
    }
  }
  // 追加の項目（毎回測る・聞く値は、今回まだ空なら数えない）
  push("findings.general", "所見（両眼・全体）", before.findings.general ?? "", after.findings.general ?? "");
  push("findingsText", "主訴・所見", before.findingsText ?? "", after.findingsText ?? "");
  for (const side of EYE_SIDES) {
    push(`exam.${side}.vaNear`, `${SIDE_LABELS[side]} ${FIELD_LABELS.vaNear}`, before.exam[side].vaNear ?? "", after.exam[side].vaNear ?? "", { perVisit: true });
    push(`exam.${side}.pupil`, `${SIDE_LABELS[side]} 瞳孔`, pupilLabel(before.exam[side].pupil), pupilLabel(after.exam[side].pupil), { perVisit: true });
    push(`findings.${side}.cdRatio`, `${SIDE_LABELS[side]} ${FIELD_LABELS.cdRatio}`, before.findings[side].cdRatio ?? null, after.findings[side].cdRatio ?? null, { perVisit: true });
    push(`findings.${side}.angle`, `${SIDE_LABELS[side]} ${FIELD_LABELS.angle}`, before.findings[side].angle ?? "", after.findings[side].angle ?? "", { perVisit: true });
  }
  const binocularBefore = before.exam.binocular || {};
  const binocularAfter = after.exam.binocular || {};
  push("exam.binocular.rapd", "RAPD", RAPD_LABELS[binocularBefore.rapd] || "", RAPD_LABELS[binocularAfter.rapd] || "", { perVisit: true });
  push("exam.binocular.alignment", "眼位", withNote(ALIGNMENT_LABELS[binocularBefore.alignment], binocularBefore.alignmentNote), withNote(ALIGNMENT_LABELS[binocularAfter.alignment], binocularAfter.alignmentNote), { perVisit: true });
  push("exam.binocular.motility", "眼球運動", withNote(MOTILITY_LABELS[binocularBefore.motility], binocularBefore.motilityNote), withNote(MOTILITY_LABELS[binocularAfter.motility], binocularAfter.motilityNote), { perVisit: true });
  push("adherence", "点眼アドヒアランス", adherenceLabel(before.adherence), adherenceLabel(after.adherence), { perVisit: true });
  push("counselling", "説明・同意", counsellingLabel(before.counselling), counsellingLabel(after.counselling), { perVisit: true });
  push("diagnoses", "病名", before.diagnoses.map(diagnosisLabel), after.diagnoses.map(diagnosisLabel), { perVisit: after.diagnoses.length === 0 });
  push("prescriptions", "処方", before.prescriptions.map(prescriptionLabel), after.prescriptions.map(prescriptionLabel));
  push("nextVisit.intervalWeeks", FIELD_LABELS.intervalWeeks, before.nextVisit.intervalWeeks, after.nextVisit.intervalWeeks);
  push("sketches", "シェーマ", before.sketches.map((sketch) => sketch.strokes.length), after.sketches.map((sketch) => sketch.strokes.length));
  return changes;
}

// 経過ビュー用の時系列。確定済みのカルテだけを使う。
export function buildTrend(encounters = []) {
  const finalized = sortByDate(encounters.filter((encounter) => encounter.status === "finalized"));
  const points = finalized.map((encounter) => {
    const exam = encounter.content?.exam || {};
    // 検査記録のあるカルテは、近見の矯正と眼圧の各回も記録から出す（記録のないカルテは exam の値だけ）。
    const highlights = hasExamRecords(encounter.content) ? examRecordHighlights(encounter.content.examRecords) : null;
    return {
      encounterId: encounter.encounterId,
      encounterDate: encounter.encounterDate,
      ...Object.fromEntries(EYE_SIDES.map((side) => {
        const corrected = parseVisualAcuity(exam[side]?.vaCorrected);
        const uncorrected = parseVisualAcuity(exam[side]?.vaUncorrected);
        const best = corrected.decimal ?? uncorrected.decimal;
        const nearCorrected = parseVisualAcuity(highlights?.[side].nearCorrected);
        const nearUncorrected = parseVisualAcuity(highlights ? highlights[side].nearUncorrected : exam[side]?.vaNear);
        const iopReadings = highlights?.[side].iopReadings || [];
        return [side, {
          va: best,
          vaLabel: corrected.label || uncorrected.label,
          iop: Number.isFinite(exam[side]?.iop) ? exam[side].iop : null,
          // 追加（近見視力と眼圧の平均）。値がなければ null / 空。
          vaNear: nearCorrected.decimal ?? nearUncorrected.decimal,
          vaNearLabel: nearCorrected.label || nearUncorrected.label,
          iopAverage: iopReadings.length ? highlights[side].iopAverage : null,
          iopReadings,
          // 視力眼圧の表・グラフ用（裸眼と矯正を分けて持つ。追加 2026-11）
          vaUncorrected: uncorrected.decimal,
          vaUncorrectedLabel: uncorrected.label,
          vaCorrected: corrected.decimal,
          vaCorrectedLabel: corrected.label,
          vaCorrectionType: exam[side]?.vaCorrectionType || "",
          correction: hasSca(exam[side]?.correction) ? exam[side].correction : null,
          iopMethod: exam[side]?.iopMethod || ""
        }];
      }))
    };
  });

  const medicationEvents = [];
  let previous = new Map();
  for (const encounter of finalized) {
    const current = new Map((encounter.content?.prescriptions || [])
      .filter((item) => item.kind === "eye_drop" || item.kind === "eye_ointment")
      .map((item) => [medicationKey(item), item]));
    for (const [key, item] of current) {
      if (!previous.has(key)) medicationEvents.push({ encounterDate: encounter.encounterDate, type: "started", label: prescriptionLabel(item) });
    }
    for (const [key, item] of previous) {
      if (!current.has(key)) medicationEvents.push({ encounterDate: encounter.encounterDate, type: "stopped", label: prescriptionLabel(item) });
    }
    previous = current;
  }

  const injections = finalized.flatMap((encounter) => (encounter.content?.prescriptions || [])
    .filter((item) => item.kind === "injection")
    .map((item) => ({ encounterDate: encounter.encounterDate, label: prescriptionLabel(item) })));

  return { points, medicationEvents, injections };
}

function hasSca(value) {
  return Boolean(value) && ["sphere", "cylinder", "axis"].some((key) => Number.isFinite(value[key]));
}

export function prescriptionLabel(item = {}) {
  if (item.kind === COMMENT_KIND) return `※${item.text || ""}`;
  const details = [
    item.eye ? `${{ od: "右", os: "左", ou: "両" }[item.eye]}眼` : "",
    item.timesPerDay ? `1日${item.timesPerDay}回` : "",
    item.usage || "",
    item.issued === false ? "今回処方なし" : item.quantity ? `${item.quantity}${item.unit || ""}` : ""
  ].filter(Boolean);
  return details.length > 0 ? `${item.name}（${details.join(" ")}）` : String(item.name || "");
}

function withNote(label = "", note = "") {
  return [label || "", note || ""].filter(Boolean).join(" ");
}

export function pupilLabel(pupil = {}) {
  if (!pupil) return "";
  return [Number.isFinite(pupil.sizeMm) ? `${pupil.sizeMm}mm` : "", pupil.reaction ? `対光反射 ${PUPIL_REACTION_LABELS[pupil.reaction]}` : ""].filter(Boolean).join(" ");
}

export function adherenceLabel(adherence = {}) {
  if (!adherence) return "";
  return withNote(ADHERENCE_LABELS[adherence.status], adherence.note);
}

// 「点眼指導・散瞳後の注意（本人）同意あり メモ」の形。
export function counsellingLabel(counselling = {}) {
  if (!counselling) return "";
  const topics = (counselling.topics || []).map((topic) => COUNSELLING_TOPIC_LABELS[topic]).filter(Boolean).join("・");
  const head = `${topics}${counselling.recipient ? `（${{ patient: "本人", family: "家族", both: "本人・家族" }[counselling.recipient]}）` : ""}`;
  return [head, CONSENT_LABELS[counselling.consent] || "", counselling.note || ""].filter(Boolean).join(" ");
}

function diagnosisLabel(diagnosis = {}) {
  const eye = { od: "右眼", os: "左眼", ou: "両眼" }[diagnosis.eye] || "";
  const suffix = `${isSuspectedDiagnosis(diagnosis) ? "（疑い）" : ""}${diagnosis.status === "resolved" ? "（治癒）" : ""}`;
  return `${eye ? `${eye} ` : ""}${diagnosisName(diagnosis)}${suffix}`;
}

// 修飾語を付けた病名（例: 接頭語「右」＋「白内障」）。修飾語が無ければ name のまま。
// name に修飾語がすでに入っている（表示名として保存された）ときは重ねない。
export function diagnosisName(diagnosis = {}) {
  const name = String(diagnosis.name || "");
  const modifiers = Array.isArray(diagnosis.modifiers) ? diagnosis.modifiers : [];
  const prefix = modifiers.filter((item) => item.position !== "suffix").map((item) => item.name || "").join("");
  const suffix = modifiers.filter((item) => item.position === "suffix").map((item) => item.name || "").join("");
  return `${prefix && !name.startsWith(prefix) ? prefix : ""}${name}${suffix && !name.endsWith(suffix) ? suffix : ""}`;
}

function medicationKey(item) {
  return `${item.name}|${item.eye || ""}|${item.timesPerDay || ""}`;
}

export function sortByDate(encounters) {
  return [...encounters].sort((left, right) => (
    String(left.encounterDate).localeCompare(String(right.encounterDate))
    || String(left.createdAt || "").localeCompare(String(right.createdAt || ""))
  ));
}

function displayValue(value) {
  if (Array.isArray(value)) return value.join("、");
  if (value === null || value === undefined) return "";
  return String(value);
}

function stableJson(value) {
  return JSON.stringify(value ?? null);
}

// 確定前のチェック。画面の事前表示とサーバーの判定で同じ関数を使う。
// デジカルと同じく、確認を促す項目（warnings）では確定を止めない。止める（blockers）のは、記録として成り立たない
// 入力だけ: 名前の無い処方・病名の行、文の無いコメント行。
// warnings の level: "high" は確定前に見直してほしいもの（以前は確定を止めていた項目）、"low" は気付きのためのもの。
export const FINALIZE_HARD_CODES = Object.freeze(["prescription_name_missing", "diagnosis_name_missing", "comment_text_missing"]);

// 検査値の種類と、その算定に使う検査オーダー（コードか名前のどれかが合えば「オーダーあり」）。
const EXAM_ORDER_RULES = Object.freeze([
  { label: "視力", has: (values) => Boolean(values.vaUncorrected || values.vaCorrected), codes: ["va"], names: ["視力"] },
  { label: "眼圧", has: (values) => Number.isFinite(values.iop), codes: ["iop", "iop_gat"], names: ["眼圧"] },
  { label: "屈折", has: (values) => Boolean(values.refraction) && Object.values(values.refraction).some((value) => value !== null && value !== undefined && value !== ""), codes: ["refraction"], names: ["屈折"] }
]);

// 検査値が登録されたら、対応する「予定」の検査オーダーを「実施」にする（医師が 1 件ずつ押さなくてよいように）。
// 対応は EXAM_ORDER_RULES と同じ（コード、コードの無い行は名前）。片眼のオーダーはその眼の値があるときだけ。
// 精密眼圧（GAT）は測定法が GAT の値があるときだけ。実施・取消のオーダーには触らない。戻り値は変えた行の orderId。
export function performExamOrders(orders = [], exam = {}, { actor = null, now = "" } = {}) {
  const performed = [];
  const next = orders.map((order) => {
    if (!order || order.kind === COMMENT_KIND || (order.kind || "exam") !== "exam" || order.status !== "planned") return order;
    const rule = EXAM_ORDER_RULES.find((item) => (order.code ? item.codes.includes(order.code) : item.names.some((name) => String(order.name || "").includes(name))));
    if (!rule) return order;
    const sides = order.eye === "od" || order.eye === "os" ? [order.eye] : EYE_SIDES;
    const gat = order.code === "iop_gat" || (!order.code && String(order.name || "").includes("GAT"));
    const done = sides.some((side) => rule.has(exam?.[side] || {}) && (!gat || exam[side].iopMethod === "goldmann"));
    if (!done) return order;
    performed.push(order.orderId);
    return {
      ...order,
      status: "performed",
      statusChangedAt: now,
      statusChangedBy: actor ? { memberId: actor.memberId || "", displayName: actor.displayName || "" } : null
    };
  });
  return { orders: next, performed };
}

// 処方の記入漏れ: 用法・数量（注射は回数）。カルテガイドのチップ（chart-guide.js）と確定前の警告一覧で同じ判定を使う。
// 見ないのは、コメント行・薬剤名の無い行（別に止める）・「今回は出さない」の行。注射の回数は days（古い行は数量）で見る。
export function prescriptionEntryProblems(prescriptions = []) {
  const problems = [];
  prescriptions.forEach((item, index) => {
    if (!item || item.kind === COMMENT_KIND || item.issued === false || !String(item.name || "").trim()) return;
    const push = (code, key, message) => problems.push({ code, field: `content.prescriptions.${index}.${key}`, index, message });
    if (item.kind === "injection") {
      if (!(Number(item.days) > 0) && !(Number(item.quantity) > 0)) push("injection_count_missing", "days", `「${item.name}」の回数が未入力です。`);
      return;
    }
    if (!item.timesPerDay && !String(item.usage || "").trim()) push("prescription_usage_missing", "usage", `「${item.name}」の用法が未入力です。`);
    if (!(Number(item.quantity) > 0)) push("prescription_quantity_missing", "quantity", `「${item.name}」の数量が未入力です。`);
  });
  return problems;
}

// ---- 登録済みのアレルギー・副作用薬と薬の照らし合わせ ----
// 判定はしない（見落とし防止の表示）。名前の一部が重なれば「該当の可能性」とし、重ならなくても登録の一覧はそのまま出す。
const DRUG_FORM_SUFFIX = /(点眼液|点眼薬|点眼|眼軟膏|軟膏|眼科用|錠|カプセル|細粒|顆粒|散|シロップ|注射液|注射用|注|キット|液|ミニ|OD|ＯＤ)$/u;

function normalizeDrugText(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u3041-\u3096]/gu, (char) => String.fromCharCode(char.charCodeAt(0) + 0x60))
    .replace(/[（(［\[「【][^）)］\]」】]*[）)］\]」】]/gu, "")
    .replace(/\s+/gu, "");
}

// 薬の名前の基になる部分（「サワシリン錠250」→「さわしりん」相当、「ラタノプロスト点眼液0.005%」→「ラタノプロスト」）
function drugBaseName(name) {
  let text = normalizeDrugText(name).replace(/[\d.,%％]+(mg|g|ml|μg|mcg|単位|%)?/gu, "").replace(/[「」『』・\-ー]+$/u, "");
  for (let index = 0; index < 3 && DRUG_FORM_SUFFIX.test(text); index += 1) text = text.replace(DRUG_FORM_SUFFIX, "");
  return text;
}

// 物質名の基になる部分（「ペニシリン系」→「ペニシリン」、「造影剤アレルギー」→「造影」）
function substanceKey(substance) {
  return normalizeDrugText(substance).replace(/(アレルギー|過敏症?|系統?|製剤|剤|類)+$/u, "");
}

// 患者の登録済みのアレルギー・副作用薬（表示の名前と照らし合わせのキー）
export function registeredAllergies(profile = null) {
  if (!profile) return [];
  const allergies = (profile.allergies || []).filter((item) => String(item?.substance || "").trim()).map((item) => ({
    label: `${item.substance}${item.reaction ? `（${item.reaction}）` : ""}`,
    key: substanceKey(item.substance)
  }));
  const adverse = (profile.adverseDrugs || []).filter((item) => String(item?.name || "").trim()).map((item) => ({
    label: `${item.name}（副作用）`,
    key: drugBaseName(item.name)
  }));
  return [...allergies, ...adverse];
}

// 薬の名前と重なる登録（該当の可能性）。2 文字未満のキーは照らし合わせない（誤って広く当たるため）。
export function allergyMatchesForDrug(drugName, profile = null) {
  const base = drugBaseName(drugName);
  const whole = normalizeDrugText(drugName);
  if (!base && !whole) return [];
  return registeredAllergies(profile).filter(({ key }) => key.length >= 2 && (
    whole.includes(key) || (base.length >= 2 && (base.includes(key) || key.includes(base)))
  ));
}

// 薬を足したときのお知らせの文。登録が無ければ ""。
export function allergyNoticeForDrugs(drugNames = [], profile = null) {
  const registered = registeredAllergies(profile);
  if (!registered.length) return "";
  const matched = drugNames.flatMap((name) => allergyMatchesForDrug(name, profile).map((item) => `「${name}」→ ${item.label}`));
  if (matched.length) return `アレルギー・副作用に該当の可能性: ${matched.join("、")}`;
  return `登録済みのアレルギー・副作用: ${registered.map((item) => item.label).join("、")}`;
}

// allergyProfile: 患者の { allergies, noKnownAllergies, adverseDrugs }。渡したときだけアレルギーを見る（null は見ない）。
// visitType: "revisit"（再診）なら主訴の空は知らせない（再診のたびに出るため）。
export function evaluateFinalizeReadiness(content = {}, { examConfirmations = null, allergyProfile = null, visitType = "" } = {}) {
  const blockers = [];
  const warnings = [];
  const high = (code, field, message) => warnings.push({ code, field, message, level: "high" });
  const low = (code, message, field = "") => warnings.push({ code, ...(field ? { field } : {}), message, level: "low" });
  for (const side of EYE_SIDES) {
    const values = content.exam?.[side] || {};
    const hasValue = Boolean(values.vaUncorrected || values.vaCorrected || Number.isFinite(values.iop)
      || [values.correction, values.refraction].some((item) => item && Object.values(item).some((value) => value !== null && value !== undefined)));
    if (hasValue && examConfirmations && !examConfirmations[side]) {
      high("exam_unconfirmed", `content.exam.${side}`, `${side === "od" ? "右眼" : "左眼"}の検査値が未確認です。`);
    }
  }
  (content.orders || []).forEach((order, index) => {
    if (order.kind === COMMENT_KIND) {
      if (!String(order.text || "").trim()) blockers.push({ code: "comment_text_missing", field: `content.orders.${index}.text`, message: "文の無いコメント行があります。" });
      return;
    }
    if (order.status === "planned") high("order_planned", `content.orders.${index}`, `「${order.name || "検査"}」が予定のままです（実施か取消にしてください）。`);
  });
  (content.diagnoses || []).forEach((item, index) => {
    if (!String(item.name || "").trim()) blockers.push({ code: "diagnosis_name_missing", field: `content.diagnoses.${index}.name`, message: "病名が空の行があります。" });
  });
  (content.prescriptions || []).forEach((item, index) => {
    if (item.kind === COMMENT_KIND) {
      if (!String(item.text || "").trim()) blockers.push({ code: "comment_text_missing", field: `content.prescriptions.${index}.text`, message: "文の無いコメント行があります。" });
      return;
    }
    if (!String(item.name || "").trim()) blockers.push({ code: "prescription_name_missing", field: `content.prescriptions.${index}.name`, message: "薬剤名が空の処方があります。" });
    else if ((item.kind === "eye_drop" || item.kind === "eye_ointment") && !item.eye) high("prescription_eye_missing", `content.prescriptions.${index}.eye`, `「${item.name}」の眼（右・左・両）が未指定です。`);
  });
  for (const item of prescriptionEntryProblems(content.prescriptions || [])) high(item.code, item.field, item.message);
  const carried = (content.prescriptions || []).filter((item) => item.carriedOver && item.kind !== COMMENT_KIND).length;
  if (carried) high("prescription_carried_over", "content.prescriptions", `前回から引き継いだ処方 ${carried}件が未確認です。`);
  // 処方・注射があるのに、アレルギー（あり・なし）を本人に確かめていない
  const hasDrugs = (content.prescriptions || []).some((item) => item.kind !== COMMENT_KIND && String(item.name || "").trim());
  if (hasDrugs && allergyProfile && !(allergyProfile.allergies || []).length && !allergyProfile.noKnownAllergies) {
    high("allergy_unconfirmed", "profile.allergies", "処方・注射がありますが、アレルギーが未確認です。");
  }
  // 登録済みのアレルギー・副作用薬がある患者の処方: 名前が重なる薬は「該当の可能性」、なければ登録をそのまま再掲する
  if (hasDrugs && allergyProfile && registeredAllergies(allergyProfile).length) {
    let matched = false;
    (content.prescriptions || []).forEach((item, index) => {
      if (item.kind === COMMENT_KIND || !String(item.name || "").trim()) return;
      const hits = allergyMatchesForDrug(item.name, allergyProfile);
      if (!hits.length) return;
      matched = true;
      high("allergy_possible_match", `content.prescriptions.${index}`, `「${item.name}」は登録済みの「${hits.map((hit) => hit.label).join("、")}」に該当の可能性があります。`);
    });
    if (!matched) high("allergy_registered", "profile.allergies", `登録済みのアレルギー・副作用: ${registeredAllergies(allergyProfile).map((hit) => hit.label).join("、")}。処方を確認してください。`);
  }
  for (const item of evaluateOpticalPrescription(content.optical)) high(item.code, item.field, item.message);
  // 主訴は「主訴・所見」の自由記載に書いてもよい
  if (visitType !== "revisit" && !String(content.chiefComplaint || "").trim() && !String(content.findingsText || "").trim()) low("chief_complaint_empty", "主訴が空です。");
  if (!String(content.plan || "").trim()) low("plan_empty", "方針が空です。");
  if ((content.prescriptions || []).some((item) => item.kind !== COMMENT_KIND) && !content.nextVisit?.intervalWeeks && !content.nextVisit?.date) {
    low("next_visit_missing", "処方がありますが、次回受診が未設定です。");
  }
  // 検査値はあるのに、その検査のオーダーが無い（算定漏れの可能性）。取消のオーダーは数えない。
  const activeOrders = (content.orders || []).filter((order) => order.kind !== COMMENT_KIND && order.status !== "cancelled");
  for (const rule of EXAM_ORDER_RULES) {
    if (!EYE_SIDES.some((side) => rule.has(content.exam?.[side] || {}))) continue;
    const ordered = activeOrders.some((order) => rule.codes.includes(order.code) || rule.names.some((name) => String(order.name || "").includes(name)));
    if (!ordered) low("exam_order_missing", `${rule.label}の検査値がありますが、検査のオーダーがありません（算定漏れの可能性）。`, "content.orders");
  }
  return { blockers, warnings };
}

// 眼鏡・CL を発行するときの値の整合。発行しない（issue=false）なら何も見ない。
export function evaluateOpticalPrescription(optical = {}) {
  if (!optical?.issue) return [];
  const problems = [];
  const push = (code, field, message) => problems.push({ code, field: `content.optical${field}`, message });
  if (!optical.type) push("optical_type_missing", ".type", "眼鏡・CL の種類が未選択です。");
  for (const side of EYE_SIDES) {
    const value = optical[side] || {};
    const label = side === "od" ? "右眼" : "左眼";
    if (!Number.isFinite(value.sphere)) push("optical_sphere_missing", `.${side}.sphere`, `${label}の球面度数（S）が未入力です。`);
    const hasCylinder = Number.isFinite(value.cylinder) && value.cylinder !== 0;
    if (hasCylinder !== Number.isFinite(value.axis)) push("optical_axis_mismatch", `.${side}.axis`, `${label}の円柱度数（C）と軸（Ax）はそろえて入力してください。`);
    if (optical.type === "contact" && (!Number.isFinite(value.bc) || !Number.isFinite(value.dia))) {
      push("optical_cl_fit_missing", `.${side}.bc`, `${label}のベースカーブ（BC）と直径（DIA）が必要です。`);
    }
  }
  if (optical.type === "glasses" && !Number.isFinite(optical.pd)) push("optical_pd_missing", ".pd", "瞳孔間距離（PD）が未入力です。");
  return problems;
}

// 紙に載せる職員の氏名。設定の「印刷用の氏名」があればそれを、なければ表示名の末尾の
// 役割の括弧（「院長（管理者・医師）」の「（管理者・医師）」）を除いた名前を使う。
export function printableStaffName(displayName = "", printName = "") {
  const explicit = String(printName || "").trim();
  if (explicit) return explicit;
  const name = String(displayName || "").trim();
  const stripped = name.replace(/\s*[（(][^（）()]*[）)]\s*$/u, "").trim();
  return stripped || name;
}

export * from "./document-text.js";
export * from "./exam-records.js";
export * from "./reception.js";
export * from "./reference-ranges.js";
export * from "./voice-numbers.js";
export * from "./voice-sides.js";
export * from "./voice-repeats.js";
