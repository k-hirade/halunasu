// 過去カルテから今日のカルテへの複写（デジカルの「Do」、トプコンのドラッグ＆ドロップ）。
// 決まり（眼科で変えたところ。2026-11 オーナー判断）
// - Do（履歴カードの［Do］）は「文章と処方」「文章だけ」「処方だけ」。文章は 主訴・現病歴・評価・方針・説明同意。
//   診察してから書く 所見の自由記載・眼別所見・シェーマは Do で写さない（各欄の「前回と同じ」で入れる）。
// - 入力済みの欄には末尾に足す（改行で区切る）。同じ文がもうあれば足さない。
// - 何も増えなかったときは added: false と、今のカルテをそのまま返す（「追加なし」と知らせ、未保存にしない）。
// - changed は中身が変わった欄（画面で数秒光らせる）。元に戻すは複写の前の内容をそのまま戻す（画面側）。
// - 処方は同じ薬（薬剤名＋眼）を重ねない。写した処方は「前回からの引き継ぎ」（確認前）として入る。
// - オーダーは新しい予定として入れる（実施の記録は写さない）。同じ項目・同じ眼が今日すでにあれば重ねない。
// - Rp は今日のカルテの中で新しい rpId に振り直す（同じ Rp を 2 回入れても混ざらないように）。
// - シェーマは最大 8 枚。

import { applyPartCopy } from "./chart-dnd.js";

const SIDES = ["od", "os"];
const COPYABLE_FINDING_KEYS = ["anterior", "lens", "fundus", "other"];
const MAX_SKETCHES = 8;

const stamp = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function setFinding(content, side, key, value) {
  return { ...content, findings: { ...content.findings, [side]: { ...content.findings[side], [key]: value } } };
}

function rekeyer() {
  const base = stamp();
  const ids = new Map();
  return (row) => {
    if (!row.rpId) return { ...row };
    if (!ids.has(row.rpId)) ids.set(row.rpId, `rp_${base}_${ids.size}`);
    return { ...row, rpId: ids.get(row.rpId) };
  };
}

const rxKey = (row) => `${row.name}|${row.eye || ""}`;
const orderKey = (row) => `${row.procedureCode || row.code || row.name}|${row.eye || ""}`;

// 処方の行（コメント行を含む）を足す。legacy（rpId の無い行）は 1 行 1 Rp のまま。
function addPrescriptions(current, sourceRows, notes) {
  const existing = new Set((current.prescriptions || []).filter((row) => row.kind !== "comment").map(rxKey));
  const items = sourceRows.filter((row) => row.kind !== "comment");
  const added = items.filter((row) => !existing.has(rxKey(row)));
  const rps = new Set(added.map((row) => row.rpId).filter(Boolean));
  const rows = sourceRows.filter((row) => added.includes(row) || (row.kind === "comment" && rps.has(row.rpId)));
  const rekey = rekeyer();
  if (added.length < items.length) notes.push("同じ処方はすでにあるため重ねていません。");
  return {
    content: {
      ...current,
      prescriptions: [...(current.prescriptions || []), ...rows.map((row) => (row.kind === "comment" ? rekey(row) : { ...rekey(row), carriedOver: true }))]
    },
    count: added.length
  };
}

function addOrders(current, sourceRows, notes) {
  const existing = new Set((current.orders || []).filter((row) => row.kind !== "comment" && row.status !== "cancelled").map(orderKey));
  const items = sourceRows.filter((row) => row.kind !== "comment" && row.status !== "cancelled");
  const added = items.filter((row) => !existing.has(orderKey(row)));
  const rps = new Set(added.map((row) => row.rpId).filter(Boolean));
  const rows = sourceRows.filter((row) => added.includes(row) || (row.kind === "comment" && rps.has(row.rpId)));
  const rekey = rekeyer();
  const base = stamp();
  if (added.length < items.length) notes.push("同じ検査・処置はすでにあるため重ねていません。");
  return {
    content: {
      ...current,
      orders: [...(current.orders || []), ...rows.map((row, index) => {
        const { statusChangedAt, statusChangedBy, sourceEncounterId, ...rest } = rekey(row);
        return row.kind === "comment"
          ? { ...rest, orderId: `ord_${base}${index}` }
          : { ...rest, orderId: `ord_${base}${index}`, status: "planned", statusChangedAt: "", statusChangedBy: null };
      })]
    },
    count: added.length
  };
}

