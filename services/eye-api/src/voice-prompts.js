// 音声 → 文字起こし → 下書きの指示文（プロンプト）と、AI へ送る要求の本文。
// 要求には患者の氏名・患者番号・生年月日・各種 ID を入れない（入れてよいのは年代・性別・今日の検査値・病名・処方・カルテの欄の文）。
// 画面から届いたカルテの文に氏名・番号・生年月日が混ざっていても、送る前に伏せる（redactVoiceContext）。
// 指示文を変えたら VOICE_PROMPT_VERSION を上げる（下書きに版を残し、あとで比べられるようにする）。
import { VOICE_CONTEXT_EYES, VOICE_DRAFT_FIELDS, VOICE_ROLE_SPEAKERS } from "../../../packages/eye-contracts/src/index.js";

// 2026-12-07: 区切り録音（直前の発言・聞き取りの手がかり）、カルテの今の内容を渡し、欄ごとに add / conflicts / unchanged で返す形にした
// 2026-12-07.2: 書き起こしの指示を 11-29 版に戻し（長い指示・検査値の手がかりで話者と数が崩れたため）、短い 2 行（途中から始まる音声・
//   数は算用数字）だけを足した。手がかりは薬・病名だけ（検査値は下書きと数値の照合にだけ使う）。
//   下書きの応答で、行ごとの話し手（speakerMap）と数の書き方の直し（numberFixes）も返す（呼び出しは増やさない）
// 2026-12-07.3: 区間ごとの番号（1/2/3）では区間をまたいで話者がずれた（70 発言中 39〜47 しか合わない）ため、書き起こしで
//   役割（医:/患:/家:/ス:）を直接付ける。直前の 2 行も役割付きで渡し、役割の決め方を 1 行で書く。行の番号は役割で決まる（1 医師・2 患者・
//   3 家族・4 スタッフ）。下書きの speakerMap は控えの直しとして残し、違う行だけを返させる。
//   下書きの要求を小さくした: 空の欄・今と同じ前回は送らない、各欄は 300 字まで、処方・病名は名前だけ 15 件まで、指示を短く、
//   応答は書くことのある欄だけ（ない欄は「足すものなし」）。
export const VOICE_PROMPT_VERSION = "voice-2026-12-20.2";

// 書き起こしの話し手の印と役割（短い印を使う。古い番号の書き起こし・下書きの応答の「医師」なども読む）
export const VOICE_ROLE_MARKS = Object.freeze({ doctor: "医", patient: "患", family: "家", staff: "ス" });
// 役割の番号（1〜4）→ 役割
const SPEAKER_ROLE_BY_NUMBER = Object.freeze(Object.fromEntries(Object.entries(VOICE_ROLE_SPEAKERS).map(([role, speaker]) => [speaker, role])));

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
// 下書きの要求で、カルテの各欄の今の記載・前回の記載を送る長さ（超えたら先頭と末尾を残して中を略す）と、処方・病名の数・長さ
export const VOICE_DRAFT_FIELD_CHARS = 300;
export const VOICE_DRAFT_LIST_ITEMS = 15;
const VOICE_DRAFT_LIST_ITEM_CHARS = 40;
// 下書きの要求の文（指示＋参考＋カルテ。書き起こしは除く）の目安の上限（ふつうのカルテ）。テストで確かめる
// （台本 glaucoma-followup の写し＋メモ: 2026-12-07.2 は 2,637 字 → 2026-12-07.3 は 1,297 字）
export const VOICE_DRAFT_TEXT_BUDGET = 1400;

export const VOICE_FIELD_LABELS = Object.freeze({
  chiefComplaint: "主訴",
  history: "現病歴・経過",
  findings: "所見",
  assessment: "評価",
  plan: "方針",
  counselling: "説明・同意",
  nextVisit: "次回"
});

// 11-29 版の指示（全体を 1 回で書き起こしたとき数がよく合った）を元に、話し手は役割の印で付ける（2026-12-07.3）。
// 区間ごとに送るので 11-29 版より長くしない（テストで確かめる）。
const TRANSCRIPTION_SYSTEM = [
  "あなたは眼科の診察室の会話を文字に起こす担当です。",
  "聞こえたとおりに一字一句書き起こします。言い換え・要約・補足・訂正・敬語の調整はしません。",
  "1 つの発言を 1 行にし、行の先頭に話し手を付けます: 医:医師、患:患者、家:家族・付き添い、ス:スタッフ。",
  "医師は質問・説明・指示、患者は症状を話す、家族は患者のことを話す、スタッフは検査値を報告します。",
  "数は算用数字で書きます（0.4、-1.50、22）。",
  "聞き取れない部分は（不明）と書きます。推測で埋めません。",
  "音声は会話の途中から始まることがあります。最初の音から書きます。",
  "書き起こし以外は出力しません。"
].join("\n");

