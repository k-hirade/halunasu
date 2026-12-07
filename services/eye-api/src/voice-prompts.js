// 音声 → 文字起こし → 下書きの指示文（プロンプト）と、AI へ送る要求の本文。
// 要求には患者の氏名・患者番号・生年月日・各種 ID を入れない（入れてよいのは年代・性別・今日の検査値・病名・処方・カルテの欄の文）。
// 画面から届いたカルテの文に氏名・番号・生年月日が混ざっていても、送る前に伏せる（redactVoiceContext）。
// 指示文を変えたら VOICE_PROMPT_VERSION を上げる（下書きに版を残し、あとで比べられるようにする）。
import { VOICE_CONTEXT_EYES, VOICE_DRAFT_FIELDS } from "../../../packages/eye-contracts/src/index.js";

// 2026-12-07: 区切り録音（直前の発言・聞き取りの手がかり）、カルテの今の内容を渡し、欄ごとに add / conflicts / unchanged で返す形にした
// 2026-12-07.2: 書き起こしの指示を 11-29 版に戻し（長い指示・検査値の手がかりで話者と数が崩れたため）、短い 2 行（途中から始まる音声・
//   数は算用数字）だけを足した。手がかりは薬・病名だけ（検査値は下書きと数値の照合にだけ使う）。
//   下書きの応答で、行ごとの話し手（speakerMap）と数の書き方の直し（numberFixes）も返す（呼び出しは増やさない）
export const VOICE_PROMPT_VERSION = "voice-2026-12-07.2";

// 両方の呼び出しで同じ。thinking は費用の約 7 割を占め、言い換えの原因にもなったため 0 にする。検索・ツールは使わない。
export const VOICE_GENERATION_CONFIG = Object.freeze({ temperature: 0, thinkingConfig: Object.freeze({ thinkingBudget: 0 }) });

// 聞き取りの手がかりにする眼科の語（薬の名前・検査・部位）。語は 11-29 版と同じ。上限（VOICE_MAX_HINTS）で切るので、
// 聞き違えやすい薬の名前と、診察で必ず出る短い語（視力・眼圧・左右）を前に置く（カルテの薬・病名はさらに前に入る）。
export const EYE_VOCABULARY_HINTS = Object.freeze([
  "キサラタン", "ラタノプロスト", "タプロス", "ルミガン", "トラバタンズ", "チモプトール", "ミケラン", "コソプト",
  "アイファガン", "グラナテック", "エイベリス", "ヒアレイン", "ジクアス", "ムコスタ", "クラビット", "ガチフロ",
  "ベガモックス", "フルメトロン", "リンデロン", "ネバナック", "ブロナック", "ミドリンP", "サンピロ", "パタノール", "アレジオン",
  "視力", "眼圧", "右眼", "左眼", "両眼", "散瞳", "縮瞳", "眼底", "視野", "OCT", "細隙灯", "前房", "水晶体", "硝子体", "網膜", "黄斑", "視神経乳頭", "角膜", "結膜",
  "白内障", "緑内障", "ドライアイ", "飛蚊症", "眼精疲労", "屈折", "近視", "遠視", "乱視", "老視", "点眼", "眼軟膏",
  "裸眼視力", "矯正視力"
]);

// 区切り録音で、話者の番号をそろえるために前の区間から渡す行の数と、1 行の長さ（後ろを残す）
export const VOICE_PREVIOUS_LINES = 2;
export const VOICE_PREVIOUS_LINE_CHARS = 60;
// 聞き取りの手がかりの語の数と、語の並び（「、」でつないだ文）の長さの上限（区間ごとに送る指示を小さく保つ）
export const VOICE_MAX_HINTS = 40;
export const VOICE_HINTS_CHARS = 200;
// 区間の書き起こしの要求の文（指示＋手がかり。音声・直前の発言は除く）の目安の上限。テストで確かめる
export const VOICE_TRANSCRIPTION_TEXT_BUDGET = 600;

export const VOICE_FIELD_LABELS = Object.freeze({
  chiefComplaint: "主訴",
  history: "現病歴・経過",
  findings: "所見",
  assessment: "評価",
  plan: "方針",
  counselling: "説明・同意",
  nextVisit: "次回"
});

