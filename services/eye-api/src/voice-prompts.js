// 音声 → 文字起こし → 下書きの指示文（プロンプト）と、AI へ送る要求の本文。
// 要求には患者の氏名・患者番号・生年月日・各種 ID を入れない（入れてよいのは年代・性別・今日の検査値・病名・処方・カルテの欄の文）。
// 画面から届いたカルテの文に氏名・番号・生年月日が混ざっていても、送る前に伏せる（redactVoiceContext）。
// 指示文を変えたら VOICE_PROMPT_VERSION を上げる（下書きに版を残し、あとで比べられるようにする）。
import { VOICE_CONTEXT_EYES, VOICE_DRAFT_FIELDS } from "../../../packages/eye-contracts/src/index.js";

// 2026-12-07: 区切り録音（直前の発言・聞き取りの手がかり）、カルテの今の内容を渡し、欄ごとに add / conflicts / unchanged で返す形にした
export const VOICE_PROMPT_VERSION = "voice-2026-12-07.1";

// 両方の呼び出しで同じ。thinking は費用の約 7 割を占め、言い換えの原因にもなったため 0 にする。検索・ツールは使わない。
export const VOICE_GENERATION_CONFIG = Object.freeze({ temperature: 0, thinkingConfig: Object.freeze({ thinkingBudget: 0 }) });

// 聞き取りの手がかりにする眼科の語（薬の名前・検査・部位）
export const EYE_VOCABULARY_HINTS = Object.freeze([
  "視力", "裸眼視力", "矯正視力", "眼圧", "右眼", "左眼", "両眼", "散瞳", "縮瞳", "眼底", "視野", "OCT", "細隙灯",
  "前房", "水晶体", "硝子体", "網膜", "黄斑", "視神経乳頭", "角膜", "結膜", "白内障", "緑内障", "ドライアイ",
  "飛蚊症", "眼精疲労", "屈折", "近視", "遠視", "乱視", "老視", "点眼", "眼軟膏",
  "キサラタン", "ラタノプロスト", "タプロス", "ルミガン", "トラバタンズ", "チモプトール", "ミケラン", "コソプト",
  "アイファガン", "グラナテック", "エイベリス", "ヒアレイン", "ジクアス", "ムコスタ", "クラビット", "ガチフロ",
  "ベガモックス", "フルメトロン", "リンデロン", "ネバナック", "ブロナック", "ミドリンP", "サンピロ", "パタノール", "アレジオン"
]);

// 区切り録音で、話者の番号をそろえるために前の区間から渡す行の数
export const VOICE_PREVIOUS_LINES = 3;

export const VOICE_FIELD_LABELS = Object.freeze({
  chiefComplaint: "主訴",
  history: "現病歴・経過",
  findings: "所見",
  assessment: "評価",
  plan: "方針",
  counselling: "説明・同意",
  nextVisit: "次回"
});

const TRANSCRIPTION_SYSTEM = [
  "あなたは眼科の診察室の会話を文字に起こす担当です。",
  "聞こえたとおりに一字一句書き起こします。言い換え・要約・補足・訂正・敬語の調整はしません。",
  "1 つの発言を 1 行にし、行の先頭に話者の番号を付けます: 「1:」= 医師（診察を進め、検査結果を説明し、薬や次回を決める人）、「2:」= 患者、「3:」= 家族・付き添い・ほかの職員。",
  "聞き取れない部分は（不明）と書きます。推測で埋めません。",
  "音声が診察の途中の一部分のときは、渡された「直前の発言」に続けて同じ人には同じ番号を付けます。直前の発言そのものは書きません。",
  "「出てくる可能性のある語」は聞き取りの手がかりです。聞こえていない語や数値を書き足しません。",
  "何も話されていなければ何も出力しません。書き起こし以外（前置き・説明・見出し・記号の飾り）は出力しません。"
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
  `出力は次の形の JSON 1 つだけ（7 つの欄すべて）: {${VOICE_DRAFT_FIELDS.map((field) => `"${field}":${FIELD_SHAPE}`).join(",")}}`
].join("\n");

// audioBase64: 音声、previousLines: 前の区間の最後の数行（[{ speaker, text }]）、hints: 聞き取りの手がかり（カルテの文脈から）
export function buildTranscriptionRequest({ audioBase64, mimeType, previousLines = [], hints = [] }) {
  const words = [...new Set([...hints, ...EYE_VOCABULARY_HINTS].map((word) => String(word || "").trim()).filter(Boolean))];
  const previous = previousLines.length
    ? `直前の発言（話者の番号をそろえるための参考。書き起こしには含めない）:\n${previousLines.map((line) => `${line.speaker}: ${line.text}`).join("\n")}\n\n`
    : "";
  return {
    systemInstruction: { parts: [{ text: TRANSCRIPTION_SYSTEM }] },
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType, data: audioBase64 } },
        { text: `${previous}この音声を書き起こしてください。出てくる可能性のある語（事実として書き足さない）: ${words.join("、")}` }
      ]
    }],
    generationConfig: { ...VOICE_GENERATION_CONFIG }
  };
}

// 聞き取りの手がかり: 処方の薬の名前・病名・今日の検査値（「眼圧 右22 左16」）。会話に出やすい語として渡すだけ。
export function transcriptionHints(context) {
  if (!context) return [];
  const drugs = (context.prescriptions || []).map((item) => String(item).split(/[\s　]/u)[0]).filter(Boolean);
  const exam = examPhrases(context.examValues);
  return [...new Set([...drugs, ...(context.diagnoses || []), ...exam])].slice(0, 60);
}

// transcript は [{ i, speaker, text }]、speakerRoles は { "1": "doctor", ... }、context は mergeVoiceContext の結果
export function buildDraftRequest({ transcript, speakerRoles = {}, context = {} }) {
  const roleLabels = { doctor: "医師", patient: "患者", family: "家族", staff: "職員" };
  const speakers = Object.entries(speakerRoles).map(([speaker, role]) => `${speaker}=${roleLabels[role] || role}`).join("、");
  const lines = transcript.map((line) => `[${line.i}] ${line.speaker}: ${line.text}`).join("\n");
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
          `話者: ${speakers || "1=医師、2=患者、3=家族"}`,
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

// 聞き取りの手がかりの検査値の言い方（「眼圧 右22 左16」）
function examPhrases(exam) {
  if (!exam) return [];
  const labels = { va: "視力", iop: "眼圧", refraction: "屈折" };
  return ["va", "iop", "refraction"].map((kind) => {
    const sides = [["R", "右"], ["L", "左"]].map(([eye, label]) => (exam[kind]?.[eye] ? `${label}${exam[kind][eye]}` : "")).filter(Boolean);
    return sides.length ? `${labels[kind]} ${sides.join(" ")}` : "";
  }).filter(Boolean);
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