function addSketches(current, sketches, { strokes = true } = {}) {
  const existing = new Set((current.sketches || []).map((sketch) => sketch.sketchId));
  const room = Math.max(0, MAX_SKETCHES - (current.sketches || []).length);
  const added = sketches
    .filter((sketch) => strokes ? !existing.has(sketch.sketchId) : true)
    .slice(0, room)
    .map((sketch, index) => (strokes ? { ...sketch } : { ...sketch, sketchId: `sk_${stamp()}${index}`, strokes: [] }));
  return { content: { ...current, sketches: [...(current.sketches || []), ...added] }, count: added.length, full: sketches.length > room };
}

// 文を足す。空ならそのまま入れ、入力済みなら改行で区切って末尾に足す。同じ文がもうあれば足さない。
export function appendText(current, incoming) {
  const add = String(incoming || "");
  if (!add.trim()) return current || "";
  const now = String(current || "");
  if (!now.trim()) return add;
  if (now.includes(add.trim())) return now;
  return `${now}${now.endsWith("\n") ? "" : "\n"}${add}`;
}

// Do の文章（主訴・現病歴・評価・方針・説明同意）。足した欄の数（入力済みの欄に足した数）を返す
const DO_TEXT_KEYS = ["chiefComplaint", "history", "assessment", "plan"];
function addDoText(current, source) {
  let next = current;
  let appended = 0;
  for (const key of DO_TEXT_KEYS) {
    const value = appendText(next[key], source[key]);
    if (value === (next[key] || "")) continue;
    if (String(next[key] || "").trim()) appended += 1;
    next = { ...next, [key]: value };
  }
  const from = source.counselling || {};
  if (Object.values(from).some((value) => (Array.isArray(value) ? value.length : Boolean(value)))) {
    const now = next.counselling || {};
    const merged = {
      ...now,
      topics: [...new Set([...(now.topics || []), ...(from.topics || [])])],
      ...(from.recipient && !now.recipient ? { recipient: from.recipient } : {}),
      ...(from.consent && !now.consent ? { consent: from.consent } : {}),
      note: appendText(now.note, from.note)
    };
    if (!merged.topics.length) delete merged.topics;
    if (!merged.note) delete merged.note;
    if (JSON.stringify(merged) !== JSON.stringify(now)) {
      if (String(now.note || "").trim() && merged.note !== now.note) appended += 1;
      next = { ...next, counselling: merged };
    }
  }
  return { content: next, appended };
}

// 前回と同じ（眼別所見）。部位ごとに足す（C/D 比・隅角は測り直すので写さない）
function addFindings(current, source) {
  let next = current;
  let appended = 0;
  for (const side of SIDES) {
    for (const key of COPYABLE_FINDING_KEYS) {
      const before = next.findings?.[side]?.[key] || "";
      const value = appendText(before, source.findings?.[side]?.[key]);
      if (value === before) continue;
      if (before.trim()) appended += 1;
      next = setFinding(next, side, key, value);
    }
  }
  const general = appendText(next.findings?.general, source.findings?.general);
  if (general !== (next.findings?.general || "")) {
    if (String(next.findings?.general || "").trim()) appended += 1;
    next = { ...next, findings: { ...next.findings, general } };
  }
  return { content: next, appended };
}

// Do のメニュー（履歴カードの［Do］と D キー）
export const DO_MODES = Object.freeze([
  { kind: "do-all", label: "文章と処方" },
  { kind: "do-text", label: "文章だけ" },
  { kind: "do-rx", label: "処方だけ" }
]);

