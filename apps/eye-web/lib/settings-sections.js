// デジカルの施設管理と同じく、左にメニュー・右に「見出し + 内容」。医院の情報を先頭に、受付・カルテの候補、帳票、記録・出力の順。
// 項目はデジカルのメニュー（約 20）のうち、眼科カルテで本当に使えるものだけ（保険・労災・電子処方箋などはレセコン側）。
// 施設管理の画面（/settings#key）の一覧。操作検索（⌘K）からも各ページへ移る（lib/command-palette.js）。
export const SETTINGS_SECTIONS = Object.freeze([
  { key: "facility", label: "医療機関情報", group: "clinic" },
  { key: "users", label: "利用者管理", group: "clinic", admin: true },
  { key: "hours", label: "診療時間・予約枠", group: "clinic" },
  { key: "approval", label: "カルテの承認", group: "clinic" },
  { key: "labels", label: "受付ラベル・患者マーク", group: "input" },
  { key: "sets", label: "セット", group: "input" },
  { key: "phrases", label: "定型文", group: "input" },
  { key: "chart-templates", label: "記載の型", group: "input" },
  { key: "drugs", label: "よく使う薬剤", group: "input" },
  { key: "lab", label: "検査会社・院内検査項目", group: "input" },
  { key: "presets", label: "検査の組み合わせ", group: "input" },
  { key: "ranges", label: "基準値（バイタル・検査）", group: "input" },
  { key: "templates", label: "文書雛形", group: "paper" },
  { key: "print", label: "帳票設定", group: "paper" },
  { key: "other", label: "その他設定", group: "paper" },
  { key: "audit", label: "操作記録", group: "records", admin: true },
  { key: "report", label: "経営データ集計", group: "records", admin: true },
  { key: "export", label: "データ出力", group: "records", admin: true }
]);
