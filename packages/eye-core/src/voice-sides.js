// 音声の下書きの左右の見張り（2026-12-07 オーナー判断。AI の指示だけでは、メモの左右と違う会話の内容が add に入ることがあった）。
// 今の記載（current）が片方の眼だけ（右だけ・左だけ）を書いている欄で、add の文が反対の眼だけを書いていれば、
// その文を add から外して、その欄の conflicts（要確認）へ移す。理由は「今の記載（右）と左右が違います」。
// 決まった規則だけで判断する（AI は使わない）。両眼（両・左右）や、両方の眼を書いた文は動かさない。

const RIGHT = /右|(?<![A-Za-z])(?:R|OD)(?![A-Za-z])/u;
const LEFT = /左|(?<![A-Za-z])(?:L|OS)(?![A-Za-z])/u;
const BOTH = /両|左右/u;
const MAX_CONFLICTS = 10;

// 文に出てくる眼: "R"（右だけ）・"L"（左だけ）・"both"（両眼・両方）・""（書いていない）
export function voiceTextSide(text) {
  const value = String(text ?? "").normalize("NFKC");
  if (!value.trim()) return "";
  if (BOTH.test(value)) return "both";
  const right = RIGHT.test(value);
  const left = LEFT.test(value);
  if (right && left) return "both";
  return right ? "R" : left ? "L" : "";
}

// 文に分ける（「。」と改行で。区切りの記号は文に残す）
function sentencesOf(text) {
  return String(text ?? "").match(/[^。\n]+[。]?|\n/gu)?.filter((part) => part.trim()) || [];
}

// draft: normalizeVoiceDraft の形（欄ごとに { add, conflicts, unchanged, evidence }）、fields: { <欄>: { current } }。
// 戻り値: { draft（直したもの。元は変えない）, moved: [{ field, text, side }] }
export function guardVoiceDraftSides(draft, fields) {
  const moved = [];
  if (!draft || !fields) return { draft, moved };
  const next = { ...draft };
  for (const [field, value] of Object.entries(fields)) {
    const item = draft[field];
    if (!item || typeof item.add !== "string" || !item.add) continue;
    const side = voiceTextSide(value?.current);
    if (side !== "R" && side !== "L") continue;
    const opposite = side === "R" ? "L" : "R";
    const keep = [];
    const conflicts = [...(item.conflicts || [])];
    for (const sentence of sentencesOf(item.add)) {
      if (voiceTextSide(sentence) === opposite && conflicts.length < MAX_CONFLICTS) {
        const text = sentence.trim();
        conflicts.push({ text, reason: `今の記載（${side === "R" ? "右" : "左"}）と左右が違います` });
        moved.push({ field, text, side: opposite });
      } else {
        keep.push(sentence);
      }
    }
    if (keep.length === sentencesOf(item.add).length) continue;
    const add = keep.join("").replace(/^\s+|\s+$/gu, "");
    next[field] = { ...item, add, conflicts, unchanged: false };
  }
  return { draft: next, moved };
}
