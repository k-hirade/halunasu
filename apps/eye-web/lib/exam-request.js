// 検査依頼（カルテの［検査依頼］）の選び方。描画から切り離した小道具（node のテストから読む）。
// - 開いたときは、前回の確定カルテの検査（取消以外）を、前回の眼のまま選んでおく（今日すでに予定のものは除く）。
// - 眼は項目ごとに持つ（右だけ視野、両眼で眼圧など）。確認の行は「項目（眼）」の組で並べる。

export const EXAM_REQUEST_EYES = Object.freeze([["od", "右眼"], ["os", "左眼"], ["ou", "両眼"]]);
const EYE_NAMES = Object.fromEntries(EXAM_REQUEST_EYES);

// 依頼できる項目（院内カタログの検査と散瞳）
export function examRequestItems(catalog = []) {
  return catalog.filter((item) => item.kind === "exam" || item.code === "dilation");
}

// 前回の検査から最初の選択を作る。返り値は Map（code → 眼）。
export function initialExamPicks(exams = [], previousOrders = [], plannedCodes = new Set()) {
  const known = new Set(exams.map((item) => item.code));
  const picks = new Map();
  for (const order of previousOrders || []) {
    if (!order || order.kind === "comment" || order.status === "cancelled" || !order.code) continue;
    if (!known.has(order.code) || plannedCodes.has(order.code) || picks.has(order.code)) continue;
    picks.set(order.code, EYE_NAMES[order.eye] ? order.eye : "ou");
  }
  return picks;
}

// 依頼する行（カタログの項目＋眼）。眼の要らない項目は眼を空にする。
export function examRequestRows(exams = [], picks = new Map()) {
  return exams.filter((item) => picks.has(item.code)).map((item) => ({ ...item, eye: item.requiresEye === false ? "" : picks.get(item.code) || "ou" }));
}

// 確認の行: 「視力検査（両眼）・静的視野検査（右眼）」
export function examRequestSummary(rows = []) {
  return rows.map((row) => (row.eye ? `${row.name}（${EYE_NAMES[row.eye]}）` : row.name)).join("・");
}
