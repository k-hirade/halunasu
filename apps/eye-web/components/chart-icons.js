// カルテの右下の操作帯の絵と、小さな操作ボタンの絵（自前の簡単な線画。色は文字色 currentColor）。
const base = { "aria-hidden": true, fill: "none", focusable: "false", height: 22, stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round", strokeWidth: 2, viewBox: "0 0 24 24", width: 22 };

export function YenIcon() {
  return <svg {...base}><path d="M6 4l6 8 6-8M12 12v8M7 13h10M7 17h10" /></svg>;
}

// 検査依頼: 書類（依頼票）と右向きの矢印
export function ExamRequestIcon() {
  return <svg {...base}><path d="M5 3h9l4 4v5" /><path d="M5 3v18h8" /><path d="M8 9h6M8 13h4" /><path d="M15 18h6M18 15l3 3-3 3" /></svg>;
}

export function SaveIcon() {
  return <svg {...base}><path d="M5 4h11l3 3v13H5z" /><path d="M8 4v5h7V4" /><rect height="5" width="8" x="8" y="13" /></svg>;
}

export function PrintIcon() {
  return <svg {...base}><path d="M7 9V4h10v5" /><rect height="8" rx="1.5" width="18" x="3" y="9" /><path d="M7 14h10v6H7z" /></svg>;
}

export function NextIcon() {
  return <svg {...base}><path d="M4 12h15M13 6l6 6-6 6" /></svg>;
}

export function MoreIcon() {
  return <svg {...base}><circle cx="6" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="18" cy="12" r="1" /></svg>;
}

// 警告一覧の種類の印
export function WarnIcon({ level }) {
  if (level === "blocker") return <svg {...base} height={16} width={16}><circle cx="12" cy="12" r="9" /><path d="M8 8l8 8M16 8l-8 8" /></svg>;
  if (level === "high") return <svg {...base} height={16} width={16}><path d="M12 3l10 18H2z" /><path d="M12 10v5M12 18v.5" /></svg>;
  return <svg {...base} height={16} width={16}><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></svg>;
}

// 小さな操作の絵（閉じる・追加・読み込み直す・削除・戻る・編集・開閉・絞り込み）。文字の × ＋ ⟳ 🗑 ← ✎ ▾ の代わりに使い、
// 押せる名前はボタンの aria-label か隣の文字で付ける。大きさは size（既定 16）、位置は .line-icon（globals.css）
function LineIcon({ children, className, size = 16, ...rest }) {
  return <svg {...base} {...rest} className={`line-icon${className ? ` ${className}` : ""}`} height={size} width={size}>{children}</svg>;
}

export function CloseIcon(props) {
  return <LineIcon {...props}><path d="M6 6l12 12M18 6L6 18" /></LineIcon>;
}

export function PlusIcon(props) {
  return <LineIcon {...props}><path d="M12 5v14M5 12h14" /></LineIcon>;
}

export function ReloadIcon(props) {
  return <LineIcon {...props}><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 4v5h-5" /></LineIcon>;
}

export function TrashIcon(props) {
  return <LineIcon {...props}><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" /></LineIcon>;
}

export function BackIcon(props) {
  return <LineIcon {...props}><path d="M20 12H5M11 6l-6 6 6 6" /></LineIcon>;
}

export function EditIcon(props) {
  return <LineIcon {...props}><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M13 7l4 4" /></LineIcon>;
}

export function FilterIcon(props) {
  return <LineIcon {...props}><path d="M4 5h16l-6 8v6l-4-2v-4z" /></LineIcon>;
}

// 開閉の向き: down（開いている・選べる）、right（畳んでいる）、up（開いた一覧を畳む）
const CHEVRON = { down: "M6 9l6 6 6-6", right: "M9 6l6 6-6 6", up: "M6 15l6-6 6 6" };
export function ChevronIcon({ dir = "down", size = 14, className }) {
  return <LineIcon className={className} data-dir={dir} size={size}><path d={CHEVRON[dir] || CHEVRON.down} /></LineIcon>;
}

// 診察の概要の右の操作列（ConsultLauncher）の絵
export function PlayIcon(props) {
  return <LineIcon {...props}><path d="M8 5v14l11-7z" /></LineIcon>;
}

export function ExamIcon(props) {
  return <LineIcon {...props}><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></LineIcon>;
}

export function ListIcon(props) {
  return <LineIcon {...props}><path d="M8 6h12M8 12h12M8 18h12M4 6h.5M4 12h.5M4 18h.5" /></LineIcon>;
}

export function TrendIcon(props) {
  return <LineIcon {...props}><path d="M3 17l6-6 4 4 8-8" /><path d="M15 7h6v6" /></LineIcon>;
}

export function ImageIcon(props) {
  return <LineIcon {...props}><rect height="16" rx="2" width="18" x="3" y="4" /><circle cx="9" cy="10" r="2" /><path d="M21 16l-5-5-9 9" /></LineIcon>;
}

export function LensIcon(props) {
  return <LineIcon {...props}><ellipse cx="12" cy="12" rx="5" ry="8" /><path d="M7 12H2M22 12h-5" /></LineIcon>;
}

export function ArrowIcon(props) {
  return <LineIcon {...props}><path d="M4 12h15M13 6l6 6-6 6" /></LineIcon>;
}

// 診察の録音（カルテの見出しのマイク）
export function MicIcon(props) {
  return <LineIcon {...props}><rect height="11" rx="3" width="6" x="9" y="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6" /></LineIcon>;
}

// 録音の一時停止（縦の 2 本線）
export function PauseIcon(props) {
  return <LineIcon {...props}><path d="M9 5v14M15 5v14" /></LineIcon>;
}