// kind:
//   "do-all"  Do の「文章と処方」（主訴・現病歴・評価方針・説明同意＋処方）
//   "do-text" Do の「文章だけ」。"left"（主訴・所見の列へのドロップ）も同じ
//   "do-rx"   Do の「処方だけ」
//   "right"   処置・行為の列へのドロップ（処方・オーダー）
//   "rx"     処方の Rp 1 つ（rows を渡す）
//   "orders" オーダーの Rp 1 つ（rows を渡す）
//   "sketch" シェーマ 1 枚（sketch を渡す。strokes=false で下絵だけ）
//   "text"   主訴・所見の自由記載だけ（ドラッグ）
//   "prev-text" / "prev-findings" / "prev-sketches"  各欄の「前回と同じ」（自由記載・眼別所見・シェーマ）
//   "finding" 眼別所見の部位 1 つ（payload.part）、"plan" 方針（左の診療履歴からのドラッグ。lib/chart-dnd.js）
export function applyCopy(current, source = {}, kind, payload = {}) {
  if (kind === "finding" || kind === "plan") {
    const part = applyPartCopy(current, source, kind, payload);
    return finish(current, part.content, part.label, part.note ? [part.note] : []);
  }
  let next = current;
  const notes = [];
  let label = "";
  let appended = 0;
  const text = () => {
    const result = addDoText(next, source);
    next = result.content;
    appended += result.appended;
  };
  const rx = () => {
    next = addPrescriptions(next, source.prescriptions || [], notes).content;
  };
  if (kind === "do-text" || kind === "left") {
    text();
    label = "主訴・現病歴・評価方針・説明";
  } else if (kind === "do-rx") {
    rx();
    label = "処方";
  } else if (kind === "do-all") {
    text();
    rx();
    label = "主訴・現病歴・評価方針・説明と処方";
  } else if (kind === "right") {
    rx();
    next = addOrders(next, source.orders || [], notes).content;
    label = "処方・オーダー";
  } else if (kind === "rx") {
    next = addPrescriptions(next, payload.rows || [], notes).content;
    label = "処方";
  } else if (kind === "orders") {
    next = addOrders(next, payload.rows || [], notes).content;
    label = "検査・処置";
  } else if (kind === "sketch") {
    const result = addSketches(next, payload.sketch ? [payload.sketch] : [], { strokes: payload.strokes !== false });
    next = result.content;
    if (!result.count) notes.push("シェーマは 8 枚までです。");
    label = payload.strokes === false ? "シェーマ（下絵）" : "シェーマ";
  } else if (kind === "text" || kind === "prev-text") {
    if (String(next.findingsText || "").trim() && appendText(next.findingsText, source.findingsText) !== next.findingsText) appended += 1;
    next = { ...next, findingsText: appendText(next.findingsText, source.findingsText) };
    label = kind === "text" ? "主訴・所見の自由記載" : "前回の主訴・所見";
  } else if (kind === "prev-findings") {
    const result = addFindings(next, source);
    next = result.content;
    appended += result.appended;
    label = "前回の眼別の所見";
  } else if (kind === "prev-sketches") {
    const result = addSketches(next, source.sketches || []);
    next = result.content;
    if (result.full) notes.push("シェーマは 8 枚までです。");
    label = "前回のシェーマ";
  }
  if (appended) notes.unshift(`入力済みの${appended}欄には末尾に足しました。`);
  return finish(current, next, label, notes);
}

function finish(current, next, label, notes) {
  if (JSON.stringify(next) === JSON.stringify(current)) return { content: current, label, note: notes.join(""), added: false, changed: [] };
  const changed = Object.keys(next).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
  return { content: next, label, note: notes.join(""), added: true, changed };
}

// 処方・オーダーの Rp をそのまま今日のカルテへ入れる（学習リスト・セットから）。rpId は新しく振る。
export function appendRpRows(current, field, rows) {
  const rekey = rekeyer();
  const base = stamp();
  const mapped = rows.map((row, index) => {
    const keyed = rekey(row.rpId ? row : { ...row, rpId: "learn" });
    if (field === "orders") {
      const { statusChangedAt, statusChangedBy, sourceEncounterId, ...rest } = keyed;
      return row.kind === "comment" ? { ...rest, orderId: `ord_${base}${index}` } : { ...rest, orderId: `ord_${base}${index}`, status: "planned", note: rest.note || "" };
    }
    return keyed;
  });
  return { ...current, [field]: [...(current[field] || []), ...mapped] };
}