// 11-29 版の指示（全体を 1 回で書き起こしたとき話者・数がよく合った）に、短い 2 行だけを足す。区間ごとに送るので長くしない。
const TRANSCRIPTION_SYSTEM = [
  "あなたは眼科の診察室の会話を文字に起こす担当です。",
  "聞こえたとおりに一字一句書き起こします。言い換え・要約・補足・訂正・敬語の調整はしません。",
  "1 つの発言を 1 行にし、行の先頭に話者の番号を付けます: 「1:」= 医師（診察を進め、検査結果を説明し、薬や次回を決める人）、「2:」= 患者、「3:」= 家族・付き添い・ほかの職員。",
  "数は算用数字で書きます（0.4、-1.50、22）。",
  "聞き取れない部分は（不明）と書きます。推測で埋めません。",
  "音声は会話の途中から始まることがあります。最初の音から書きます。",
  "書き起こし以外（前置き・説明・見出し・記号の飾り）は出力しません。"
].join("\n");

const FIELD_SHAPE = `{"add":"","conflicts":[{"text":"","reason":""}],"unchanged":false,"evidence":[]}`;

const DRAFT_SYSTEM = [
  "あなたは眼科医のカルテ記載を手伝う担当です。診察の会話の書き起こしと、カルテの各欄の今の記載から、各欄に「足す文」を JSON で作ります。",
  "決まり:",
  "- 会話で実際に話された内容だけを書きます。話されていないことは書きません。",
  "- 「今の記載」にすでに書かれている内容は add に書きません（言い換え・要約・繰り返しも書きません）。",
  "- 「今の記載」を消す・書き換える・並べ替える提案はしません。add は今の記載の後ろに足す文だけです。",
  "- 「今の記載」のうち「前回の記載」と同じ部分は、前回から写した文です。これを基準とし、会話で変わったこと・新しく分かったことだけを add に書きます。",
  "- 会話の内容が今の記載と食い違うとき（左右・数値・薬の名前・回数・期間など）は、add に書かず、直しもせず、conflicts に {\"text\": 会話で言われた内容, \"reason\": 今の記載の何と食い違うか} を入れます。",
  "- その欄の話題が会話に出たが、今の記載から変わりがないときは add を \"\" にして unchanged を true にします。話題が出なければ add は \"\"、unchanged は false です。",
  "- 会話で言われていない病名・診断・治療・処方・検査を新たに加えたり、推測したりしません。",
  "- 数値（視力・眼圧・屈折など）と左右（右眼・左眼・両眼）は会話のとおりに写します。参考情報の検査値で直したり補ったりしません。",
  "- 参考情報（年代・性別・今日の検査値・病名・処方）は会話を読み取る助けにだけ使い、会話にないことを書く根拠にはしません。",
  "- 文は短く、カルテの書き方（体言止め可）で書きます。",
  "- evidence には、その欄の add・conflicts・unchanged の根拠になった書き起こしの行番号（[n] の n）を配列で入れます。",
  `欄: ${VOICE_DRAFT_FIELDS.map((field) => `${field}=${VOICE_FIELD_LABELS[field]}`).join(", ")}。findings は医師が口頭で述べた所見、plan は治療・処方の継続や変更として話されたこと、counselling は患者への説明・同意、nextVisit は次回の予定（例: 4週後）。`,
  "- 今の記載と左右・数値が違う内容は add に書かず、その欄の conflicts に書きます。",
  "- 書き起こしは区間（#区間n）ごとに別々に作ったため、話者の番号は区間ごとに付け直されていて、同じ人でも区間で番号が違うことや付け間違いがあります。内容（質問し・検査結果を説明し・薬や次回を決める＝医師、症状を答える＝患者 など）から各行の話し手を決め、speakerMap に全行を {\"行番号\":\"医師|患者|家族|スタッフ\"} で入れます。",
  "- 書き起こしで数の書き方が崩れている行（例: 丸4 → 0.4、マイナス1 5 → -1.50）は、numberFixes に {\"行番号\":\"数の書き方だけ直した行の全文\"} で入れます。数の書き方以外は 1 字も変えません。なければ {}。欄の数もこの書き方で書きます。",
  `出力は次の形の JSON 1 つだけ（7 つの欄すべて）: {"speakerMap":{"0":"医師"},"numberFixes":{},${VOICE_DRAFT_FIELDS.map((field) => `"${field}":${FIELD_SHAPE}`).join(",")}}`
].join("\n");

