// 入力欄の項目名と「必須」「任意」の印。画面ごとに違っていた印（赤い文字・赤い枠・赤い塗り）を、1 つの部品と 1 つのクラス（.field-mark）にそろえる。
// 使い方: <FieldLabel required>氏名</FieldLabel>（既定は <span>）、<FieldLabel as="label" htmlFor="x" required>…</FieldLabel>。
// 印だけ欲しいとき（見出しの中など）は <RequiredMark />、<RequiredMark optional />。
export function RequiredMark({ optional = false }) {
  return <span className={`field-mark${optional ? " is-optional" : ""}`}>{optional ? "任意" : "必須"}</span>;
}

export function FieldLabel({ as: Tag = "span", required = false, optional = false, children, ...rest }) {
  return (
    <Tag {...rest}>
      {children}
      {required ? <RequiredMark /> : optional ? <RequiredMark optional /> : null}
    </Tag>
  );
}
