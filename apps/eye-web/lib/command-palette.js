// 操作検索（⌘K / Ctrl+K。#126）の、画面から切り離した部分。components/command-palette.js が使う。
// - 操作は { id, label, group, keys, words, run } の形。words は名前に無い呼び方（「前回」→ Do・診療履歴、「眼圧」→ 検査結果 など）。
// - どの画面でも出す画面移動（受付・患者リスト・予約状況・会計連携・施設管理の各ページ・患者検索）は globalCommands。
// - カルテの画面はカルテの操作（Do・保存・次へ・検査依頼・左のタブ・右の区分…）を chartCommands で足す（同じ id は画面側が勝つ）。
import { SETTINGS_SECTIONS } from "./settings-sections.js";

// 音声入力の案内（オーナー判断 4。アプリに音声の機能は持たず、OS の音声入力を案内する。ヘルプの一覧に出す）
export const VOICE_INPUT_NOTE = "音声入力は OS 標準の音声入力（Mac は fn を2回、Windows は Win+H）がどの欄でも使えます。";

// Do（前回のカルテを写す）を開く合図。Do の窓は別の部品が受け持つ（受け手は event.preventDefault() で「開いた」と知らせる）。
// 受け手がいないときは、前回のカルテが並ぶ「診療履歴」のタブを開く。
export const OPEN_DO_EVENT = "eye:open-do";

export function requestDo(fallback, target = globalThis) {
  const event = typeof CustomEvent === "function" ? new CustomEvent(OPEN_DO_EVENT, { cancelable: true, detail: { source: "palette" } }) : null;
  const handled = event && typeof target?.dispatchEvent === "function" ? !target.dispatchEvent(event) : false;
  if (!handled) fallback?.();
  return handled;
}

// 探すための文字のそろえ（全角・半角、大文字・小文字、カタカナ・ひらがな、空白を同じに見る）
export function normalizeQuery(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ァ-ヶ]/gu, (char) => String.fromCharCode(char.charCodeAt(0) - 0x60))
    .replace(/\s+/gu, " ")
    .trim();
}

// 1 つの操作の点数（0 は出さない）。名前の先頭 > 名前のどこか > 別の呼び方 > キー。空白で区切った語はすべて含むこと。
export function scoreCommand(command, query) {
  const terms = normalizeQuery(query).split(" ").filter(Boolean);
  if (!terms.length) return 1;
  const label = normalizeQuery(command.label);
  const group = normalizeQuery(command.group);
  const words = (command.words || []).map(normalizeQuery);
  const keys = (command.keys || []).map(normalizeQuery);
  let total = 0;
  for (const term of terms) {
    let score = 0;
    if (label.startsWith(term)) score = 40;
    else if (label.includes(term)) score = 30;
    else if (words.some((word) => word.startsWith(term))) score = 20;
    else if (words.some((word) => word.includes(term)) || group.includes(term)) score = 10;
    else if (keys.some((key) => key === term)) score = 5;
    if (!score) return 0;
    total += score;
  }
  return total;
}