// audioBase64: 音声、previousLines: 前の区間の最後の数行（[{ speaker, text }]）、hints: 聞き取りの手がかり（薬・病名の名前）
// 音声以外は短い 1 つの文: 直前の発言（最後の 2 行・各行の後ろ 60 字）と、手がかりの語（重複なし・40 語・200 字まで、1 行）
export function buildTranscriptionRequest({ audioBase64, mimeType, previousLines = [], hints = [] }) {
  const words = hintWords(hints);
  const lines = previousLines.slice(-VOICE_PREVIOUS_LINES).map((line) => `${line.speaker}: ${tail(line.text, VOICE_PREVIOUS_LINE_CHARS)}`);
  const previous = lines.length ? `直前の発言（番号合わせ用。書かない）:\n${lines.join("\n")}\n` : "";
  return {
    systemInstruction: { parts: [{ text: TRANSCRIPTION_SYSTEM }] },
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType, data: audioBase64 } },
        { text: `${previous}この音声を書き起こしてください。出てくる可能性のある語: ${words.join("、")}` }
      ]
    }],
    generationConfig: { ...VOICE_GENERATION_CONFIG }
  };
}

// 聞き取りの手がかりの語: 薬・病名 → 眼科の語の順に、空白をそろえて重複を除き、40 語・200 字まで
export function hintWords(hints = []) {
  const words = [];
  const seen = new Set();
  let length = 0;
  for (const raw of [...hints, ...EYE_VOCABULARY_HINTS]) {
    const word = String(raw ?? "").replace(/[\s　]+/gu, " ").trim().slice(0, 30);
    const key = word.normalize("NFKC").replace(/\s/gu, "");
    if (!word || seen.has(key)) continue;
    if (words.length >= VOICE_MAX_HINTS || length + word.length + (words.length ? 1 : 0) > VOICE_HINTS_CHARS) break;
    seen.add(key);
    length += word.length + (words.length ? 1 : 0);
    words.push(word);
  }
  return words;
}

// 区間の書き起こしの要求の文の長さ（音声を除く指示・直前の発言・手がかり）。費用の見張り用
export function transcriptionTextLength(body) {
  const system = (body?.systemInstruction?.parts || []).map((part) => part.text || "").join("");
  const user = (body?.contents || []).flatMap((content) => content.parts || []).map((part) => (typeof part.text === "string" ? part.text : "")).join("");
  return system.length + user.length;
}

function tail(text, limit) {
  const value = String(text ?? "").replace(/\s+/gu, " ").trim();
  return value.length > limit ? `…${value.slice(value.length - limit)}` : value;
}

// 聞き取りの手がかり: 処方の薬の名前・病名だけ。会話に出やすい語として渡すだけ。
// 検査値は入れない（数の聞き取りが崩れたため。2026-12-07 の測定）。検査値は下書きと数値の照合にだけ使う。
export function transcriptionHints(context) {
  if (!context) return [];
  const drugs = (context.prescriptions || []).map((item) => String(item).split(/[\s　]/u)[0]).filter(Boolean);
  return [...new Set([...drugs, ...(context.diagnoses || [])])].slice(0, VOICE_MAX_HINTS);
}

// transcript は [{ i, segment?, speaker, text }]、speakerRoles は { "1": "doctor", ... }、context は mergeVoiceContext の結果
// 区切り録音の行は、区間が変わるところに「#区間n」を入れる（話者の番号は区間ごとに付け直されているため）
export function buildDraftRequest({ transcript, speakerRoles = {}, context = {} }) {
  const roleLabels = { doctor: "医師", patient: "患者", family: "家族", staff: "職員" };
  const speakers = Object.entries(speakerRoles).map(([speaker, role]) => `${speaker}=${roleLabels[role] || role}`).join("、");
  let segment = null;
  const lines = transcript.flatMap((line) => {
    const out = [];
    if (Number.isInteger(line.segment) && line.segment !== segment) {
      segment = line.segment;
      out.push(`#区間${segment}`);
    }
    out.push(`[${line.i}] ${line.speaker}: ${line.text}`);
    return out;
  }).join("\n");
  const reference = [
    context.ageBand ? `年代: ${context.ageBand}` : "",
    context.sex ? `性別: ${context.sex}` : "",
    context.exam ? `今日の検査値: ${context.exam}` : "",
    context.diagnoses?.length ? `これまでの病名: ${context.diagnoses.join("、")}` : "",
    context.prescriptions?.length ? `今の処方: ${context.prescriptions.join("、")}` : ""
  ].filter(Boolean).join("\n");
  return {
    systemInstruction: { parts: [{ text: DRAFT_SYSTEM }] },
    contents: [{
      role: "user",
      parts: [{
        text: [
          `話者の番号（目安）: ${speakers || "1=医師、2=患者、3=家族"}`,
          reference ? `参考情報:\n${reference}` : "参考情報: なし",
          chartSection(context.fields),
          `書き起こし:\n${lines}`
        ].join("\n\n")
      }]
    }],
    generationConfig: { ...VOICE_GENERATION_CONFIG, responseMimeType: "application/json" }
  };
}

