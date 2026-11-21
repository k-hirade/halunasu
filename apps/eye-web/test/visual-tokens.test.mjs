// 見た目の決まり（2026-11 見1・見2・見6・見7・見11）が崩れていないかを CSS と部品の元の文字で確かめる。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (path) => readFileSync(join(root, path), "utf8");
// 紙の帳票（print.css）は画面の決まりの外
const screenCss = ["app/globals.css", ...readdirSync(join(root, "app/styles")).filter((name) => name.endsWith(".css") && name !== "print.css").map((name) => `app/styles/${name}`)];
const components = readdirSync(join(root, "components")).filter((name) => name.endsWith(".js")).map((name) => `components/${name}`);

const tokenBlock = (css, selector) => css.slice(css.indexOf(`${selector} {`), css.indexOf("}", css.indexOf(`${selector} {`)));
const tokenValue = (block, name) => block.match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, "u"))?.[1];
const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("文字の太さは --fw-* のトークンだけで指定する（数値の直書きなし）", () => {
  for (const path of screenCss) {
    const raw = read(path).match(/font-weight:\s*\d+/gu) || [];
    assert.deepEqual(raw, [], `${path} に数値の font-weight がある`);
  }
  const globals = read("app/globals.css");
  assert.match(globals, /--fw-regular:\s*400;/u);
  assert.match(globals, /--fw-medium:\s*600;/u);
  assert.match(globals, /--fw-bold:\s*700;/u);
});

test("太字（--fw-bold）は全体の一部だけ（本文・ラベルは標準か中）", () => {
  const all = screenCss.map(read).join("\n");
  const count = (token) => (all.match(new RegExp(`font-weight:\\s*var\\(${token}\\)`, "gu")) || []).length;
  const bold = count("--fw-bold");
  const total = bold + count("--fw-medium") + count("--fw-regular");
  assert.ok(bold / total < 0.15, `太字の指定が ${bold}/${total}`);
  // 薬剤名・項目名などの本文は標準の太さ
  const editor = read("app/styles/chart-editor.css");
  assert.match(editor, /\.rp-name \{[^}]*font-weight: var\(--fw-regular\)/u);
  assert.match(read("app/globals.css"), /\.order-name \{[^}]*font-weight: var\(--fw-regular\)/u);
});

test("入力欄の枠は地の色との明るさの比が 3 以上（明るい表示・暗室表示）", () => {
  const globals = read("app/globals.css");
  const light = tokenBlock(globals, ":root");
  const dark = tokenBlock(globals, ':root[data-theme="dark"]');
  for (const [name, block] of [["light", light], ["dark", dark]]) {
    const line = tokenValue(block, "--input-line");
    const surface = tokenValue(block, "--surface");
    assert.ok(line && surface, `${name}: --input-line と --surface がある`);
    assert.ok(contrast(line, surface) >= 3, `${name}: ${line} / ${surface} = ${contrast(line, surface).toFixed(2)}`);
  }
  assert.match(globals, /\.input,\n\.field \.input \{[^}]*border: 1px solid var\(--input-line\)/u);
});

test("性別は色分けしない（赤・青は左右の眼と異常のため）", () => {
  assert.doesNotMatch(read("app/styles/consult.css"), /sex-(male|female)/u);
  assert.doesNotMatch(read("components/home-workspace.js"), /sex-\$\{/u);
});

test("角丸は --radius-sm / --radius のトークン（8px と 6px の直書きなし）", () => {
  for (const path of screenCss) {
    assert.deepEqual(read(path).match(/border-radius:[^;]*\b(?:6|8|10)px/gu) || [], [], path);
  }
});

test("操作の印は線画（文字の × ＋ ⟳ ↻ ← ✎ と絵文字の 🗑 をボタンの中身に使わない）", () => {
  const glyphButton = /<(?:button|Link|a|summary)\b(?:=>|[^>])*>\s*(?:[×＋⟳↻←✎🗑]\s*[^<]*|[^<]*\s[▾▸▴])<\//u;
  for (const path of components) {
    const lines = read(path).split("\n").filter((line) => glyphButton.test(line));
    assert.deepEqual(lines, [], path);
  }
});

test("暗室では黒のペンを「白」と呼ぶ（線が白く描かれるため。保存・印刷は黒のまま）", () => {
  const sketch = read("components/sketch-pad.js");
  assert.match(sketch, /\{ value: "#1f2937", label: "黒", darkLabel: "白" \}/u);
  const schemaCss = read("app/styles/eye-schema.css");
  assert.match(schemaCss, /:root\[data-theme="dark"\] \.sketch-color \.sketch-color-name\.is-light \{\s*display: none;/u);
  assert.match(schemaCss, /:root:not\(\[data-theme="dark"\]\) \.sketch-color \.sketch-color-name\.is-dark \{\s*display: none;/u);
});

test("左のタブ名と履歴の検索欄は文字「大」でも切れない短さ", () => {
  const panels = read("components/encounter-panels.js");
  assert.match(panels, /\{ id: "allergy", label: "副作用等"/u);
  assert.match(panels, /placeholder="履歴を検索"/u);
});

test("窓の閉じるは下の［キャンセル］［閉じる］だけ（設定の編集とカルテから挿入に × を付けない）", () => {
  assert.doesNotMatch(read("components/settings-master.js"), /master-panel-close/u);
  assert.doesNotMatch(read("components/document-insert-panel.js"), /aria-label="閉じる"/u);
});
