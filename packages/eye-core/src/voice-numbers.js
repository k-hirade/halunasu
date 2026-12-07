// 音声の下書きに出てくる数値（視力・眼圧・屈折）を、今日の検査の値と照らし合わせる（AI ではなく決まった規則で）。
//
// 決まり（2026-12 オーナー判断）
// - 下書きには会話で話された数値を書いてよい。検査の欄の値と違えば「検査の値と違います（検査：右 22）」、
//   検査の欄に記録がなければ「検査の欄に記録がありません」を出す。合っている数値は返さない。
// - 調べるのは視力・眼圧・屈折に見える数値だけ（「4週後」「1日2回」「0.005%」などは調べない）。
// - 種類は直前の語（眼圧・IOP・mmHg・視力・VA・VD/VS・屈折・S/C/Ax）で、左右は直前の 右/R/OD・左/L/OS・両眼/OU で決める。
//   種類も左右も「。」と改行で切れる。種類の語が変わると、使い終わった左右は切れる（「視力 右0.7 眼圧15」の 15 は左右不明）。
// - 左右が分からない数値は、どちらかの眼の値と合えばよしとし、どちらとも違えば mismatch（eye は null）。
// - 「眼圧 15/16」のように左右の区別がない 2 つの数は 右/左 の順とみなす。
//
// exam（画面に出ている文字のまま）: { va: { R, L }, iop: { R, L }, refraction: { R, L } }
//   例: va.R = "0.3 (1.2)" / "0.3（1.2×S-1.00D）"、iop.R = "22" / "22 mmHg"、refraction.R = "S-1.25 C-0.50 Ax180"
// 戻り値: [{ text, kind: "va"|"iop"|"refraction", eye: "R"|"L"|null, examValue: string|null, status: "mismatch"|"missing", index }]
//   text は下書きの中の書かれたままの数値（index はその位置）。examValue は比べた検査の値（missing なら null）。

const EYES = ["R", "L"];

// 調べない数値（後ろにこの語が続くもの）
const NON_EXAM_UNIT = /^\s*(?:週|日|か月|ヶ月|ヵ月|カ月|箇月|月|年|歳|才|回|時|分|秒|滴|本|錠|包|枚|個|種|剤|人|名|件|倍|番|号|代|割|%|％|mg|mL|ml|cc|μg|µg|cm|mm(?!Hg)|ミリ(?!水銀)|度(?!数))/iu;

export function checkVoiceNumbers(text, exam = {}) {
  const source = normalizeNumberText(text);
  if (!source.trim()) return [];
  const table = examTable(exam);
  const mentions = findMentions(source);
  const results = [];
  for (const mention of mentions) {
    for (const problem of compareMention(mention, table)) results.push(problem);
  }
  return results;
}

// 全角の数字・記号を半角にそろえる（位置は変えない: 1 文字は 1 文字のまま）
export function normalizeNumberText(text) {
  return String(text ?? "")
    .replace(/[０-９Ａ-Ｚａ-ｚ．＋／：＝（）]/gu, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[−－–—‐]/gu, "-")
    .replace(/[ 　]/gu, " ");
}

// --- 文から数値を拾う ---