// カルテの各欄の今の記載と前回の記載。空の欄は「（空）」。
function chartSection(fields) {
  // 画面から文脈が届かなかったとき（古い画面・古い録音のやり直し）は、今の記載がないものとして会話の内容を書く
  if (!fields) return "カルテの今の記載: 渡されていません（会話で話された内容を各欄の add に書きます）。";
  const filled = VOICE_DRAFT_FIELDS.filter((field) => fields[field]?.current || fields[field]?.previous);
  if (!filled.length) return "カルテの今の記載: すべての欄が空です。";
  const blocks = VOICE_DRAFT_FIELDS.map((field) => {
    const value = fields?.[field] || {};
    return [
      `【${field}（${VOICE_FIELD_LABELS[field]}）】`,
      `今の記載: ${value.current ? `\n${value.current}` : "（空）"}`,
      `前回の記載: ${value.previous ? `\n${value.previous}` : "（なし）"}`
    ].join("\n");
  });
  return `カルテの今の記載（今の記載 = いまカルテの欄に入っている文。前回の記載 = 前回の受診の同じ欄）:\n${blocks.join("\n")}`;
}

// 下書きの参考情報（サーバーにある記録から）。氏名・番号・生年月日・ID は入れない（生年月日は年代にしてから渡す）。
export function draftContextFrom({ birthDate = "", sex = "", encounterDate = "", content = {} } = {}) {
  return {
    ageBand: ageBand(birthDate, encounterDate),
    sex: sex === "male" ? "男性" : sex === "female" ? "女性" : "",
    exam: examSummary(content.exam || {}),
    diagnoses: [...new Set((content.diagnoses || []).map((item) => String(item?.name || "").trim()).filter(Boolean))].slice(0, 20)
  };
}

// サーバーの参考情報（年代・性別・保存済みの検査値と病名）と、画面から届いた文脈（validateVoiceContext の結果）を合わせる。
// 年代・性別はサーバーの記録を優先（画面の値は記録がないときだけ）。検査値・病名・処方は画面のもの（保存前の今の値）を優先する。
export function mergeVoiceContext(server = {}, web = null) {
  const webExam = web?.exam && Object.values(web.exam).some((sides) => VOICE_CONTEXT_EYES.some((eye) => sides?.[eye])) ? web.exam : null;
  return {
    ageBand: server.ageBand || web?.ageBand || "",
    sex: server.sex || web?.sex || "",
    exam: webExam ? webExamSummary(webExam) : server.exam || "",
    // 数値の照らし合わせと聞き取りの手がかりに使う検査値（画面のもの、なければ保存済みのもの）
    examValues: webExam || server.examValues || null,
    diagnoses: web?.diagnoses?.length ? web.diagnoses : server.diagnoses || [],
    prescriptions: web?.prescriptions?.length ? web.prescriptions : server.prescriptions || [],
    fields: web?.fields || null
  };
}

// 画面の文脈の文から、この患者の氏名・カナ・患者番号・生年月日・連絡先などを伏せる（画面は入れない決まりだが、メモに混ざることがある）。
export function redactVoiceContext(context, patient = {}) {
  if (!context) return context;
  const needles = identifierNeedles(patient);
  if (!needles.length) return context;
  const redact = (value) => {
    if (typeof value === "string") {
      let text = value;
      for (const needle of needles) text = text.split(needle).join("＊＊＊");
      return text;
    }
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
    return value;
  };
  return redact(context);
}

