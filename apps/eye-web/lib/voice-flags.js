// 音声の下書きの文に印を付ける（左右・否定・数値）。AI ではなく決まった規則で付ける（2026-11 オーナー判断）。
// 取り違えやすいところ（右と左、「ある」と「ない」、数字）を医師が目で確かめやすくするための目印で、意味の判定はしない。
// - 左右: 右眼・左眼・両眼・右目・左右・右側など、単独の「右」「左」、R/L/OD/OS/OU/Rt/Lt（英字の単語として独立しているとき）。
//   「両」は 両眼・両目・両側・両方 のときだけ（「両親」などは付けない）。
// - 否定: なし・無し・ありません・認めず・陰性・ない・なく・ません・ず など。
//   「少ない」「危ない」「すみません」などの否定でない言い回しは付けない。
// - 数値: 視力（0.8・1.2・(1.0)）、眼圧（15 mmHg）、度数（-3.00D・S-1.25・C-0.5・Ax180）、回数・日数・週・か月（1日4回・7日分・2週間後・週2回・3か月）。
//   漢数字は単位があるときだけ（二週間・一日四回）。
// 重なったときは長い方を残す（「右眼圧15」は 右眼 と 15 に分かれる）。

export const FLAG_KINDS = Object.freeze(["side", "negation", "number"]);
export const FLAG_LABELS = Object.freeze({ side: "左右", negation: "否定", number: "数値" });

const KANJI_DIGIT = "〇一二三四五六七八九十百半";
const UNIT = "(?:mmHg|ｍｍＨｇ|μm|um|mm|D(?![A-Za-z])|ディオプター|回|滴|錠|本|包|枚|日分|日間|日後|日|週間後|週間|週後|週|か月後|ヶ月後|ケ月後|カ月後|ヵ月後|か月|ヶ月|ケ月|カ月|ヵ月|月後|年後|年|時間|時|分|秒|%|％|度|歳|才|mg|ml|mL|cc)";
// 漢数字のあとに付く単位（「十分」「一緒」などを数値にしないよう、分・時・度などは入れない）
const KANJI_UNIT = "(?:回|滴|錠|本|日分|日間|日後|日|週間後|週間|週後|週|か月後|ヶ月後|ケ月後|カ月後|か月|ヶ月|ケ月|カ月|年後|年|歳)";
const NUM = "[0-9０-９]+(?:[.．][0-9０-９]+)?";
const SIGN = "[+＋\\-−－±]";

const RULES = [
  // 左右
  { kind: "side", pattern: /右眼|左眼|両眼|右目|左目|両目|右側|左側|両側|両方|左右|右|左/gu },
  { kind: "side", pattern: /(?<![A-Za-z])(?:OD|OS|OU|Rt|Lt|R|L)(?![A-Za-z])/gu },
  // 否定（言い切り・丁寧・書き言葉）
  { kind: "negation", pattern: /異常なし|変化なし|著変なし|所見なし|なし|無し|無い|無く|ありませんでした|ありません|認めず|認めない|認めません|見られず|みられず|陰性|否定的|否定|（[-−－]）|\([-−－]\)/gu },
  // 「ない」「なく」「ません」: 動詞・形容詞の否定。否定でない言い回し（少ない・危ない・しかない・すみません）は外す
  {
    kind: "negation",
    pattern: /(?<=[ぁ-んァ-ヶ一-龠々])(?:なかった|ないです|ない|なく|ません(?:でした)?)/gu,
    exclude: (text, index, value) => {
      const before = text.slice(Math.max(0, index - 4), index);
      if (value.startsWith("ません")) return /(?:すみ|すい)$/u.test(before);
      return /(?:少|危|切|汚|幼|頼り|情け|勿体|もったい|あぶ|すく|おさ|せつ|きた|しか)$/u.test(before);
    }
  },
  { kind: "negation", pattern: /変わらず|(?<=[ぁ-ん一-龠])(?:せず|出ず|取れず|使わず|見えず)/gu },
  // 数値（前に記号・略号が付く度数、単位付きの数、週N回、視力の括弧書き、裸の数）
  { kind: "number", pattern: new RegExp(`(?:Ax|AX|ax|A|S|C)\\s?${SIGN}?${NUM}(?:\\s?D(?![A-Za-z]))?`, "gu"), letters: true },
  { kind: "number", pattern: new RegExp(`(?:${NUM}|[${KANJI_DIGIT}]+)?(?:週|月|日)(?:${NUM}|[${KANJI_DIGIT}]+)回`, "gu") },
  { kind: "number", pattern: new RegExp(`[(（]${NUM}[)）]`, "gu") },
  { kind: "number", pattern: new RegExp(`${SIGN}?${NUM}(?:\\s?(?:〜|~|～|-|から)\\s?${NUM})?\\s?${UNIT}?`, "gu"),
    // 英字の続き（HbA1c・OCT2 など）は付けない。OD・OS・OU・R・L の直後（OD1.2）は付ける
    exclude: (text, index) => {
      const head = text.slice(0, index);
      if (/[0-9.．]$/u.test(head)) return true;
      return /[A-Za-z]$/u.test(head) && !/(?:^|[^A-Za-z])(?:OD|OS|OU|R|L)$/u.test(head);
    }
  },
  { kind: "number", pattern: new RegExp(`[${KANJI_DIGIT}]+${KANJI_UNIT}(?:[${KANJI_DIGIT}]+回)?`, "gu") }
];

// 文の中の印の場所。[{ start, end, kind, text }]（重なりなし・前から順）
export function findFlags(text) {
  const source = String(text || "");
  const found = [];
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    for (const match of source.matchAll(rule.pattern)) {
      const value = match[0].replace(/\s+$/u, "");
      if (!value) continue;
      // 略号付きの度数は、前が英字（OCT など）のときは付けない
      if (rule.letters && /[A-Za-z]/u.test(source[match.index - 1] || "")) continue;
      if (rule.exclude?.(source, match.index, value)) continue;
      found.push({ start: match.index, end: match.index + value.length, kind: rule.kind, text: value });
    }
  }
  // 長い方・前の方を優先して、重ならないものだけ残す
  found.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const kept = [];
  for (const item of found) {
    if (kept.some((other) => item.start < other.end && other.start < item.end)) continue;
    kept.push(item);
  }
  return kept.sort((a, b) => a.start - b.start);
}

// 画面に出す区切り。[{ text, kind }]（kind は null か side/negation/number）。つなげると元の文に戻る
export function flagSegments(text) {
  const source = String(text || "");
  const segments = [];
  let at = 0;
  for (const flag of findFlags(source)) {
    if (flag.start > at) segments.push({ text: source.slice(at, flag.start), kind: null });
    segments.push({ text: source.slice(flag.start, flag.end), kind: flag.kind });
    at = flag.end;
  }
  if (at < source.length) segments.push({ text: source.slice(at), kind: null });
  return segments;
}

// 種類ごとの数（下書きの欄の横に「左右 2・否定 1」と出す）
export function flagCounts(text) {
  const counts = { side: 0, negation: 0, number: 0 };
  for (const flag of findFlags(text)) counts[flag.kind] += 1;
  return counts;
}