// 下書きの指示で欄の中身を短く示す（findings は医師が口頭で述べた所見、plan は治療・処方の継続や変更として話されたこと）
const DRAFT_FIELD_NOTES = Object.freeze({
  ...VOICE_FIELD_LABELS,
  findings: "医師が述べた所見",
  plan: "治療・処方の継続や変更",
  nextVisit: "次回の予定（例: 4週後）"
});

// 下書きの指示（2026-12-07.3 で短くした。決まりは同じ: メモを守る・前回の写しは基準・食い違いは conflicts・新しい診断や治療を足さない・
// 左右と数は会話のとおりで食い違いは conflicts）。応答は書くことのある欄だけ（ない欄は足すものなし）。
const DRAFT_SYSTEM = [
  "眼科の診察の書き起こしとカルテの今の記載から、各欄に足す文を JSON で作ります。",
  "決まり:",
  "- 会話で話された内容だけ。言われていない病名・診断・治療・処方・検査を加えず、推測しない。",
  "- 会話にない同意・承諾・了承、言われていない既往（「喘息はない」から心臓の病気なしとしない）、薬の濃度・商品名・規格は書かない。言われた範囲を超えて専門用語に言い換えない（「角膜の傷は軽い」を病名にしない）。",
  "- 今の記載にある内容は書かない（言い換え・要約も）。今の記載を消す・書き換える提案はしない。add は後ろに足す文だけ。",
  "- 今の記載と食い違う内容（左右・数値・薬・回数・期間など）は add に書かず、直さず、conflicts に {\"text\":会話の内容,\"reason\":今の記載の何と違うか}。",
  "- 話題に出たが変わりがない欄は unchanged を true。",
  "- 数値・左右は会話のとおり。参考（年代・性別・検査値・病名・処方）は読み取りの助けだけで、直す・補う根拠にしない。",
  "- 短く、カルテの書き方（体言止め可）。evidence は根拠の行番号（[n] の n）。",
  `欄: ${VOICE_DRAFT_FIELDS.map((field) => `${field}=${DRAFT_FIELD_NOTES[field]}`).join(", ")}`,
  "話し手（医/患/家/ス）は短い区間ごとに付けたため誤りがある。内容から決め、違う行だけ speakerMap に {\"行番号\":\"医|患|家|ス\"}。",
  "数の書き方が崩れた行（丸4→0.4、マイナス1 5→-1.50）は numberFixes に {\"行番号\":\"数だけ直した行の全文\"}。数以外は変えない。欄の数もこの書き方。",
  "出力は JSON 1 つ。書くことのある欄だけ入れ、空の add・conflicts・evidence・speakerMap・numberFixes と false は省く。例: {\"speakerMap\":{\"3\":\"患\"},\"chiefComplaint\":{\"add\":\"…\",\"evidence\":[1]},\"findings\":{\"conflicts\":[{\"text\":\"…\",\"reason\":\"…\"}],\"evidence\":[4]},\"plan\":{\"unchanged\":true,\"evidence\":[5]}}"
].join("\n");

// 「Do カルテ：する」のときだけ足す決まり（2026-12-08。医師が録音の窓で選ぶ。選ばなければ前回の記載は送らない）
const DRAFT_DO_RULE = [
  "このカルテは Do カルテ（前回の記載を写して始めた）。前回の記載が土台:",
  "- add は前回から変わったこと・新しく言われたことだけ。前回と同じ内容は言い換えも書かない。",
  "- 前回の記載が今日は当てはまらなくなる会話（薬の中止・変更、左右・回数・期間の変更など）は add に書かず、必ず conflicts に（reason に前回の何が変わるか）。新しく加わること（薬の追加など）は add。",
  "- 前回の薬を続けたまま新しく足す薬は、前回の記載と食い違わないので conflicts にせず add に書く（例: 前回の点眼は継続、右にチモロール追加 → add）。",
  "- 今日測った検査値（視力・眼圧など）は、前回の値と違っても conflicts にせず add に書く。"
].join("\n");

// 行の話し手の印（医/患/家/ス）。役割は話者の役割の表（医師が直したもの）→ 行の役割 → 番号の決まり（1 医師・2 患者・3 家族・4 スタッフ）の順
export function speakerMark(line, speakerRoles = {}) {
  const role = speakerRoles?.[line.speaker] || line.role || SPEAKER_ROLE_BY_NUMBER[line.speaker];
  return VOICE_ROLE_MARKS[role] || String(line.speaker ?? "");
}