function identifierNeedles(patient = {}) {
  const needles = new Set();
  const add = (value, min = 2) => {
    const text = String(value ?? "").trim();
    if (text.length >= min) needles.add(text);
  };
  for (const name of [patient.displayName, patient.displayNameKana]) {
    add(name);
    // 姓・名だけでも伏せる（2 文字以上の部分）
    for (const part of String(name || "").split(/[\s　]+/u)) add(part);
    add(String(name || "").replace(/[\s　]+/gu, ""));
  }
  add(patient.patientId, 4);
  add(patient.primaryPatientNumber, 3);
  for (const id of patient.externalPatientIds || []) add(id, 3);
  for (const item of patient.patientIdentifiers || []) add(typeof item === "string" ? item : item?.value, 3);
  // 連絡先・保険の値のうち、数字やメールのもの（電話・番号・メールアドレス）
  const walk = (value) => {
    if (typeof value === "string") {
      if (/\d{3,}|@/u.test(value)) add(value, 4);
    } else if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(walk);
    }
  };
  walk([patient.contact, patient.insurance, patient.publicInsurance]);
  const birth = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(patient.birthDate || ""));
  if (birth) {
    const [, year, month, day] = birth;
    const m = String(Number(month));
    const d = String(Number(day));
    for (const form of [`${year}-${month}-${day}`, `${year}/${month}/${day}`, `${year}/${m}/${d}`, `${year}.${month}.${day}`, `${year}年${month}月${day}日`, `${year}年${m}月${d}日`, `${year}${month}${day}`]) add(form);
  }
  // 長いものから置き換える（姓だけを先に伏せて氏名が残るのを防ぐ）
  return [...needles].sort((a, b) => b.length - a.length);
}

export function ageBand(birthDate, onDate) {
  const birth = /^\d{4}-\d{2}-\d{2}$/u.test(String(birthDate)) ? String(birthDate) : "";
  const on = /^\d{4}-\d{2}-\d{2}$/u.test(String(onDate)) ? String(onDate) : "";
  if (!birth || !on) return "";
  let age = Number(on.slice(0, 4)) - Number(birth.slice(0, 4));
  if (on.slice(5) < birth.slice(5)) age -= 1;
  if (!Number.isFinite(age) || age < 0) return "";
  return age < 10 ? "10歳未満" : `${Math.floor(age / 10) * 10}代`;
}

// 画面の検査値 { va: { R, L }, iop, refraction } → 「右眼 視力 0.3 (1.2) / 眼圧 22、左眼 …」
function webExamSummary(exam) {
  const labels = { va: "視力", iop: "眼圧", refraction: "屈折" };
  return [["R", "右眼"], ["L", "左眼"]].map(([eye, label]) => {
    const parts = ["va", "refraction", "iop"].map((kind) => (exam[kind]?.[eye] ? `${labels[kind]} ${exam[kind][eye]}` : "")).filter(Boolean);
    return parts.length ? `${label} ${parts.join(" / ")}` : "";
  }).filter(Boolean).join("、");
}

function examSummary(exam) {
  const sides = [["右眼", exam.od], ["左眼", exam.os]].map(([label, side]) => {
    if (!side) return "";
    const parts = [
      side.vaUncorrected ? `裸眼 ${side.vaUncorrected}` : "",
      side.vaCorrected ? `矯正 ${side.vaCorrected}` : "",
      refractionText(side.refraction) ? `屈折 ${refractionText(side.refraction)}` : "",
      Number.isFinite(side.iop) ? `眼圧 ${side.iop}` : ""
    ].filter(Boolean);
    return parts.length ? `${label} ${parts.join(" / ")}` : "";
  }).filter(Boolean);
  return sides.join("、");
}

// サーバーの検査値（content.exam）を checkVoiceNumbers の形 { va: { R, L }, iop, refraction } にする（画面の値がないとき用）
export function examValuesFromContent(exam = {}) {
  const side = (value = {}) => ({
    va: [value.vaUncorrected, value.vaCorrected].filter(Boolean).join(" "),
    iop: Number.isFinite(value.iop) ? String(value.iop) : "",
    refraction: refractionText(value.refraction)
  });
  const od = side(exam.od || {});
  const os = side(exam.os || {});
  return { va: { R: od.va, L: os.va }, iop: { R: od.iop, L: os.iop }, refraction: { R: od.refraction, L: os.refraction } };
}

function refractionText(value = {}) {
  if (!value || !Number.isFinite(value.sphere)) return "";
  const signed = (number) => `${number > 0 ? "+" : ""}${number.toFixed(2)}`;
  const cylinder = Number.isFinite(value.cylinder) && value.cylinder !== 0 ? ` C${signed(value.cylinder)}${Number.isFinite(value.axis) ? ` Ax${value.axis}` : ""}` : "";
  return `S${signed(value.sphere)}${cylinder}`;
}