// 探した結果（点数の高い順、同じ点数は元の並び）
export function matchCommands(commands, query, limit = 30) {
  return commands
    .map((command, index) => ({ command, index, score: scoreCommand(command, query) }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map((item) => item.command);
}

// 同じ id は後から足した方（画面側の操作）を使う。並びは最初に出た位置のまま
export function mergeCommands(...lists) {
  const byId = new Map();
  for (const list of lists) for (const command of list || []) byId.set(command.id, command);
  return [...byId.values()];
}

// 検索欄のキー。日本語入力の変換中（Enter で確定する）は何もしない。
// 戻り値: "run"（実行）・"down" / "up"（選ぶ行を動かす）・null（欄に任せる）
export function paletteKeyAction(event) {
  if (!event || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return null;
  if (event.key === "Enter") return "run";
  if (event.key === "ArrowDown" || (event.ctrlKey && event.key === "n")) return "down";
  if (event.key === "ArrowUp" || (event.ctrlKey && event.key === "p")) return "up";
  return null;
}

// ⌘K / Ctrl+K で開くか（入力欄の中でも効く。Shift・Alt 付きは別の操作に残す）
export function isPaletteShortcut(event) {
  if (!event || event.isComposing || event.altKey || event.shiftKey) return false;
  return Boolean(event.metaKey || event.ctrlKey) && String(event.key).toLowerCase() === "k";
}

// どの画面でも出す画面移動。context は /v1/eye/context（施設管理の各ページは権限のある人だけ）。
// go(href) で移り、search() で患者検索を開く。
export function globalCommands(context, { go, search }) {
  const admin = Boolean(context?.canManageSettings);
  const sets = admin || Boolean(context?.canManageSets);
  const nav = [
    { id: "nav-reception", label: "受付画面", group: "画面", words: ["うけつけ", "受付一覧", "来院"], run: () => go("/reception") },
    { id: "nav-list", label: "患者リスト", group: "画面", words: ["診察", "診察待", "かんじゃ"], run: () => go("/") },
    { id: "nav-schedule", label: "予約状況", group: "画面", words: ["予約", "よやく", "カレンダー"], run: () => go("/reception/schedule") },
    { id: "nav-billing", label: "会計連携", group: "画面", words: ["会計", "レセコン", "かいけい", "送信"], run: () => go("/billing") },
    { id: "patient-search", label: "患者検索", group: "画面", keys: ["/"], words: ["患者", "さがす", "検索", "カルテを開く"], run: () => search() }
  ];
  const settings = SETTINGS_SECTIONS
    .filter((item) => (admin ? true : sets && item.key === "sets"))
    .map((item) => ({ id: `settings-${item.key}`, label: `施設管理：${item.label}`, group: "施設管理", words: ["設定", "せってい", item.label], run: () => go(`/settings#${item.key}`) }));
  return [...nav, ...settings];
}

// カルテの画面の操作。run は画面の関数（save・next・send・examRequest・attach・diagnosis・help・openLeft・openCategory・go・do）。
// can は権限（canWriteDocuments・canEditDiagnoses）。キーは ShortcutHelpDialog の一覧と同じ。
export function chartCommands({ leftTabs = [], categories = [], run, can = {} }) {
  const left = {
    history: ["前回", "履歴", "過去のカルテ"],
    exam: ["眼圧", "視力", "検査", "iop", "va", "屈折"],
    diagnoses: ["病名", "傷病名"],
    allergy: ["アレルギー", "副作用"],
    files: ["画像", "ファイル", "写真"],
    drugs: ["薬", "処方歴"],
    vitals: ["血圧", "体温"],
    interview: ["問診票"]
  };
  const right = { drug: ["処方", "目薬", "点眼", "rp"], exam: ["眼圧", "視力", "オーダー"], set: ["セット"], phrase: ["定型文", "文章"], optical: ["眼鏡", "コンタクト", "cl"] };
  return [
    { id: "chart-do", label: "Do（前回のカルテを写す）", group: "カルテ", keys: ["D"], words: ["前回", "前回と同じ", "写す", "複写", "コピー", "do"], run: () => run.do() },
    { id: "chart-save", label: "保存", group: "カルテ", keys: ["S"], words: ["ほぞん", "セーブ"], run: () => run.save() },
    { id: "chart-next", label: "次へ（確定 → 受付の状態 → 次の患者）", group: "カルテ", keys: ["Q"], words: ["確定", "つぎ", "次の患者", "終わる"], run: () => run.next() },
    { id: "chart-exam-request", label: "検査依頼", group: "カルテ", keys: ["R"], words: ["検査", "依頼", "眼圧", "視力", "オーダー"], run: () => run.examRequest() },
    { id: "chart-send", label: "会計へ送信", group: "カルテ", keys: ["K"], words: ["会計", "送信", "レセコン"], run: () => run.send() },
    ...(can.canWriteDocuments ? [{ id: "chart-attach", label: "ファイルを追加", group: "カルテ", keys: ["A"], words: ["画像", "写真", "添付", "アップロード"], run: () => run.attach() }] : []),
    ...(can.canEditDiagnoses ? [{ id: "chart-diagnosis", label: "病名を追加", group: "カルテ", keys: ["B"], words: ["病名", "傷病名"], run: () => run.diagnosis() }] : []),
    { id: "chart-help", label: "ショートカット一覧", group: "カルテ", keys: ["?"], words: ["ヘルプ", "キー"], run: () => run.help() },
    ...leftTabs.map((tab) => ({ id: `left-${tab.id}`, label: `左のタブ：${tab.label}`, group: "左のタブ", keys: [tab.keyLabel], words: left[tab.id] || [], run: () => run.openLeft(tab.id) })),
    ...categories.map((item) => ({ id: `right-${item.id}`, label: `右の区分：${item.label}`, group: "右のオーダー", keys: [item.key], words: right[item.id] || [], run: () => run.openCategory(item.id) })),
    // 画面移動は、カルテの画面ではキー（L・U）付きで出す
    { id: "nav-list", label: "患者リスト", group: "画面", keys: ["L"], words: ["診察", "診察待", "かんじゃ"], run: () => run.go("/") },
    { id: "nav-reception", label: "受付画面", group: "画面", keys: ["U"], words: ["うけつけ", "受付一覧", "来院"], run: () => run.go("/reception") },
    { id: "patient-search", label: "患者検索", group: "画面", keys: ["F"], words: ["患者", "さがす", "検索", "カルテを開く"], run: () => run.search() }
  ];
}

// 画面ごとの操作の登録（カルテなど）。最後に登録した画面の操作を、検索欄を開いたときに読む。
const registry = new Map();

export function registerCommands(source, getCommands) {
  registry.set(source, getCommands);
  return () => { if (registry.get(source) === getCommands) registry.delete(source); };
}

export function registeredCommands() {
  return [...registry.values()].flatMap((getCommands) => {
    try {
      return getCommands() || [];
    } catch {
      return [];
    }
  });
}