// 先頭で試す語の並び（長いもの・組み合わせを先に）
const TOKEN_PATTERNS = [
  // 文の切れ目（種類と左右を切る）
  { type: "break", re: /^(?:。|\n|\r)/u },
  // VA の (1.2×S-1.00D) の × 以降は矯正に使ったレンズの度数なので調べない
  { type: "skip", re: /^[×xX][ \t]*[^)）\s、。]*/u, when: (state) => state.kind === "va" || state.inParen },
  // 左右と種類を一度に表す語
  { type: "eye-kind", re: /^(右|左|両)眼?圧/u, kind: "iop" },
  { type: "eye-kind", re: /^(?:V\.?[ \t]?d\.?|VD)(?![A-Za-z])/u, kind: "va", eye: "R" },
  { type: "eye-kind", re: /^(?:V\.?[ \t]?s\.?|VS)(?![A-Za-z])/u, kind: "va", eye: "L" },
  { type: "eye-kind", re: /^(?:RV)(?![A-Za-z])/u, kind: "va", eye: "R" },
  { type: "eye-kind", re: /^(?:LV)(?![A-Za-z])/u, kind: "va", eye: "L" },
  // 種類
  { type: "kind", re: /^(?:眼圧|IOP|Tono|NCT|GAT)(?![A-Za-z])/iu, kind: "iop" },
  { type: "kind", re: /^(?:矯正視力|裸眼視力|視力|VA)(?![A-Za-z])/u, kind: "va" },
  { type: "kind", re: /^(?:屈折|レフ|オートレフ|ref(?:raction)?)(?![A-Za-z])/iu, kind: "refraction" },
  // 屈折の値（S/C/Ax は種類の語がなくても屈折とみなす）
  { type: "refraction", part: "sphere", re: /^(?:S|sph|球面)[ \t]*(?:=[ \t]*)?([+-][ \t]*\d+(?:\.\d+)?|\d+\.\d+)[ \t]*D?(?![\d.])/u },
  { type: "refraction", part: "cylinder", re: /^(?:C|cyl|円柱)[ \t]*(?:=[ \t]*)?([+-][ \t]*\d+(?:\.\d+)?|\d+\.\d+|0)[ \t]*D?(?![\d.])/u },
  { type: "refraction", part: "axis", re: /^(?:Ax|AX|ax|A|axis|軸)[ \t]*(?:=[ \t]*)?(\d{1,3})[ \t]*(?:°|度)?(?![\d.])/u },
  // 左右
  { type: "eye", re: /^(?:左右とも|左右共|両眼|両目|両側|OU)/u, eye: "both" },
  { type: "eye", re: /^(?:右眼|右目|右側|右)/u, eye: "R" },
  { type: "eye", re: /^(?:左眼|左目|左側|左)/u, eye: "L" },
  { type: "eye", re: /^(?:OD|Rt|R)(?![A-Za-z])/u, eye: "R", ascii: true },
  { type: "eye", re: /^(?:OS|Lt|L)(?![A-Za-z])/u, eye: "L", ascii: true },
  // 「15/16」（左右の区別がない 2 つの数）
  { type: "pair", re: /^(\d+(?:\.\d+)?)[ \t]*\/[ \t]*(\d+(?:\.\d+)?)/u },
  // 数（かっこ付きは矯正視力）
  { type: "number", re: /^([(（][ \t]*)?([+-][ \t]*)?(\d+(?:\.\d+)?)[ \t]*(p(?![A-Za-z]))?([ \t]*mmHg)?([ \t]*[)）])?/u }
];