// audioBase64: 音声、previousLines: 前の区間の最後の数行（[{ speaker, role?, text }]）、hints: 聞き取りの手がかり（薬・病名の名前）
// 音声以外は短い 1 つの文: 直前の発言（最後の 2 行・役割の印付き・各行の後ろ 60 字）と、手がかりの語（重複なし・40 語・200 字まで、1 行）
export function buildTranscriptionRequest({ audioBase64, mimeType, previousLines = [], hints = [] }) {
  const words = hintWords(hints);
  const lines = previousLines.slice(-VOICE_PREVIOUS_LINES).map((line) => `${speakerMark({ speaker: line.speaker, role: line.role })}: ${tail(line.text, VOICE_PREVIOUS_LINE_CHARS)}`);
  const previous = lines.length ? `直前の発言（話し手の参考。書かない）:\n${lines.join("\n")}\n` : "";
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

// transcript は [{ i, segment?, speaker, role?, text }]、speakerRoles は { "1": "doctor", ... }、context は mergeVoiceContext の結果
// 行は「[行番号] 医: 文」（話し手は役割の印。古い番号の書き起こしは話者の役割の表で印にする）。区間の印は付けない（役割は区間をまたいでも同じ）。
export function buildDraftRequest({ transcript, speakerRoles = {}, context = {} }) {
  const lines = transcript.map((line) => `[${line.i}] ${speakerMark(line, speakerRoles)}: ${line.text}`).join("\n");
  const profile = [context.ageBand, context.sex].filter(Boolean).join("・");
  const diagnoses = namesOnly(context.diagnoses);
  const prescriptions = namesOnly(context.prescriptions);
  const reference = [
    profile ? `参考: ${profile}` : "",
    context.exam ? `検査値: ${context.exam}` : "",
    diagnoses.length ? `病名: ${diagnoses.join("、")}` : "",
    prescriptions.length ? `処方: ${prescriptions.join("、")}` : ""
  ].filter(Boolean).join("\n");
  return {
    systemInstruction: { parts: [{ text: context.doChart ? `${DRAFT_SYSTEM}\n${DRAFT_DO_RULE}` : DRAFT_SYSTEM }] },
    contents: [{
      role: "user",
      parts: [{
        text: [reference, chartSection(context.fields, { doChart: Boolean(context.doChart) }), `書き起こし:\n${lines}`].filter(Boolean).join("\n\n")
      }]
    }],
    generationConfig: { ...VOICE_GENERATION_CONFIG, responseMimeType: "application/json" }
  };
}

// 下書きの要求の文の長さ（指示＋参考＋カルテ。書き起こしは除く）。費用の見張り用
export function draftTextLength(body) {
  const system = (body?.systemInstruction?.parts || []).map((part) => part.text || "").join("");
  const user = (body?.contents || []).flatMap((content) => content.parts || []).map((part) => part.text || "").join("");
  const transcriptAt = user.lastIndexOf("書き起こし:\n");
  return system.length + (transcriptAt >= 0 ? transcriptAt : user.length);
}

// 処方・病名は名前だけ（処方の「両眼 1日1回」などは落とす）、重複なし・15 件・各 40 字まで
function namesOnly(items = []) {
  const names = (items || []).map((item) => String(item ?? "").trim().split(/[\s　]+/u)[0].slice(0, VOICE_DRAFT_LIST_ITEM_CHARS)).filter(Boolean);
  return [...new Set(names)].slice(0, VOICE_DRAFT_LIST_ITEMS);
}

// カルテの各欄の今の記載（Do カルテなら前回の記載も）。空の欄は送らない。前回が今と同じなら「今と同じ」とだけ書く（前回から写した文だと分かるように）。
// Do カルテでなければ前回の記載は送らない（今の記載だけを土台にする）。長い文は 300 字まで（先頭と末尾を残し、中を「…（略）…」にする）。
function chartSection(fields, { doChart = false } = {}) {
  // 画面から文脈が届かなかったとき（古い画面・古い録音のやり直し）は、今の記載がないものとして会話の内容を書く
  if (!fields) return "カルテの今の記載: 渡されていない（話された内容を add に書く）";
  const blocks = VOICE_DRAFT_FIELDS.flatMap((field) => {
    const current = String(fields[field]?.current || "").trim();
    const previous = doChart ? String(fields[field]?.previous || "").trim() : "";
    if (!current && !previous) return [];
    return [[
      `■${field}`,
      `今: ${current ? clipMiddle(current, VOICE_DRAFT_FIELD_CHARS) : "（空）"}`,
      ...(previous ? [`前回: ${previous === current ? "今と同じ" : clipMiddle(previous, VOICE_DRAFT_FIELD_CHARS)}`] : [])
    ].join("\n")];
  });
  if (!blocks.length) return "カルテの今の記載: すべての欄が空";
  return doChart
    ? `カルテの今の記載（今=いま欄にある文、前回=前回の受診の同じ欄。ない欄は空）:\n${blocks.join("\n")}`
    : `カルテの今の記載（今=いま欄にある文。ない欄は空）:\n${blocks.join("\n")}`;
}

// 長い文の中を略す（先頭 2/3・末尾 1/3 を残す。医師が書き足すのは末尾が多いため末尾も残す）。印を含めて limit 字まで
export function clipMiddle(text, limit) {
  const value = String(text ?? "");
  if (value.length <= limit) return value;
  const mark = "…（略）…";
  const room = Math.max(0, limit - mark.length);
  const head = Math.ceil(room * 2 / 3);
  return `${value.slice(0, head)}${mark}${value.slice(value.length - (room - head))}`;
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
