// 処方の束（Rp）の 1 行表示。確認が済んだ束は「両 1日4回 3本 院外」の 1 行で出し、押すと入力欄に開く。
// 要確認（用法・数量・回数の未入力、点眼・眼軟膏の眼の指定なし、薬剤名なし、引継の未確認）の束は開いたままにする。
// group は eye-core の groupRps の 1 つ（head・items・comments）。

import { prescriptionEntryProblems } from "@halunasu/eye-core";
import { displayDrugName } from "./drug-name.js";

const TOPICAL_KINDS = new Set(["eye_drop", "eye_ointment"]);
const EYE_SHORT = { od: "R", os: "L", ou: "両" };

const rowsOf = (group) => (group?.items || []).map(({ row }) => row);

// 開いたままにする（1 行にしない）束か
export function rpNeedsReview(group) {
  const items = rowsOf(group);
  if (!items.length) return true;
  if (items.some((row) => row.carriedOver)) return true;
  if (items.some((row) => !String(row.name || "").trim())) return true;
  const head = group.head || {};
  if (TOPICAL_KINDS.has(head.kind) && !head.eye) return true;
  return prescriptionEntryProblems(items).length > 0;
}

function quantityText(row) {
  if (row.issued === false || !(Number(row.quantity) > 0)) return "";
  return `${row.quantity}${row.unit || ""}`;
}

// 束で共通の項目（眼・用法・数量・日数・院内外）。薬が 1 つなら数量もここに入れる。注射は回数だけ
export function rpSummary(group) {
  const head = group?.head || {};
  const items = rowsOf(group);
  if (head.kind === "injection") {
    const count = head.days ?? head.quantity;
    return [EYE_SHORT[head.eye] || "", Number(count) > 0 ? `${count}回` : ""].filter(Boolean).join(" ");
  }
  return [
    EYE_SHORT[head.eye] || "",
    head.timesPerDay ? `1日${head.timesPerDay}回` : "",
    String(head.usage || "").trim(),
    items.length === 1 ? quantityText(items[0]) : "",
    Number(head.days) > 0 ? `${head.days}日` : "",
    head.route === "inside" ? "院内" : "院外"
  ].filter(Boolean).join(" ");
}

// 1 行の中の薬の名前（2 剤以上なら名前ごとに数量を添える。今回出さない薬は印を付ける）
export function rpItemLabels(group) {
  const items = rowsOf(group);
  return items.map((row) => {
    const name = displayDrugName(row.name) || "（薬剤名なし）";
    const quantity = items.length > 1 ? quantityText(row) : "";
    return `${row.issued === false ? "（今回なし）" : ""}${name}${quantity ? ` ${quantity}` : ""}`;
  });
}