function findMentions(source) {
  const mentions = [];
  // eyeEnd: 左右の語の終わりの位置（「右 0.7」の判定用）、refStep: 屈折の語のあとの何番目の数か（球面 → 円柱 → 軸）
  const state = { kind: null, eye: null, eyeUsed: false, eyeEnd: -1, inParen: false, refStep: 0 };
  let position = 0;
  while (position < source.length) {
    const rest = source.slice(position);
    const previous = position > 0 ? source[position - 1] : "";
    let matched = null;
    for (const pattern of TOKEN_PATTERNS) {
      if (pattern.when && !pattern.when(state)) continue;
      // 英字の語（R・L・S・C・A など）は英字の途中では読まない
      if (/[A-Za-z]/u.test(rest[0]) && /[A-Za-z]/u.test(previous)) continue;
      const match = rest.match(pattern.re);
      if (match && match[0].length) {
        matched = { pattern, match };
        break;
      }
    }
    if (!matched) {
      const char = rest[0];
      if (char === "(" || char === "（") state.inParen = true;
      if (char === ")" || char === "）") state.inParen = false;
      // ほかの数字の途中（英字に続く数字など）は数値として読まないよう、数字の並びをまとめて飛ばす
      const digits = rest.match(/^[\d.]+/u);
      position += digits ? digits[0].length : 1;
      continue;
    }
    const { pattern, match } = matched;
    const start = position;
    position += match[0].length;
    switch (pattern.type) {
      case "break":
        Object.assign(state, { kind: null, eye: null, eyeUsed: false, eyeEnd: -1, inParen: false, refStep: 0 });
        break;
      case "skip":
        break;
      case "eye-kind":
        state.kind = pattern.kind;
        state.eye = pattern.eye || (match[1] === "右" ? "R" : match[1] === "左" ? "L" : "both");
        state.eyeEnd = position;
        state.eyeUsed = false;
        state.refStep = 0;
        break;
      case "kind":
        // 使い終わった左右は、種類が変われば切る（まだ数値に使っていない左右は残す: 「右眼の眼圧 22」）
        if (state.kind !== pattern.kind && state.eyeUsed) state.eye = null;
        state.kind = pattern.kind;
        state.eyeUsed = false;
        state.refStep = 0;
        break;
      case "eye":
        state.eye = pattern.eye;
        state.eyeUsed = false;
        state.eyeEnd = position;
        state.refStep = 0;
        break;
      case "refraction": {
        const value = Number(match[1].replace(/\s+/gu, ""));
        if (!Number.isFinite(value)) break;
        if (pattern.part === "axis" && (value < 0 || value > 180)) break;
        mentions.push({ kind: "refraction", part: pattern.part, value, eye: state.eye, text: match[0].trim(), index: start });
        state.kind = "refraction";
        state.eyeUsed = true;
        state.refStep = { sphere: 1, cylinder: 2, axis: 3 }[pattern.part];
        break;
      }
      case "pair": {
        if (NON_EXAM_UNIT.test(source.slice(position))) break;
        const kind = state.kind;
        const values = [Number(match[1]), Number(match[2])];
        if (!kind || kind === "refraction" || !values.every((value) => plausible(kind, value))) break;
        // 左右が決まっていれば 2 つともその眼、なければ 右/左 の順
        const eyes = state.eye && state.eye !== "both" ? [state.eye, state.eye] : EYES;
        const secondIndex = start + match[0].lastIndexOf(match[2]);
        mentions.push({ kind, value: values[0], eye: eyes[0], text: match[1], index: start });
        mentions.push({ kind, value: values[1], eye: eyes[1], text: match[2], index: secondIndex });
        state.eyeUsed = true;
        break;
      }
      case "number": {
        const [whole, openParen, sign, digits, , mmHg, closeParen] = match;
        // 「(1.2×S-1.00D)」の × 以降を読まないよう、閉じていないかっこを覚える
        if (openParen && !closeParen) state.inParen = true;
        if (closeParen) state.inParen = false;
        if (NON_EXAM_UNIT.test(source.slice(position)) && !mmHg) break;
        const value = Number(`${sign ? sign.replace(/\s+/gu, "") : ""}${digits}`);
        let kind = mmHg ? "iop" : state.kind;
        // 種類の語がなくても、左右の語のすぐあとの小数（右 0.7・R 0.7）・かっこ付きの小数（(1.2)）は視力とみなす
        const rightAfterEye = state.eye && !state.eyeUsed && state.eyeEnd >= 0 && /^[\s:=は：がの]*$/u.test(source.slice(state.eyeEnd, start));
        if (!kind && !sign && /\./u.test(digits) && (openParen || rightAfterEye)) kind = "va";
        if (!kind) break;
        if (kind === "refraction") {
          // 屈折の語のあとの数: 符号付きは 球面 → 円柱 の順、そのあとの符号なしの整数は軸
          let part = null;
          if (sign && state.refStep === 0) part = "sphere";
          else if (sign && state.refStep === 1) part = "cylinder";
          else if (!sign && state.refStep === 2 && /^\d{1,3}$/u.test(digits) && value <= 180) part = "axis";
          if (!part) break;
          mentions.push({ kind, part, value, eye: state.eye, text: whole.trim(), index: start });
          state.refStep = { sphere: 1, cylinder: 2, axis: 3 }[part];
          state.eyeUsed = true;
          break;
        }
        if (sign || !plausible(kind, value)) break;
        mentions.push({ kind, value, eye: state.eye, text: whole.replace(/^[(（]\s*|\s*[)）]$/gu, "").trim(), index: start + (openParen ? openParen.length : 0) });
        state.eyeUsed = true;
        break;
      }
      default:
        break;
    }
  }
  return mentions;
}

