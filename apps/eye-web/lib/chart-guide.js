// カルテガイド（トプコンの「記入状況でボタンの色が変わる」）。中央の見出しの下に、項目ごとの記入状況を出す。
// state: done（入力済み）・warn（要確認）・todo（未入力）。target は押したときに移る欄の id。
// category は押したときに右のオーダー欄で選ぶ区分（処方 → 投薬、処置 → 処置）、field は開いてカーソルを入れる追加の欄。

import { isCarriedOver, prescriptionEntryProblems } from "@halunasu/eye-core";
import { hasExamValues } from "./exam-record.js";

const SIDES = ["od", "os"];

// 文字列・数値の入った値が 1 つでもあるか（所見の木を見る）
export function anyText(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.some(anyText);
  if (typeof value === "object") return Object.values(value).some(anyText);
  return false;
}


export const GUIDE_STATE_LABELS = Object.freeze({ done: "入力済み", warn: "要確認", todo: "未入力" });

export function chartGuide(content = {}, { profile = null, confirmations = null } = {}) {
  const exam = content.exam || {};
  const examFilled = SIDES.some((side) => hasExamValues(exam[side])) || (content.examRecords || []).length > 0;
  const examPending = confirmations ? SIDES.some((side) => !confirmations[side] && hasExamValues(exam[side])) : false;
  const rx = (content.prescriptions || []).filter((row) => row.kind !== "comment");
  const orders = (content.orders || []).filter((row) => row.kind !== "comment" && row.status !== "cancelled");
  // 用法・数量（注射は回数）の未入力。確定前の警告一覧と同じ判定（eye-core）で、件数もそろえる
  const entryMissing = prescriptionEntryProblems(content.prescriptions || []).length;
  const carried = rx.some((row) => row.carriedOver);
  // 前回から写したままの欄は、触るか「このまま」を押すまで ✓ にしない（要確認）
  const carriedState = (keys, filled) => (!filled ? "todo" : keys.some((key) => isCarriedOver(content, key)) ? "warn" : "done");
  const carriedHint = (keys) => (keys.some((key) => isCarriedOver(content, key)) ? "前回から写したまま" : "");
  const planned = orders.some((row) => row.status === "planned");
  const activeDx = (profile?.diagnoses || []).filter((item) => item.status !== "resolved");
  const next = content.nextVisit || {};
  return [
    { id: "complaint", label: "主訴", target: "sec-findings", state: anyText(content.chiefComplaint) ? "done" : carriedState(["findingsText"], anyText(content.findingsText)), hint: anyText(content.chiefComplaint) ? "" : carriedHint(["findingsText"]) },
    { id: "exam", label: "検査", target: "sec-exam", state: !examFilled ? "todo" : examPending ? "warn" : "done", hint: examPending ? "検査値が未確認" : "" },
    { id: "findings", label: "所見", target: "sec-findings", state: carriedState(["findings", "sketches"], anyText(content.findings) || (content.sketches || []).length > 0), hint: carriedHint(["findings", "sketches"]) },
    { id: "diagnosis", label: "病名", target: "", state: activeDx.length ? "done" : "todo", hint: "" },
    { id: "rx", label: "処方", target: "sec-acts", category: "drug", state: !rx.length ? "todo" : entryMissing || carried ? "warn" : "done", hint: entryMissing ? `用法・数量・回数の未入力 ${entryMissing}件` : carried ? "引き継ぎが未確認" : "", count: entryMissing },
    { id: "orders", label: "処置", target: "sec-acts", category: "procedure", state: !orders.length ? "todo" : planned ? "warn" : "done", hint: planned ? "予定のまま" : "" },
    { id: "plan", label: "方針", target: "field-plan", field: "plan", state: carriedState(["plan", "assessment"], anyText(content.plan)), hint: carriedHint(["plan", "assessment"]) },
    { id: "next", label: "次回", target: "sec-next-visit", state: carriedState(["nextVisit"], Boolean(next.intervalWeeks || next.date || (next.planItems || []).length)), hint: carriedHint(["nextVisit"]) }
  ];
}
