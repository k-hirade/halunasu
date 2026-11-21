// 入力欄の項目名と「必須」「任意」の印。画面ごとに違っていた印（赤い文字・赤い枠・赤い塗り）を、1 つの部品と 1 つのクラス（.field-mark）にそろえる。
// 使い方: <FieldLabel required>氏名</FieldLabel>（既定は <span>）、<FieldLabel as="label" htmlFor="x" required>…</FieldLabel>。
// 印だけ欲しいとき（見出しの中など）は <RequiredMark />、<RequiredMark optional />。
// 印は見た目だけ（文字は CSS の ::after で出す）。欄の名前（label の文字・読み上げ）は項目名のまま変えない。必須は欄の required で伝える。
export function RequiredMark({ optional = false }) {
  return <span aria-hidden="true" className={`field-mark${optional ? " is-optional" : ""}`} data-mark={optional ? "任意" : "必須"} />;
}

export function FieldLabel({ as: Tag = "span", required = false, optional = false, children, ...rest }) {
  return (
    <Tag {...rest}>
      {children}
      {required ? <RequiredMark /> : optional ? <RequiredMark optional /> : null}
    </Tag>
  );
}
