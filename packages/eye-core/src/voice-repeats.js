// 音声の下書きの繰り返しの見張り（2026-12-08 オーナー判断: 「Do カルテ：する」を選んだら、前回と同じ内容は必ず出さない）。
// add の文のうち、土台の文とほぼ同じものを add から外す。土台は今の記載（current）。Do カルテなら前回の記載（previous）も。
// 決まった規則だけで判断する（AI は使わない）。空白・句読点・記号を除いて比べ、
// - 4 字以上で土台の中にそのまま含まれる文、または
// - 2 字ずつの重なり（Dice 係数）が 0.85 以上の文
// を繰り返しとみなす。数字や左右が 1 つでも違えば重なりは下がるので、変わったところは残る。

const MIN_CHARS = 4;
const SIMILAR = 0.85;

// 比べるための形（NFKC・空白・句読点・記号を除く）
export function voiceCompareText(text) {
  return String(text ?? "").normalize("NFKC").replace(/[\s、。,.・:：;；「」『』()（）\[\]【】!！?？\-–—~〜/]/gu, "");
}

function sentencesOf(text) {
  return String(text ?? "").match(/[^。\n]+[。]?|\n/gu)?.filter((part) => part.trim()) || [];
}

function bigrams(text) {
  const grams = new Map();
  for (let index = 0; index < text.length - 1; index += 1) {
    const gram = text.slice(index, index + 2);
    grams.set(gram, (grams.get(gram) || 0) + 1);
  }
  return grams;
}

// 2 字ずつの重なり（0〜1）
export function voiceTextSimilarity(left, right) {
  const a = bigrams(voiceCompareText(left));
  const b = bigrams(voiceCompareText(right));
  const total = [...a.values()].reduce((sum, count) => sum + count, 0) + [...b.values()].reduce((sum, count) => sum + count, 0);
  if (!total) return 0;
  let shared = 0;
  for (const [gram, count] of a) shared += Math.min(count, b.get(gram) || 0);
  return (2 * shared) / total;
}

function isRepeat(sentence, base) {
  const text = voiceCompareText(sentence);
  if (text.length < MIN_CHARS) return false;
  if (voiceCompareText(base.join("\n")).includes(text)) return true;
  return base.some((baseText) => sentencesOf(baseText).some((baseSentence) => voiceTextSimilarity(sentence, baseSentence) >= SIMILAR));
}

// draft: normalizeVoiceDraft の形、fields: { <欄>: { current, previous } }、doChart: 前回の記載も土台にするか。
// 戻り値: { draft（直したもの。元は変えない）, removed: [{ field, text }] }。add が空になった欄は unchanged にする。
export function guardVoiceDraftRepeats(draft, fields, { doChart = false } = {}) {
  const removed = [];
  if (!draft || !fields) return { draft, removed };
  const next = { ...draft };
  for (const [field, value] of Object.entries(fields)) {
    const item = draft[field];
    if (!item || typeof item.add !== "string" || !item.add) continue;
    const base = [value?.current, doChart ? value?.previous : ""].map((text) => String(text ?? "").trim()).filter(Boolean);
    if (!base.length) continue;
    const sentences = sentencesOf(item.add);
    const keep = sentences.filter((sentence) => {
      if (!isRepeat(sentence, base)) return true;
      removed.push({ field, text: sentence.trim() });
      return false;
    });
    if (keep.length === sentences.length) continue;
    const add = keep.join("").replace(/^\s+|\s+$/gu, "");
    next[field] = { ...item, add, ...(add ? {} : { unchanged: !(item.conflicts || []).length }) };
  }
  return { draft: next, removed };
}
