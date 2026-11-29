// 音声 → 文字起こし → 下書きの指示文（プロンプト）と、AI へ送る要求の本文。
// 要求には患者の氏名・患者番号・生年月日・各種 ID を入れない（入れてよいのは年代・性別・今日の検査値・これまでの病名だけ）。
// 指示文を変えたら VOICE_PROMPT_VERSION を上げる（下書きに版を残し、あとで比べられるようにする）。
import { VOICE_DRAFT_FIELDS } from "../../../packages/eye-contracts/src/index.js";

export const VOICE_PROMPT_VERSION = "voice-2026-11-29.1";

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

const TRANSCRIPTION_SYSTEM = [
  "あなたは眼科の診察室の会話を文字に起こす担当です。",
  "聞こえたとおりに一字一句書き起こします。言い換え・要約・補足・訂正・敬語の調整はしません。",
  "1 つの発言を 1 行にし、行の先頭に話者の番号を付けます: 「1:」= 医師（診察を進め、検査結果を説明し、薬や次回を決める人）、「2:」= 患者、「3:」= 家族・付き添い・ほかの職員。",
  "聞き取れない部分は（不明）と書きます。推測で埋めません。",
  "書き起こし以外（前置き・説明・見出し・記号の飾り）は出力しません。"
].join("\n");

const DRAFT_SYSTEM = [
  "あなたは眼科医のカルテ記載を手伝う担当です。渡された診察の会話の書き起こしから、カルテの下書きを JSON で作ります。",
  "決まり:",
  "- 会話で実際に話された内容だけを書きます。話されていないことは書かず、その欄は空文字（\"\"）にします。",
  "- 会話で言われていない病名・診断・治療・処方・検査を新たに加えたり、推測したりしません。",
  "- 数値（視力・眼圧など）と左右（右眼・左眼・両眼）は会話のとおりに写します。",
  "- 参考情報（年代・性別・今日の検査値・これまでの病名）は、会話の内容を読み取る助けにだけ使い、会話にないことを書く根拠にはしません。",
  "- 文は短く、カルテの書き方（体言止め可）で書きます。",
  "- evidence には、各欄の内容が出てきた書き起こしの行番号（[n] の n）を配列で入れます。空の欄には入れません。",
  "欄: chiefComplaint=主訴, history=現病歴・経過, findings=所見（医師が口頭で述べた所見）, assessment=評価, plan=方針（治療・処方の継続や変更として話されたこと）, counselling=患者への説明・同意, nextVisit=次回の予定（例: 4週後）。",
  `出力は次の形の JSON 1 つだけ: {${VOICE_DRAFT_FIELDS.map((field) => `"${field}":""`).join(",")},"evidence":{"<欄名>":[行番号]}}`
].join("\n");

export function buildTranscriptionRequest({ audioBase64, mimeType }) {
  return {
    systemInstruction: { parts: [{ text: TRANSCRIPTION_SYSTEM }] },
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType, data: audioBase64 } },
        { text: `この音声を書き起こしてください。出てくる可能性のある語: ${EYE_VOCABULARY_HINTS.join("、")}` }
      ]
    }],
    generationConfig: { ...VOICE_GENERATION_CONFIG }
  };
}

// transcript は [{ i, speaker, text }]、speakerRoles は { "1": "doctor", ... }、context は draftContextFrom の結果
export function buildDraftRequest({ transcript, speakerRoles = {}, context = {} }) {
  const roleLabels = { doctor: "医師", patient: "患者", family: "家族", staff: "職員" };
  const speakers = Object.entries(speakerRoles).map(([speaker, role]) => `${speaker}=${roleLabels[role] || role}`).join("、");
  const lines = transcript.map((line) => `[${line.i}] ${line.speaker}: ${line.text}`).join("\n");
  const reference = [
    context.ageBand ? `年代: ${context.ageBand}` : "",
    context.sex ? `性別: ${context.sex}` : "",
    context.exam ? `今日の検査値: ${context.exam}` : "",
    context.diagnoses?.length ? `これまでの病名: ${context.diagnoses.join("、")}` : ""
  ].filter(Boolean).join("\n");
  return {
    systemInstruction: { parts: [{ text: DRAFT_SYSTEM }] },
    contents: [{
      role: "user",
      parts: [{ text: [`話者: ${speakers || "1=医師、2=患者、3=家族"}`, reference ? `参考情報:\n${reference}` : "参考情報: なし", `書き起こし:\n${lines}`].join("\n\n") }]
    }],
    generationConfig: { ...VOICE_GENERATION_CONFIG, responseMimeType: "application/json" }
  };
}

// 下書きの参考情報。氏名・番号・生年月日・ID は入れない（生年月日は年代にしてから渡す）。
export function draftContextFrom({ birthDate = "", sex = "", encounterDate = "", content = {} } = {}) {
  return {
    ageBand: ageBand(birthDate, encounterDate),
    sex: sex === "male" ? "男性" : sex === "female" ? "女性" : "",
    exam: examSummary(content.exam || {}),
    diagnoses: [...new Set((content.diagnoses || []).map((item) => String(item?.name || "").trim()).filter(Boolean))].slice(0, 20)
  };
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

function refractionText(value = {}) {
  if (!value || !Number.isFinite(value.sphere)) return "";
  const signed = (number) => `${number > 0 ? "+" : ""}${number.toFixed(2)}`;
  const cylinder = Number.isFinite(value.cylinder) && value.cylinder !== 0 ? ` C${signed(value.cylinder)}${Number.isFinite(value.axis) ? ` Ax${value.axis}` : ""}` : "";
  return `S${signed(value.sphere)}${cylinder}`;
}