function plausible(kind, value) {
  if (!Number.isFinite(value)) return false;
  if (kind === "iop") return value >= 1 && value <= 80;
  if (kind === "va") return value > 0 && value <= 2.5;
  return true;
}

// --- 検査の値 ---

function examTable(exam = {}) {
  const table = { va: {}, iop: {}, refraction: {} };
  for (const eye of EYES) {
    const va = examText(exam?.va?.[eye]);
    table.va[eye] = va ? { text: va, values: vaValues(va) } : null;
    const iop = examText(exam?.iop?.[eye]);
    table.iop[eye] = iop ? { text: iop, values: iopValues(iop) } : null;
    const refraction = examText(exam?.refraction?.[eye]);
    table.refraction[eye] = refraction ? { text: refraction, values: refractionValues(refraction) } : null;
  }
  return table;
}

function examText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

// "0.3 (1.2)"・"0.3（1.2×S-1.00D）"・"1.0p" → [0.3, 1.2]（× 以降のレンズ度数は除く）
function vaValues(text) {
  const cleaned = normalizeNumberText(text).replace(/[×xX][^)）\s]*/gu, " ");
  return [...cleaned.matchAll(/(?<![\d.+-])(\d+(?:\.\d+)?)(?![\d.])/gu)].map((match) => Number(match[1])).filter((value) => plausible("va", value));
}

function iopValues(text) {
  return [...normalizeNumberText(text).matchAll(/(?<![\d.])(\d+(?:\.\d+)?)(?![\d.])/gu)].map((match) => Number(match[1])).filter((value) => plausible("iop", value));
}

// "S-1.25 C-0.50 Ax180" → { sphere: -1.25, cylinder: -0.5, axis: 180 }。S のない "-1.25" は球面とみなす。
function refractionValues(text) {
  const source = normalizeNumberText(text);
  const pick = (re) => {
    const match = source.match(re);
    return match ? Number(match[1].replace(/\s+/gu, "")) : null;
  };
  const sphere = pick(/(?:S|sph|球面)\s*=?\s*([+-]?\s*\d+(?:\.\d+)?)/u) ?? pick(/^\s*([+-]\s*\d+(?:\.\d+)?)/u);
  const cylinder = pick(/(?:C|cyl|円柱)\s*=?\s*([+-]?\s*\d+(?:\.\d+)?)/u);
  const axis = pick(/(?:Ax|AX|ax|A|axis|軸)\s*=?\s*(\d{1,3})/u);
  return { sphere, cylinder, axis };
}

// --- 照らし合わせ ---

function compareMention(mention, table) {
  const eyes = mention.eye === "both" ? EYES : mention.eye ? [mention.eye] : null;
  const base = { text: mention.text, kind: mention.kind, index: mention.index };
  if (!eyes) {
    // 左右が分からない: どちらかの眼と合えばよい
    const records = EYES.map((eye) => table[mention.kind][eye]).filter(Boolean);
    if (!records.length) return [{ ...base, eye: null, examValue: null, status: "missing" }];
    if (EYES.some((eye) => table[mention.kind][eye] && matches(mention, table[mention.kind][eye]))) return [];
    const examValue = EYES.filter((eye) => table[mention.kind][eye]).map((eye) => `${eye === "R" ? "右" : "左"} ${table[mention.kind][eye].text}`).join(" / ");
    return [{ ...base, eye: null, examValue, status: "mismatch" }];
  }
  const problems = [];
  for (const eye of eyes) {
    const record = table[mention.kind][eye];
    if (!record) {
      problems.push({ ...base, eye, examValue: null, status: "missing" });
    } else if (!matches(mention, record)) {
      problems.push({ ...base, eye, examValue: record.text, status: "mismatch" });
    }
  }
  return problems;
}

function matches(mention, record) {
  if (mention.kind === "refraction") {
    const expected = record.values[mention.part];
    if (mention.part === "cylinder" && expected === null) return mention.value === 0;
    if (expected === null) return false;
    if (mention.part === "axis") return mention.value % 180 === expected % 180;
    return Math.abs(mention.value - expected) < 0.001;
  }
  return record.values.some((value) => Math.abs(value - mention.value) < 0.001);
}
