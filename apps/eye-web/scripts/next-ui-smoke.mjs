// 実際の platform-api / eye-api（メモリストア）と Next 開発サーバーを起動し、
// ログイン → 初診作成・確定 → 再診（前回引き継ぎ・差分）→ 経過 → 印刷 → 設定 → 権限 を通しで確認する。
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = resolve(root, "../..");
const { LOCAL_ORGANIZATION_CODE, LOCAL_PASSWORD, currentLocalTotp, startLocalEyeStack } = await import(resolve(repositoryRoot, "scripts/dev_eye_stack.mjs"));

const [platformPort, eyePort, webPort] = await Promise.all([findOpenPort(), findOpenPort(), findOpenPort()]);
const stack = await startLocalEyeStack({ platformPort, eyePort });
const baseUrl = `http://127.0.0.1:${webPort}`;
const server = spawn("npx", ["next", "dev", "--hostname", "127.0.0.1", "--port", String(webPort)], {
  cwd: root,
  env: {
    ...process.env,
    HALUNASU_ENV: "local",
    PLATFORM_PROXY_TARGET: `http://127.0.0.1:${platformPort}`,
    EYE_PROXY_TARGET: `http://127.0.0.1:${eyePort}`,
    NEXT_PUBLIC_PLATFORM_BASE_URL: "/api/platform",
    NEXT_PUBLIC_EYE_BASE_URL: "/api/eye",
    NEXT_TELEMETRY_DISABLED: "1"
  },
  stdio: ["ignore", "pipe", "pipe"]
});
let serverOutput = "";
server.stdout.on("data", (chunk) => { serverOutput += chunk.toString(); });
server.stderr.on("data", (chunk) => { serverOutput += chunk.toString(); });

try {
  await waitForHttp(baseUrl, 60_000);
  const browser = await launchBrowser();
  try {
    await runDoctorFlow(browser);
    await runReceptionFlow(browser);
    await runReceptionRep2Flow(browser);
    await runOrthoptistFlow(browser);
    await runReceptionResponsiveChecks(browser);
    await runRep2ReconcileChecks(browser);
    await runApprovalFlow(browser);
    await runChartTemplateFlow(browser);
    // 診察の録音（偽のマイクで別に起動する。API に音声の受け口が無いときは飛ばす）
    await runVoiceFlow();
  } finally {
    await browser.close().catch(() => null);
  }
} catch (error) {
  console.error(serverOutput.slice(-4000));
  throw error;
} finally {
  server.kill("SIGTERM");
  await stack.close();
}

console.log("Eye web UI smoke passed");

async function runDoctorFlow(browser) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  // 開発サーバーの左下の表示（Next の開発用バッジ）が、左のペインの下端のボタンに重ならないように隠す。実行時エラーは pageerror で拾う
  await context.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "nextjs-portal{display:none!important}";
      document.head.appendChild(style);
    });
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page, "director");
  await page.getByRole("heading", { name: "診察", exact: true }).waitFor();
  // ヘッダー（デジカルの形）: 左に画面名・医療機関名、右のアイコンの患者リストが現在地
  assert.equal((await page.locator(".eh-screen").innerText()).trim(), "診察");
  assert.equal(await page.locator(".eh-tool-list").getAttribute("aria-current"), "page");
  assert.equal(await page.getByRole("textbox", { name: "患者検索" }).count(), 0, "no inline search field in the header");
  await assertNavFits(page);

  // 患者検索: 「/」でモーダルが開き、入力欄にカーソルがある。ひらがな・名だけ・生年月日（和暦）で当たり、結果に生年月日が出る
  await page.locator("body").press("/");
  const searchDialog = page.getByRole("dialog", { name: "患者検索" });
  await searchDialog.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "検索する語", "the search input has focus on open");
  for (const query of ["みほん", "ハナコ", "S31.3.12", "1956/3/12"]) {
    await searchDialog.getByLabel("検索する語").fill(query);
    await searchDialog.locator(".ps-row").filter({ hasText: "見本 花子" }).filter({ hasText: "S31" }).waitFor();
  }
  // 日本語入力の変換確定の Enter では患者を開かない
  await searchDialog.getByLabel("検索する語").dispatchEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true, bubbles: true });
  await page.waitForTimeout(300);
  assert.equal(new URL(page.url()).pathname, "/", "an IME Enter must not open a patient");
  // Esc で閉じる
  await page.keyboard.press("Escape");
  await searchDialog.waitFor({ state: "detached" });

  // ヘルプ: カルテ以外の画面では共通のキー一覧
  await page.getByRole("button", { name: "ショートカット・ヘルプ" }).click();
  await page.getByRole("dialog", { name: "ショートカット" }).getByText("患者検索を開く").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "ショートカット" }).waitFor({ state: "detached" });

  // 暗室表示・施設管理は利用者メニューの中。切り替えは端末に保存される
  await page.locator(".eh-user-button").click();
  await page.locator(".eh-user-list").getByRole("link", { name: "施設管理" }).waitFor();
  await page.getByRole("button", { name: /暗室表示/u }).click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  assert.equal(await page.evaluate(() => window.localStorage.getItem("halunasu-eye-dark")), "1");
  await page.getByRole("button", { name: /暗室表示/u }).click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
  await page.locator(".eh-user-button").click();

  // キーボードだけで開く: 「/」→ 入力 → ↓↑ → Enter
  await page.locator("body").press("/");
  await page.keyboard.type("見本");
  await searchDialog.locator(".ps-row.is-active").filter({ hasText: "見本 花子" }).waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await searchDialog.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "初診カルテを作成" }).click();
  await page.getByRole("textbox", { name: "主訴・所見", exact: true }).waitFor();
  assert.equal((await page.locator(".eh-screen").innerText()).trim(), "カルテ");
  // カルテの画面では、ヘッダーのヘルプがカルテのショートカット一覧を出す
  await page.getByRole("button", { name: "ショートカット・ヘルプ" }).click();
  await page.getByRole("dialog", { name: "ショートカット" }).getByRole("heading", { name: "左のタブ" }).waitFor();
  await page.getByRole("dialog", { name: "ショートカット" }).getByRole("button", { name: "閉じる" }).click();
  // デジカルの 3 ペイン: 左「患者の情報」・中央「本日のカルテ」・右「オーダー」と右下の操作
  for (const name of ["患者の情報", "オーダー"]) assert.equal(await page.getByRole("complementary", { name }).isVisible(), true, `${name} pane is visible at 1366px`);
  await page.getByRole("toolbar", { name: "カルテの操作" }).getByRole("button", { name: /次へ/u }).waitFor();
  assert.equal(await page.getByRole("tab", { name: /^診療履歴/u }).getAttribute("aria-selected"), "true", "the history tab is the default left tab");
  const firstEncounterId = page.url().split("/").at(-1);
  // 診療日・区分は見出しの［✎］
  await page.getByRole("button", { name: /^診療日・区分を変える/u }).click();
  await page.getByRole("dialog").getByLabel("診療日", { exact: true }).fill("2026-07-28");
  await page.getByRole("dialog").getByRole("button", { name: "閉じる" }).click();
  await page.locator(".chart-date").filter({ hasText: "2026/07/28" }).waitFor();
  await addChartField(page, "主訴");
  await page.getByRole("textbox", { name: "主訴", exact: true }).fill("緑内障の定期検査");
  // UX 3 の 119: 患者バーの「アレルギー未確認」を押すと左の副作用等タブが開く
  await page.locator(".patient-banner").getByRole("button", { name: "アレルギー未確認" }).click();
  assert.equal(await page.getByRole("tab", { name: "副作用等" }).getAttribute("aria-selected"), "true", "the unknown-allergy flag opens the 副作用等 tab");
  await page.getByRole("tab", { name: /^診療履歴/u }).click();
  // 検査値は検査ページで入る（ここでは記録を API で入れる）。カルテには読み取りの帯で出る
  await page.getByText("保存済み").waitFor({ timeout: 15_000 });
  await addExamRecord(page, firstEncounterId, {
    vision: { far: { od: { corrected: "1.0" }, os: { corrected: "0.9" } } },
    iop: { od: { readings: [18], method: "nct" }, os: { readings: [16], method: "nct" } },
    pupil: { od: { sizeMm: 3, reaction: "brisk" } },
    keratometry: { od: { k1: 43.25, k2: 44, axis: 175 } },
    binocular: { rapd: "none", alignment: "exo", alignmentNote: "10Δ" }
  });
  await page.reload();
  await page.locator(".exam-band").getByText(/RV=/u).first().waitFor();
  assert.match(await page.locator(".exam-band").innerText(), /1\.0[\s\S]*18[\s\S]*16/u);
  await page.getByRole("link", { name: "検査入力を開く" }).waitFor();
  await page.getByRole("button", { name: "アレルギー・病名" }).click();
  await page.getByRole("button", { name: "アレルギーを追加" }).click();
  await page.getByLabel("原因").fill("ペニシリン系");
  await page.getByLabel("症状").fill("発疹");
  await page.getByRole("dialog").getByRole("button", { name: "保存" }).click();
  await page.getByText("アレルギー: ペニシリン系（発疹）").first().waitFor();
  // 病名タブ（Shift+-）→ B で新規登録。マスター検索の行の［主病］で登録し、ダイアログは開いたまま
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Minus");
  assert.equal(await page.getByRole("tab", { name: "病名" }).getAttribute("aria-selected"), "true");
  await page.keyboard.press("b");
  const dxDialog = page.getByRole("dialog", { name: "傷病名新規登録" });
  await dxDialog.getByLabel("傷病名を検索").fill("開放隅角緑内障");
  // 眼は既定なし: 選ぶまで登録のボタンは押せない
  const dxRow = dxDialog.locator(".dx-add-row").filter({ hasText: /^原発開放隅角緑内障/u }).first();
  await dxDialog.getByText("眼を選んでください（右・左・両）。選ぶと登録できます。").waitFor();
  assert.equal(await dxRow.getByRole("button", { name: "主病" }).isDisabled(), true, "no eye, no add");
  await dxDialog.getByRole("group", { name: /^眼/u }).getByRole("button", { name: "両" }).click();
  await dxRow.getByRole("button", { name: "主病" }).click();
  await dxDialog.getByText(/登録しました: 原発開放隅角緑内障（主病）/u).waitFor();
  // 同じ病名・同じ眼は重ねて登録できない（登録済みの印が付く）
  await dxRow.getByText("登録済み（両眼）").waitFor();
  assert.equal(await dxRow.getByRole("button", { name: "確定" }).isDisabled(), true, "the same code and eye cannot be added twice");
  await dxDialog.getByRole("button", { name: "閉じる" }).click();
  await page.locator(".dx-table").getByText("原発開放隅角緑内障").waitFor();
  assert.match(await page.locator(".dx-table .dx-code").first().innerText(), /^\d+$/u, "a master code is kept");
  // 編集: 修飾語（右）と補足
  await page.getByRole("button", { name: "原発開放隅角緑内障を編集" }).click();
  await page.getByRole("dialog").getByRole("list", { name: "修飾語の候補" }).getByRole("button", { name: "修飾語「右」を付ける（前）" }).click();
  await page.getByRole("dialog").getByLabel("傷病名補足").fill("視野進行なし");
  await page.getByRole("dialog").getByRole("button", { name: "保存" }).click();
  await page.locator(".dx-table").getByText("右原発開放隅角緑内障").waitFor();
  await page.locator(".chart-head-dx").getByText(/原発開放隅角緑内障/u).waitFor();
  // 次回（週）と次回予定（トプコン: 項目 × 部位、すべて右）
  await page.getByLabel("次回まで（週）").fill("12");
  // 次回は 1 行。検査の表・プリセットは［検査▾］の中
  assert.equal(await page.getByRole("group", { name: "予定のプリセット" }).count(), 0, "presets are behind the 検査 menu");
  await page.locator(".plan-exam-toggle").click();
  await page.getByRole("group", { name: "予定のプリセット" }).getByRole("button", { name: "視・圧", exact: true }).click();
  await page.getByRole("group", { name: "部位を一括で変える" }).getByRole("button", { name: "すべて右" }).click();
  assert.equal(await page.getByRole("group", { name: "視力検査の部位" }).getByRole("button", { name: "右" }).getAttribute("aria-pressed"), "true");
  // 処方: 数字キー 3 で投薬 → 公開マスターを検索して押すと、新しい Rp として入る
  await page.locator(".chart-head").click();
  await page.keyboard.press("3");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "オーダーを検索");
  await page.keyboard.type("ラタノプロスト");
  await page.locator(".order-item").filter({ hasText: /ラタノプロスト点眼液/u }).first().click();
  const firstRp = page.locator(".rp-group.is-rx").first();
  await firstRp.getByText(/ラタノプロスト/u).first().waitFor();
  await firstRp.locator('summary[aria-label="用法"]').click();
  await firstRp.getByRole("group", { name: "1日の回数" }).getByRole("button", { name: "1回" }).click();
  await firstRp.locator('summary[aria-label="用法"]').click();
  await firstRp.getByRole("button", { name: /目安\d+本 反映/u }).click();
  assert.equal(await firstRp.getByLabel("数量").inputValue(), "2");
  // 束を押して選択中にすると、次に選んだ薬は同じ Rp に入る（用法・眼もそろう）
  await firstRp.locator(".rp-name").first().click();
  await page.locator(".rp-group.is-rx.is-selected").waitFor();
  await page.getByLabel("オーダーを検索").fill("チモロール");
  await page.locator(".order-item").filter({ hasText: /チモロール/u }).first().click();
  assert.equal(await page.locator(".rp-group.is-rx").count(), 1, "the drug joined the selected Rp");
  assert.equal(await firstRp.locator(".rp-row:not(.is-comment)").count(), 2);
  // 数量が空の処方は会計連携で止まる（2026-11-21 #55）ので、2 本目にも数量を入れる
  await firstRp.getByLabel("数量").nth(1).fill("1");
  // 区分バッジのメニューからコメント行
  await firstRp.locator('summary[aria-label="点眼の操作"]').first().click();
  await page.getByRole("button", { name: "コメントを追加（処方箋に載せる）" }).click();
  await firstRp.getByLabel("コメント", { exact: true }).fill("後発品変更不可");
  // 検査: 7 で検査 → 院内の検査の一覧から入れる（予定）→ 実施
  await page.locator(".chart-head").click();
  await page.keyboard.press("7");
  // 区分を変えると検索語は消える（「チモロール」のまま検査に移って 0 件に見えないように）
  assert.equal(await page.getByLabel("オーダーを検索").inputValue(), "");
  await page.locator(".order-item").filter({ hasText: "視力検査" }).first().click();
  const orderRp = page.locator(".rp-group.is-order").first();
  await orderRp.getByText("視力検査").waitFor();
  await orderRp.getByRole("button", { name: "実施" }).click();
  await orderRp.locator(".order-status-performed").waitFor();
  // 主訴・所見（1 つの自由記載）。入力中は 1 文字のショートカットが効かない
  const findingsText = page.getByRole("textbox", { name: "主訴・所見", exact: true });
  await findingsText.fill("右眼の霧視。前房清明。");
  await findingsText.press("1");
  assert.equal(await page.getByRole("tab", { name: "セット" }).getAttribute("aria-selected"), "false", "digit keys do nothing while typing");
  await findingsText.press("Backspace");
  // 眼別の所見（従来の欄。空なら＋チップ）。「空欄を異常なし」は追加の欄を埋めない
  await addChartField(page, "眼別の所見");
  await page.getByRole("button", { name: "C/D 比", exact: true }).click();
  await page.getByLabel("右眼 C/D 比").fill("0.7");
  await page.getByRole("button", { name: "その他", exact: true }).click();
  await page.getByLabel("右眼 その他", { exact: true }).fill("眼瞼腫脹なし");
  await page.getByRole("textbox", { name: "両眼・全体" }).fill("全身状態良好");
  await page.getByRole("button", { name: "空欄を異常なし", exact: true }).click();
  assert.equal(await page.getByLabel("左眼 前眼部").inputValue(), "異常なし");
  assert.equal(await page.getByLabel("左眼 その他", { exact: true }).inputValue(), "", "normal-fill must not touch the added findings");
  // 方針・説明・同意（＋チップ）と点眼アドヒアランス（処方の下）
  await addChartField(page, "評価・方針");
  await page.getByRole("textbox", { name: "方針", exact: true }).fill("点眼継続");
  await addChartField(page, "説明・同意");
  await page.getByRole("button", { name: "散瞳後の注意" }).click();
  await page.getByLabel("同意", { exact: true }).selectOption("not_required");
  await page.getByRole("group", { name: "点眼アドヒアランス" }).getByRole("button", { name: "時々忘れる" }).click();
  // シェーマ: ［シェーマ追加］→ 下絵の格子 → 描画ダイアログ → 保存すると縮小図
  await page.getByRole("button", { name: "シェーマ追加" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "右眼眼底" }).click();
  await drawStroke(page);
  // ==== replicate-2 eye: シェーマの道具（四角・元に戻す・やり直す）。下絵の一覧と前回のシェーマの欄がある ====
  {
    const sketchDialog = page.getByRole("dialog");
    await sketchDialog.getByRole("button", { name: "四角", exact: true }).click();
    const sbox = await page.locator(".sketch-editor .sketch-canvas").boundingBox();
    await page.mouse.move(sbox.x + sbox.width * 0.2, sbox.y + sbox.height * 0.2);
    await page.mouse.down();
    await page.mouse.move(sbox.x + sbox.width * 0.35, sbox.y + sbox.height * 0.35, { steps: 4 });
    await page.mouse.up();
    assert.equal(await page.locator(".sketch-editor .sketch-canvas > rect").count(), 2, "rectangle tool adds a rect (plus the paper)");
    await sketchDialog.getByRole("button", { name: "元に戻す" }).click();
    assert.equal(await page.locator(".sketch-editor .sketch-canvas > rect").count(), 1, "undo removes the rectangle");
    await page.keyboard.press("Control+Shift+Z");
    assert.equal(await page.locator(".sketch-editor .sketch-canvas > rect").count(), 2, "redo restores it");
    assert.ok(await page.locator(".sketch-template-row").count() >= 15, "the template list shows all eye templates");
    await sketchDialog.getByRole("button", { name: "ペン", exact: true }).click();
  }
  await page.getByRole("dialog").getByRole("button", { name: "保存" }).click();
  await page.locator(".sketch-strip .sketch-thumb polyline").first().waitFor();
  // 既往・全身疾患・内服は主訴・所見の上に 1 行で出し、同じ編集ダイアログで直す
  await page.locator(".history-line-bar").getByText(/未記入/u).waitFor();
  await page.getByRole("button", { name: "既往・内服を編集" }).click();
  await page.getByRole("dialog").getByLabel("全身既往・内服").fill("糖尿病\nワーファリン内服");
  await page.getByRole("dialog").getByRole("button", { name: "保存" }).click();
  await page.locator(".history-line-bar").getByText("糖尿病、ワーファリン内服").waitFor();
  // ショートカット一覧（?）
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Slash");
  await page.getByRole("dialog", { name: "ショートカット" }).getByText("次へ（確定 → 受付の状態 → 次の患者）").waitFor();
  // OS の音声入力（Win+H などは海外のクラウドで処理される）は案内しない（#130）
  assert.equal(await page.getByRole("dialog", { name: "ショートカット" }).getByText(/音声入力/u).count(), 0);
  await page.getByRole("dialog").getByRole("button", { name: "閉じる" }).click();
  // 操作検索（⌘K / Ctrl+K。#126）: 入力欄の中からでも開き、カルテの操作がキー付きで出る。Esc で元の欄へ戻る
  await page.getByRole("textbox", { name: "主訴・所見", exact: true }).focus();
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "操作を探す" });
  await palette.getByRole("combobox").fill("前回");
  assert.match(await palette.getByRole("option").first().innerText(), /Do（前回のカルテを写す）[\s\S]*D/u);
  await palette.getByRole("combobox").fill("眼圧");
  await palette.getByRole("option", { name: /左のタブ：検査結果.*Shift\+6/u }).waitFor();
  await palette.getByRole("option", { name: /検査依頼.*R/u }).waitFor();
  await page.keyboard.press("Escape");
  await palette.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "主訴・所見", "Esc returns to the field");
  await assertEditorPopoversFit(page);
  await assertEditorResponsiveB(page);
  await assertChartMainRep2(page);
  await assertDisplaySettings(page);
  // S で保存
  await page.keyboard.press("s");
  await page.getByText("保存しました。").waitFor({ timeout: 15_000 });
  // Q（次へ）: 警告一覧（止めない）→ 受付の状態（受付が無ければ確定だけ）
  await page.keyboard.press("q");
  const warnings = page.getByRole("dialog", { name: /警告一覧/u });
  await warnings.getByText("右眼の検査値が未確認です。").waitFor();
  await warnings.getByRole("button", { name: "確認して次へ" }).click();
  const statusDialog = page.getByRole("dialog", { name: "患者ステータス選択" });
  await statusDialog.getByText("受付なし").waitFor();
  await statusDialog.getByRole("button", { name: "決定" }).click();
  await page.getByText("確定 v1").first().waitFor();
  await page.locator(".exam-confirmed").first().waitFor();
  // 確定済みは読み取りの表示。「修正する」で理由を入れてから直し、次へで新しい版（v2）になる。版履歴から前の版を開ける
  await page.locator(".chart-readonly-bar").getByText(/確定済み（v1）。読み取りの表示です。/u).waitFor();
  assert.equal(await findingsText.evaluate((node) => node.readOnly), true, "a finalized chart is read-only");
  await page.locator(".chart-readonly-bar").getByRole("button", { name: "修正する" }).click();
  const amendDialog = page.getByRole("dialog", { name: "確定済みのカルテを修正" });
  assert.equal(await amendDialog.getByRole("button", { name: "修正を始める" }).isDisabled(), true, "an amendment needs a reason");
  await amendDialog.getByRole("textbox").fill("所見の追記");
  await amendDialog.getByRole("button", { name: "修正を始める" }).click();
  await page.getByText(/確定済み v1 を修正中です（理由: 所見の追記）/u).waitFor({ timeout: 15_000 });
  await findingsText.fill("右眼の霧視。前房清明。");
  await page.getByRole("textbox", { name: "方針", exact: true }).fill("点眼継続。");
  await page.getByText("保存済み").waitFor({ timeout: 15_000 });
  await page.keyboard.press("ControlOrMeta+Enter");
  // 前の版で確認した警告は畳む（新しい警告が無ければ一覧を出さずに受付の状態へ）
  const amendStatus = page.getByRole("dialog", { name: "患者ステータス選択" });
  await Promise.race([amendStatus.waitFor(), page.getByRole("dialog", { name: /警告一覧/u }).waitFor()]);
  if (await page.getByRole("dialog", { name: /警告一覧/u }).count()) await page.getByRole("dialog", { name: /警告一覧/u }).getByRole("button", { name: /次へ/u }).click();
  // 修正の確定: 理由は修正を始めたときの一言が入っている
  assert.equal(await amendStatus.getByLabel(/修正の理由/u).inputValue(), "所見の追記");
  await amendStatus.getByRole("button", { name: "決定" }).click();
  await page.getByText("確定 v2").first().waitFor();
  await assertChartMainSendRep2(page);
  await chartMenuItem(page, /^版履歴/u);
  assert.equal(await page.getByRole("dialog", { name: "版履歴" }).getByRole("link", { name: /^v\d$/u }).count(), 2, "both versions are kept");
  // 共通のダイアログ: Tab は中だけを回り（後ろは inert）、Esc で閉じて開いたボタンへ戻る。カルテの Esc（引き出しを閉じる）は動かない
  const versionsDialog = page.getByRole("dialog", { name: "版履歴" });
  assert.equal(await page.locator("header.eh").first().evaluate((node) => Boolean(node.closest("[inert]"))), true, "the page behind a dialog is inert");
  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press(index % 2 ? "Shift+Tab" : "Tab");
    await page.keyboard.press("Tab");
    assert.equal(await versionsDialog.evaluate((node) => node.contains(document.activeElement)), true, "Tab stays inside the dialog");
  }
  await page.keyboard.press("Escape");
  await versionsDialog.waitFor({ state: "detached" });
  assert.equal(await page.locator(".actionbar-more > summary").evaluate((node) => node === document.activeElement), true, "focus returns to the … button that opened it");
  assert.equal(await page.locator("[inert]").count(), 0, "inert is removed after closing");
  // 「…」メニュー: Esc で閉じて summary へ戻る。外を押しても閉じる
  await page.locator(".actionbar-more > summary").click();
  await page.locator(".actionbar-more > .more-menu-list").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".actionbar-more").evaluate((node) => node.open), false, "Escape closes the … menu");
  assert.equal(await page.locator(".actionbar-more > summary").evaluate((node) => node === document.activeElement), true, "focus returns to the … button");
  await page.locator(".actionbar-more > summary").click();
  await page.locator(".actionbar-more > .more-menu-list").waitFor();
  await findingsText.click();
  assert.equal(await page.locator(".actionbar-more").evaluate((node) => node.open), false, "an outside click closes the … menu");
  // 印刷: 追加の項目は入力があるときだけ行を出す
  const firstPrint = await context.newPage();
  await firstPrint.goto(`${page.url()}/print`);
  const firstSheet = await firstPrint.locator(".chart-sheet").innerText();
  for (const text of ["3mm 対光反射 迅速", "K1 43.25D K2 44.00D Ax175°", "RAPD", "外斜位 10Δ", "C/D 比", "0.7", "眼瞼腫脹なし", "全身状態良好", "散瞳後の注意 同意不要", "時々忘れる", "右眼の霧視。前房清明。", "後発品変更不可"]) {
    assert.ok(firstSheet.includes(text), `the chart print shows ${text}`);
  }
  assert.equal(firstSheet.includes("眼球運動"), false, "empty added rows are not printed");
  await firstPrint.close();

  await page.getByRole("link", { name: /カルテ一覧/ }).click();
  await page.getByRole("button", { name: /本日のカルテを作成/ }).click();
  await page.locator(".history-card").first().waitFor();
  const revisitId = page.url().split("/").at(-1);
  // 再診（#111）: 測定値・所見の自由記載・眼別の所見・シェーマは写らない。説明・同意も写さない。
  // 各欄の横に前回の内容が薄く出て（今日の記載と別の見た目）、欄ごとの［前回と同じ］で入る
  await page.locator(".exam-band").getByText("検査値はまだありません。").waitFor();
  const revisitText = page.getByRole("textbox", { name: "主訴・所見", exact: true });
  assert.equal(await revisitText.inputValue(), "", "the findings text is not copied into a revisit");
  assert.equal(await page.locator(".sketch-strip .sketch-thumb").count(), 0, "sketches are not copied into a revisit");
  assert.equal(await page.locator("#field-eyes").count(), 0, "eye findings are not copied (the section stays behind its ＋ chip)");
  await page.locator('.add-field-menu [data-open="counselling"]').waitFor({ state: "attached" });
  await page.locator('.prev-ref[data-prev="prev-text"]').getByText("右眼の霧視。前房清明。").waitFor();
  await page.locator('.prev-ref[data-prev="prev-findings"]').getByText(/その他 R 眼瞼腫脹なし/u).waitFor();
  assert.ok(await page.locator('.prev-ref[data-prev="prev-sketches"] .sketch-thumb').count() >= 1, "the previous sketches show as small thumbnails");
  // 「前回から」は上部の 1 本だけ（各欄の［このまま］・処方の［このまま継続］の帯は無い）
  const carriedBar = page.locator(".carried-bar");
  await carriedBar.waitFor();
  assert.equal(await page.getByRole("button", { name: /^このまま/u }).count(), 0, "no per-field keep buttons");
  const carriedCount = async () => Number((await carriedBar.locator("strong").innerText()).replace(/\D/gu, ""));
  const carriedBefore = await carriedCount();
  assert.match(await carriedBar.innerText(), /評価・方針[\s\S]*処方/u);
  await carriedBar.getByRole("button", { name: "確認" }).click();
  await page.getByText(/評価・方針を前回のまま確認しました/u).waitFor();
  assert.equal(await carriedCount(), carriedBefore - 1, "confirming moves on to the next carried field");
  await page.locator(".chart-toast").getByRole("button", { name: "元に戻す" }).click();
  await page.waitForFunction((count) => Number(document.querySelector(".carried-bar strong")?.textContent.replace(/\D/gu, "")) === count, carriedBefore);
  // ［前回と同じ］: 主訴・所見は前回の文が入り、元に戻すで空へ戻る。眼別の所見は前回の部位が入る（C/D 比は測り直すのでヒントだけ）
  await page.locator('.prev-ref[data-prev="prev-text"]').getByRole("button", { name: "前回と同じ" }).click();
  assert.equal(await revisitText.inputValue(), "右眼の霧視。前房清明。");
  await page.locator(".is-copy-flash").first().waitFor();
  assert.equal(await page.locator('.prev-ref[data-prev="prev-text"]').count(), 0, "the reference hides once today's text has it");
  await page.locator(".chart-toast").getByRole("button", { name: "元に戻す" }).click();
  assert.equal(await revisitText.inputValue(), "", "undo puts back the exact previous content");
  await page.locator('.prev-ref[data-prev="prev-findings"]').getByRole("button", { name: "前回と同じ" }).click();
  assert.equal(await page.getByLabel("右眼 その他", { exact: true }).inputValue(), "眼瞼腫脹なし");
  assert.equal(await page.getByLabel("右眼 C/D 比").inputValue(), "", "C/D is re-measured");
  assert.equal(await page.locator(".findings-hint").filter({ hasText: "前回 0.7" }).count(), 1);
  // シェーマも［前回と同じ］で書き込みごと入る（印刷で確かめる）
  await page.locator('.prev-ref[data-prev="prev-sketches"]').getByRole("button", { name: "前回と同じ" }).click();
  await page.locator(".sketch-strip .sketch-thumb polyline").first().waitFor();
  assert.equal(await page.locator('.prev-ref[data-prev="prev-sketches"]').count(), 0);
  // Do（#112・#113・#127）: D で最新の前回カルテの［Do］が開く。文章は入力済みの欄の末尾に足し、元に戻せる
  await page.getByRole("textbox", { name: "方針", exact: true }).fill("眼圧再検");
  await page.getByText("保存済み").waitFor({ timeout: 15_000 });
  await page.locator(".chart-head").click();
  await page.keyboard.press("d");
  const doMenu = page.locator(".history-card").first().locator(".history-do");
  await doMenu.locator(".more-menu-list").waitFor();
  assert.deepEqual(await doMenu.locator(".more-menu-list button").allInnerTexts(), ["文章と処方", "文章だけ", "処方だけ"]);
  assert.equal(await doMenu.getByRole("button", { name: "文章と処方" }).evaluate((node) => node === document.activeElement), true, "D focuses the first Do choice");
  assert.equal(await page.locator(".history-col-head .btn").count(), 0, "the column headings have no copy buttons");
  await doMenu.getByRole("button", { name: "文章だけ" }).click();
  await page.getByText(/のカルテから主訴・現病歴・評価方針・説明を写しました。入力済みの\d欄には末尾に足しました。/u).waitFor();
  assert.equal(await page.getByRole("textbox", { name: "方針", exact: true }).inputValue(), "眼圧再検\n点眼継続。");
  assert.equal(await revisitText.inputValue(), "", "Do does not bring the findings text");
  await page.locator(".chart-toast").getByRole("button", { name: "元に戻す" }).click();
  assert.equal(await page.getByRole("textbox", { name: "方針", exact: true }).inputValue(), "眼圧再検");
  await page.getByRole("textbox", { name: "方針", exact: true }).fill("点眼継続。");
  // ⌘K の「Do」も D と同じ［Do］を開く
  await page.locator(".chart-head").click();
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "操作を探す" }).getByRole("combobox").fill("前回");
  await page.keyboard.press("Enter");
  await doMenu.locator(".more-menu-list").waitFor();
  assert.equal(await doMenu.getByRole("button", { name: "文章と処方" }).evaluate((node) => node === document.activeElement), true, "the palette Do focuses the first Do choice");
  await page.keyboard.press("Escape");
  // 引き継いだ処方は Rp ごと「引継」（未確認）。次回予定はオーダーの「前回予定」として入る
  assert.equal(await page.locator(".rp-group.is-rx.is-carried").count(), 1);
  await page.locator(".rp-group.is-order").getByText("前回予定").first().waitFor();
  // 学習リスト（確定したカルテから）: 投薬タブの空の検索に、よく使う処方の束が出る
  await page.getByRole("tab", { name: "投薬" }).click();
  await page.locator(".order-bundle").filter({ hasText: /ラタノプロスト/u }).first().waitFor();
  // 診療履歴: すべて開いたカード。束を押すと複写（同じ処方は重ねない）、下絵だけの複写、ドラッグ＆ドロップ
  const card = page.locator(".history-card").first();
  await card.locator(".history-group").filter({ hasText: /ラタノプロスト/u }).click();
  await page.getByText(/同じ処方はすでにあるため重ねていません。/u).waitFor();
  const sketchCount = await page.locator(".sketch-strip .sketch-thumb").count();
  await card.getByRole("button", { name: "図だけ" }).first().click();
  assert.equal(await page.locator(".sketch-strip .sketch-thumb").count(), sketchCount + 1, "copying the template adds a blank sketch");
  const orderCount = await page.locator(".rp-group.is-order .rp-row").count();
  await card.locator(".history-group.is-order").first().dragTo(page.locator(".chart-col-acts .chart-col-head"));
  await page.getByText(/検査・処置を写しました|検査・処置: 追加なし/u).first().waitFor();
  assert.ok(await page.locator(".rp-group.is-order .rp-row").count() >= orderCount, "dropping an order group copies it");
  // ==== replicate-2 eye: 所見の部位・方針も 1 つずつドラッグで写せる（トプコンの過去データのドラッグ＆ドロップ） ====
  assert.ok(await card.locator('.history-finding[data-copy-kind="finding"]').count() > 0, "finding rows are draggable");
  await card.locator('.history-finding[data-copy-kind="finding"]').first().dragTo(page.locator(".chart-col-findings .chart-col-head"));
  await page.getByText(/から(前眼部|隅角|中間透光体|眼底|C\/D|その他の所見)を写しました|の(前眼部|隅角|中間透光体|眼底|C\/D|その他の所見): 追加なし/u).first().waitFor();
  // 検査値（API で入れた記録）を帯から確認する
  await page.getByText("保存済み").waitFor({ timeout: 15_000 });
  await addExamRecord(page, revisitId, { vision: { far: { od: { corrected: "0.8" } } }, iop: { od: { readings: [23, 24, 22], method: "nct" } }, refraction: { od: { sphere: -1.25 } } });
  await page.reload();
  await page.locator(".exam-iop.is-high").getByText(/23 \/ 24 \/ 22（平均 23）/u).waitFor();
  await page.getByRole("button", { name: "右眼を確認" }).click();
  await page.locator(".exam-confirmed").first().waitFor();
  assert.equal(await page.getByRole("button", { name: "左眼を確認" }).count(), 0, "an eye without values needs no confirmation");
  // 前回との差分（診療履歴のツール行）
  await page.getByRole("button", { name: /^前回（\d+\/\d+）との差分/u }).click();
  await page.locator(".changes-panel").getByText(/比較元: 前回の確定カルテ（/u).waitFor();
  const changes = await page.locator(".changes").innerText();
  assert.match(changes, /右眼 矯正視力[\s\S]*1\.0[\s\S]*0\.8/u);
  assert.match(changes, /右眼 眼圧[\s\S]*18[\s\S]*23/u);
  // 左「検査」タブ: 視力・眼圧の表。値を押すと主訴・所見に日付付きで書き込む
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Digit6");
  await page.getByRole("table", { name: "検査結果" }).waitFor();
  await page.getByRole("table", { name: "検査結果" }).getByRole("row", { name: /R 眼圧/u }).getByRole("button", { name: "18" }).click();
  assert.match(await page.getByRole("textbox", { name: "主訴・所見", exact: true }).inputValue(), /07\/28\(火\) R 眼圧 18 mmHg/u);
  // 薬歴: 薬剤 × 年月の ✓ を押すと診療履歴のそのカルテへ
  await page.keyboard.press("Shift+Digit8");
  await page.locator(".drug-matrix").getByRole("button", { name: /ラタノプロスト/u }).first().click();
  await page.locator(".history-card.is-highlighted").waitFor();
  await runChartLeftChecks(page);
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.getByRole("dialog", { name: /警告一覧/u }).getByText("前回から引き継ぎ").first().waitFor();
  await page.getByRole("dialog", { name: /警告一覧/u }).getByRole("button", { name: /次へ/u }).click();
  await page.getByRole("dialog", { name: "患者ステータス選択" }).getByRole("button", { name: "決定" }).click();
  await page.getByText("確定 v1").first().waitFor();
  assert.equal(await page.locator(".rp-group.is-carried").count(), 0, "finalizing confirms carried-over prescriptions");
  const encounterUrl = page.url();

  await page.getByRole("link", { name: /カルテ一覧/ }).click();
  // 患者ページ: カルテ概要（2 列 × 4 段）→ 経過（グラフ + 1 受診 1 行の表）
  await page.locator(".trend-svg").waitFor();
  await page.getByText("アレルギー: ペニシリン系（発疹）").first().waitFor();
  assert.equal(await page.locator(".visit-rows .visit-row").count(), 2);
  assert.match(await page.locator(".ps-iop").innerText(), /<R>\s*23/u, "the summary shows the latest finalized IOP");
  assert.match(await page.locator(".ps-va").innerText(), /RV=[\s\S]*0\.8/u);
  assert.match(await page.locator(".visit-rows .visit-row").first().innerText(), /0\.8[\s\S]*23/u);
  assert.equal(await page.locator(".trend-svg .mark-started").count() > 0, true, "drop start is marked on the time axis");
  // 視力眼圧タブ: 表 2 つ（視力・眼圧）＋ グラフ 2 つ。系列はチェックで切り替える
  await page.getByRole("tab", { name: "視力眼圧" }).click();
  await page.locator(".vi-chart.is-iop .series-od .dot").first().waitFor();
  assert.match(await page.locator(".vi-table-wrap.is-iop tbody tr").first().innerText(), /23/u);
  assert.match(await page.locator(".vi-table-wrap").first().locator("tbody tr").first().innerText(), /0\.8/u);
  await page.getByRole("checkbox", { name: "眼圧(右)" }).uncheck();
  assert.equal(await page.locator(".vi-chart.is-iop .series-od .dot").count(), 0, "unchecking a series hides it");
  await page.getByRole("tab", { name: "カルテ概要" }).click();
  await page.locator('summary[aria-label="その他の操作"]').click();
  await page.getByRole("button", { name: /この患者のデータを出力/u }).waitFor();
  await page.locator('summary[aria-label="その他の操作"]').click();
  await page.locator(".visit-rows .visit-row").last().click();
  await page.waitForURL(/\/encounters\//u);
  await page.goBack();
  await page.locator(".trend-svg").waitFor();

  const printPage = await context.newPage();
  await printPage.goto(`${encounterUrl}/print`);
  await printPage.getByRole("button", { name: "印刷", exact: true }).waitFor();
  assert.equal(await printPage.locator(".print-sketches polyline").count() > 0, true, "sketch strokes brought in with 前回と同じ are printed");
  assert.equal(await printPage.locator(".print-watermark").count(), 0, "a finalized chart prints without the draft watermark");
  assert.match(await printPage.locator(".cs-table").innerText(), /0\.8/u);
  await printPage.getByRole("link", { name: "カルテに戻る", exact: true }).waitFor();
  await printPage.close();

  // 設定（デジカルの施設管理と同じ形）: 最初は医療機関情報。［編集］のダイアログで入れた値が紙に載る
  await page.goto(`${baseUrl}/settings`);
  await page.getByRole("heading", { name: "医療機関情報" }).waitFor();
  assert.deepEqual(await page.locator(".settings-nav-item").allInnerTexts().then((items) => items.map((text) => text.replace(/\d+$/u, "").trim())), ["医療機関情報", "利用者管理", "診療時間・予約枠", "カルテの承認", "受付ラベル・患者マーク", "セット", "定型文", "記載の型", "よく使う薬剤", "検査会社・院内検査項目", "検査の組み合わせ", "基準値（バイタル・検査）", "文書雛形", "帳票設定", "その他設定", "操作記録", "経営データ集計", "データ出力"]);
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const facilityDialog = page.getByRole("dialog", { name: "医療機関情報の編集" });
  await facilityDialog.getByLabel("医療機関名").fill("スモーク眼科クリニック");
  await facilityDialog.getByLabel("郵便番号").fill("1000001");
  await facilityDialog.getByLabel("住所").fill("東京都千代田区千代田1-1");
  await facilityDialog.getByLabel("電話番号").fill("03-1234-5678");
  await facilityDialog.getByLabel("FAX番号").fill("03-1234-5679");
  await facilityDialog.getByLabel("管理者").fill("院長 一郎");
  await facilityDialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("医療機関情報を保存しました。", { exact: false }).waitFor();
  await facilityDialog.waitFor({ state: "detached" });
  await page.locator(".kv-row").filter({ hasText: "郵便番号" }).getByText("100-0001").waitFor();
  await page.locator(".kv-row").filter({ hasText: "FAX番号" }).getByText("03-1234-5679").waitFor();
  // ヘッダー左は「施設管理 ＋ 医療機関名」（保存するとすぐ変わる）
  assert.equal((await page.locator(".eh-screen").innerText()).trim(), "施設管理");
  await page.locator(".eh-clinic").filter({ hasText: "スモーク眼科クリニック" }).waitFor();
  const facilityPrint = await context.newPage();
  await facilityPrint.goto(`${encounterUrl}/print`);
  await facilityPrint.locator(".cs-facility").filter({ hasText: "スモーク眼科クリニック" }).waitFor();
  await facilityPrint.close();

  // 薬剤を追加（薬剤名は公開マスターから探せる）→ 1本で何日分の表示 → 既存の薬剤を編集 → 停止・再開
  await page.locator(".settings-nav-item", { hasText: "よく使う薬剤" }).click();
  await page.waitForURL(/#drugs$/u);
  await page.getByRole("button", { name: "薬剤を追加", exact: true }).click();
  const drugPanel = page.getByRole("dialog", { name: "薬剤の編集" });
  await drugPanel.getByLabel("薬剤名").fill("ヒアレイン");
  await drugPanel.locator(".master-search-option").first().waitFor();
  assert.match(await drugPanel.locator(".master-search-option").first().innerText(), /ヒアレイン/u, "the public drug master is searched");
  await drugPanel.getByLabel("薬剤名").fill("ヒアレイン点眼液0.1%");
  await drugPanel.getByLabel("薬剤名").press("Escape");
  assert.equal(await drugPanel.count(), 1, "Escape in the drug search closes only the suggestions");
  await drugPanel.getByLabel("1日の回数").fill("6");
  await drugPanel.getByLabel("1本あたりの滴数").fill("120");
  await drugPanel.getByText("両眼 約10日分").waitFor();
  await drugPanel.getByRole("button", { name: "保存", exact: true }).click();
  await drugPanel.getByText("保存しました").waitFor();
  const hyaleinRow = page.locator(".master-row").filter({ hasText: "ヒアレイン点眼液0.1%" });
  await hyaleinRow.filter({ hasText: "1日6回" }).waitFor();
  await drugPanel.getByRole("button", { name: "閉じる", exact: true }).click();
  await hyaleinRow.click();
  await drugPanel.getByLabel("1日の回数").fill("4");
  await drugPanel.getByRole("button", { name: "保存", exact: true }).click();
  await hyaleinRow.filter({ hasText: "1日4回" }).waitFor();
  await drugPanel.getByRole("button", { name: "停止する" }).click();
  await page.locator(".master-inactive").getByRole("button", { name: /停止中/ }).waitFor();
  await drugPanel.getByRole("button", { name: "再開する" }).click();
  await drugPanel.getByRole("button", { name: "停止する" }).waitFor();
  assert.equal(await page.locator(".master-inactive").count(), 0, "a resumed drug leaves the stopped group");
  // 保存していない変更があると、閉じる前に確認する
  await drugPanel.getByLabel("既定の用法").fill("1日4回");
  await drugPanel.getByRole("button", { name: "閉じる", exact: true }).click();
  await drugPanel.getByText("保存していない変更があります。", { exact: false }).waitFor();
  await drugPanel.getByRole("button", { name: "変更を破棄" }).click();
  await drugPanel.waitFor({ state: "detached" });
  await page.locator(".settings-nav-item", { hasText: "操作記録" }).click();
  await page.waitForURL(/#audit$/u);
  await page.getByRole("cell", { name: "カルテを確定" }).first().waitFor();
  await page.getByRole("cell", { name: "ヒアレイン点眼液0.1%" }).first().waitFor();

  // 印刷用の氏名: 未設定なら表示名から役割の（ ）を除いた名前、設定すると処方箋・カルテの印刷に出る
  const finalizedOptical = await context.newPage();
  await finalizedOptical.goto(`${encounterUrl}/optical`);
  await finalizedOptical.locator(".rx-sign-name").waitFor();
  assert.equal((await finalizedOptical.locator(".rx-sign-name").innerText()).replace("印", "").trim(), "院長", "the role in parentheses is not printed");
  assert.match(await finalizedOptical.locator(".rx-no").innerText(), /No\. \d{8}-[0-9A-F]{6}-1/u, "the prescription number comes from the encounter and version");
  // 利用者（施設管理の利用者管理と同じ列）。［編集］で印刷用の氏名を決める
  // replicate-2（admin）: 利用者管理はデジカル p.201 の表（最終更新・最終ログイン・パスワード更新）と、［編集］のダイアログ
  await page.locator(".settings-nav-item", { hasText: "利用者管理" }).click();
  await page.waitForURL(/#users$/u);
  const usersTable = page.locator(".users-table");
  await usersTable.getByRole("columnheader", { name: "最終ログイン" }).waitFor();
  await usersTable.getByRole("columnheader", { name: "パスワード更新" }).waitFor();
  await usersTable.locator("tr").filter({ hasText: "院長" }).first().getByRole("button", { name: /を編集$/u }).click();
  const staffPanel = page.getByRole("dialog", { name: "利用者の編集" });
  await staffPanel.getByRole("group", { name: "施設管理権限" }).waitFor();
  assert.equal(await staffPanel.getByRole("radio", { name: "なし" }).isDisabled(), true, "you cannot remove your own administrator right");
  assert.equal(await staffPanel.getByRole("button", { name: "無効化" }).count(), 0, "you cannot disable yourself");
  await staffPanel.getByLabel("印刷用の氏名").fill("山田 一郎");
  await staffPanel.getByText("紙には「山田 一郎」と出ます。", { exact: false }).waitFor();
  await staffPanel.getByRole("button", { name: "保存", exact: true }).click();
  await staffPanel.waitFor({ state: "detached" });
  await page.getByText("保存しました", { exact: false }).first().waitFor();
  await usersTable.locator("tr").filter({ hasText: "山田 一郎" }).waitFor();
  // 新規登録（仮のパスワードを出す）→ 無効化 → 一覧から隠れる
  await page.getByRole("button", { name: "新規登録", exact: true }).click();
  const newUser = page.getByRole("dialog", { name: "利用者の新規登録" });
  await newUser.getByLabel("ログイン ID").fill("smoke-nurse");
  await newUser.getByLabel("利用者名").fill("看護 花子");
  await newUser.getByRole("checkbox", { name: "医師" }).uncheck();
  await newUser.getByRole("checkbox", { name: "看護師" }).check();
  const temporary = (await newUser.locator(".admin-password code").innerText()).trim();
  assert.ok(temporary.length >= 12, "the temporary password meets the policy");
  await newUser.getByRole("button", { name: "登録", exact: true }).click();
  await newUser.waitFor({ state: "detached" });
  const nurseRow = usersTable.locator("tr").filter({ hasText: "smoke-nurse" });
  await nurseRow.getByText("看護師").waitFor();
  await nurseRow.getByRole("button", { name: /を編集$/u }).click();
  const nursePanel = page.getByRole("dialog", { name: "利用者の編集" });
  await nursePanel.getByRole("button", { name: "パスワードリセット" }).click();
  await nursePanel.getByRole("button", { name: "リセットする" }).click();
  await nursePanel.locator(".admin-password code").waitFor();
  await nursePanel.getByRole("button", { name: "無効化" }).click();
  await nursePanel.getByRole("button", { name: "無効にする" }).click();
  await nursePanel.waitFor({ state: "detached" });
  await nurseRow.waitFor({ state: "detached" });
  await page.getByLabel(/無効な利用者を表示しない/u).uncheck();
  await usersTable.locator("tr").filter({ hasText: "smoke-nurse" }).getByText("無効").waitFor();
  await finalizedOptical.reload();
  await finalizedOptical.locator(".rx-sign-name").filter({ hasText: "山田 一郎" }).waitFor();
  await finalizedOptical.goto(`${encounterUrl}/print`);
  await finalizedOptical.locator(".cs-visit").filter({ hasText: "記載医 山田 一郎" }).waitFor();
  await finalizedOptical.close();
  await page.locator(".settings-nav-item", { hasText: "操作記録" }).click();
  await page.waitForURL(/#audit$/u);
  await page.getByRole("cell", { name: "印刷用の氏名を保存" }).first().waitFor();
  await page.getByRole("cell", { name: "医療機関情報を保存" }).first().waitFor();
  assert.match(await page.locator(".audit-range-line").innerText(), /の記録/u);
  await page.getByRole("group", { name: "種類で絞り込む" }).getByRole("button", { name: "設定", exact: true }).click();
  await page.getByRole("cell", { name: "薬剤設定を保存" }).first().waitFor();
  await page.waitForFunction(() => ![...document.querySelectorAll(".audit-event")].some((cell) => cell.textContent === "カルテを確定"));
  await page.getByRole("group", { name: "種類で絞り込む" }).getByRole("button", { name: "すべて", exact: true }).click();
  await page.getByLabel("患者で絞り込む").fill("見本");
  await page.getByLabel("患者で絞り込む").press("Enter");
  await page.locator(".audit-patient-chip, .audit-patient-choices").first().waitFor();
  if (await page.locator(".audit-patient-choices").count()) await page.locator(".audit-patient-choices").getByRole("button", { name: /見本 花子/ }).click();
  await page.locator(".audit-patient-chip").filter({ hasText: "見本 花子" }).waitFor();
  await page.getByRole("link", { name: "見本 花子" }).first().waitFor();
  await page.waitForFunction(() => !document.querySelector(".audit-range-line")?.textContent.includes("読み込み中"));
  assert.equal(await page.getByRole("cell", { name: "薬剤設定を保存" }).count(), 0, "the patient filter hides settings changes");

  // #117: 左のメニューで切り替えると、ページの上に戻って見出しにカーソルが来る（ヘッダーの裏に隠れない）
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.locator(".settings-nav-item", { hasText: "経営データ集計" }).click();
  await page.waitForURL(/#report$/u);
  await page.waitForFunction(() => document.activeElement?.tagName === "H2" && document.activeElement.textContent.includes("経営データ集計"));
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  // #114: 今日より後・読めない日付は、打った文字を残して欄の下に理由を出し、直すまで集計を押せない
  const reportFrom = page.getByLabel("集計の開始日");
  const runReport = page.getByRole("button", { name: "集計する" });
  const originalFrom = await reportFrom.inputValue();
  await reportFrom.fill("2099/01/01");
  await reportFrom.press("Tab");
  assert.equal(await reportFrom.inputValue(), "2099/01/01", "the typed date is kept");
  await page.locator(".date-input-error").filter({ hasText: "今日までの日付にしてください" }).waitFor();
  assert.equal(await reportFrom.getAttribute("aria-invalid"), "true");
  assert.equal(await runReport.isDisabled(), true, "the report cannot run with a wrong date");
  await reportFrom.fill("2026/11/0x");
  await reportFrom.press("Tab");
  await page.locator(".date-input-error").filter({ hasText: /日付を読めません（例：\d{4}\/\d{2}\/\d{2}）/u }).waitFor();
  assert.equal(await runReport.isDisabled(), true);
  await reportFrom.fill(originalFrom);
  await reportFrom.press("Tab");
  await page.locator(".date-input-error").waitFor({ state: "detached" });
  assert.equal(await runReport.isDisabled(), false);
  // #125: 右上は画面の移動だけ。施設管理・操作記録・経営データ集計・暗室は利用者メニュー
  assert.equal(await page.locator(".eh-tool-settings, .eh-tool-audit, .eh-tool-report, .eh-tool-dark").count(), 0);
  await page.locator(".eh-user-button").click();
  for (const name of ["施設管理", "セット管理", "操作記録", "経営データ集計"]) await page.locator(".eh-user-list").getByRole("link", { name, exact: true }).waitFor();
  await page.locator(".eh-user-button").click();
  // #126: どの画面でも Ctrl+K で画面移動を名前で探せる（Enter で実行）
  await page.keyboard.press("Control+k");
  const globalPalette = page.getByRole("dialog", { name: "操作を探す" });
  await globalPalette.getByRole("combobox").fill("受付");
  assert.match(await globalPalette.getByRole("option").first().innerText(), /受付画面/u);
  await globalPalette.getByRole("combobox").press("Enter");
  await page.waitForURL(/\/reception$/u);

  // 画像・紙カルテの取り込み（開発用のメモリ保管で同じ流れを通す）
  const fixtures = mkdtempSync(join(tmpdir(), "eye-smoke-"));
  const pngPath = join(fixtures, "oct.png");
  writeFileSync(pngPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  const jpegPath = join(fixtures, "paper.jpg");
  writeFileSync(jpegPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]));
  await page.goto(`${baseUrl}/`);
  await openPatientFromSearch(page, "見本", "見本 花子");
  await page.getByRole("heading", { name: /^画像/u }).waitFor();
  // 取り込みは「＋取込」からダイアログで行う
  async function uploadFile(path, fields) {
    await page.getByRole("button", { name: "取込", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("ファイル", { exact: true }).setInputFiles(path);
    if (fields.checkEye) {
      // 眼の画像は眼を選ぶまで取り込めない（最初から「両眼」にしない）。文書の種類は「指定なし」のまま取り込める（#108）
      assert.equal(await dialog.getByLabel("ファイルの眼").inputValue(), "");
      assert.equal(await dialog.getByRole("button", { name: "取り込む", exact: true }).isDisabled(), true);
      await dialog.getByText("眼（右眼・左眼・両眼）を選んでから取り込みます").waitFor();
      await dialog.getByLabel("ファイルの種類").selectOption("referral_in");
      assert.equal(await dialog.getByLabel("ファイルの眼").inputValue(), "");
      assert.equal(await dialog.getByRole("button", { name: "取り込む", exact: true }).isDisabled(), false);
    }
    await dialog.getByLabel("ファイルの種類").selectOption(fields.kind);
    if (fields.eye !== undefined) await dialog.getByLabel("ファイルの眼").selectOption(fields.eye);
    if (fields.takenOn) await dialog.getByLabel("検査日").fill(fields.takenOn);
    await dialog.getByLabel("ファイルの題名").fill(fields.title);
    await dialog.getByRole("button", { name: "取り込む", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
  }
  await uploadFile(pngPath, { kind: "oct", eye: "ou", title: "OCT 黄斑", checkEye: true });
  await page.getByRole("button", { name: "OCT 黄斑" }).click();
  await page.locator(".dialog-viewer img.file-preview").waitFor();
  await page.getByRole("button", { name: "閉じる" }).click();
  await uploadFile(pngPath, { kind: "oct", eye: "od", takenOn: "2026-05-01", title: "OCT 前回" });
  await uploadFile(jpegPath, { kind: "paper_chart", title: "紙カルテ 2019" });
  // 右列は種類ごとの最新 1 枚だけをサムネイルで出す
  await page.getByRole("button", { name: "紙カルテ 2019" }).waitFor();
  assert.equal(await page.locator(".thumb-grid .thumb").count(), 2);
  await page.locator(".thumb-grid img.thumb-img").first().waitFor();
  await page.getByRole("button", { name: "紙カルテ 2019" }).click();
  await page.locator(".paper-summary textarea").fill("2019年 緑内障と診断。ラタノプロスト開始。");
  await page.getByRole("button", { name: "要約を保存" }).click();
  await page.getByRole("button", { name: "要約を確認済みにする" }).click();
  await page.getByText(/医師確認済み（/u).first().waitFor();
  await page.getByRole("button", { name: "閉じる" }).click();
  await page.getByRole("link", { name: "比較 ›" }).click();
  await page.getByRole("heading", { name: "画像の比較" }).waitFor();
  // ==== replicate-2 eye: 経過（IMAGEnet 6 Follow-up）。画像のある日が 2 日以上なら既定。上段＝最新、下段＝前回 ====
  await page.locator('.cmp-followup-row[data-role="followup"] img.file-preview').first().waitFor();
  assert.equal(await page.getByRole("button", { name: "経過", exact: true }).getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByLabel("基準の日付", { exact: true }).inputValue(), "2026-05-01");
  assert.equal(await page.locator('.cmp-followup-row[data-role="baseline"] .cmp-fu-cell').count(), await page.locator('.cmp-followup-row[data-role="followup"] .cmp-fu-cell').count(), "type columns line up between rows");
  await page.getByRole("button", { name: "基準の日付を次へ" }).click();
  assert.notEqual(await page.getByLabel("基準の日付", { exact: true }).inputValue(), "2026-05-01");
  await page.getByRole("button", { name: "初回", exact: true }).click();
  assert.equal(await page.getByLabel("基準の日付", { exact: true }).inputValue(), "2026-05-01");
  await page.getByRole("button", { name: "比較", exact: true }).click();
  // 患者帯（アレルギー）・件数つきの種類チップ・比較は「前回 vs 最新」・片側だけ送る
  await page.getByText("アレルギー: ペニシリン系（発疹）").first().waitFor();
  await page.locator(".cmp-grid img.file-preview").nth(1).waitFor();
  assert.match(await page.locator(".cmp-chip").first().innerText(), /OCT\s*2/u);
  assert.equal(await page.locator(".cmp-chip").filter({ hasText: "紙カルテ" }).count(), 0, "paper charts are not compared");
  assert.deepEqual(await page.locator(".cmp-pane-rel").allInnerTexts(), ["前回", "最新"]);
  await page.getByRole("button", { name: "左の面を次の日付へ" }).click();
  assert.deepEqual(await page.locator(".cmp-pane-rel").allInnerTexts(), ["最新", "最新"]);
  await page.getByRole("button", { name: "左の面を前の日付へ" }).click();
  assert.deepEqual(await page.locator(".cmp-pane-rel").allInnerTexts(), ["前回", "最新"]);
  // 表示モード: OU（同じ日の右眼・左眼）と時系列（同じ眼を古い順に横へ）
  await page.getByRole("button", { name: "OU", exact: true }).click();
  await page.locator(".cmp-ou-date").waitFor();
  assert.deepEqual(await page.locator(".cmp-grid .cmp-pane-rel").allInnerTexts(), ["右眼", "左眼"]);
  await page.getByRole("button", { name: "時系列", exact: true }).click();
  assert.equal(await page.locator(".cmp-series-item").count(), 2);
  await page.getByRole("button", { name: "比較", exact: true }).click();
  await page.locator(".cmp-strip").waitFor();
  await page.getByRole("link", { name: "患者ページ", exact: true }).click();
  await page.locator(".trend-svg").waitFor();
  // ==== replicate-2 eye: 顔写真（ファイルの種類「顔写真」）を帯に出す・IOL 管理・術前検査 ====
  await uploadFile(pngPath, { kind: "face_photo", eye: "ou", title: "顔写真" });
  await page.locator(".patient-banner .pt-photo img").waitFor();
  await page.locator(".patient-banner .pt-photo").click();
  await page.getByRole("dialog", { name: "顔写真" }).locator("img.pt-photo-large").waitFor();
  await page.getByRole("dialog", { name: "顔写真" }).getByRole("button", { name: "閉じる" }).click();
  await page.getByRole("tab", { name: "IOL", exact: true }).click();
  await page.getByText("記録はありません。").first().waitFor();
  await page.getByRole("button", { name: "右眼に追加", exact: true }).click();
  const iolDialog = page.getByRole("dialog", { name: /IOL の記録/u });
  await iolDialog.getByLabel("レンズ（型番）", { exact: true }).fill("SN60WF");
  await iolDialog.getByLabel("度数（D）", { exact: true }).fill("21.5");
  await iolDialog.getByLabel("A定数", { exact: true }).fill("119");
  await iolDialog.getByLabel("眼軸長（mm）", { exact: true }).fill("23.45");
  await iolDialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("IOL の記録を保存しました。").waitFor();
  assert.match(await page.locator(".iol-eye").first().locator("tbody tr").first().innerText(), /SN60WF[\s\S]*\+21\.50/u);
  await page.getByRole("tab", { name: "術前検査", exact: true }).click();
  assert.equal(await page.locator(".preop-eye").count(), 2);
  assert.match(await page.locator(".preop-eye").first().innerText(), /23\.45 mm[\s\S]*SN60WF/u);
  await page.getByRole("tab", { name: "カルテ概要", exact: true }).click();
  await page.locator(".ps-info .pt-photo").waitFor();

  // 定型文とセットを登録して、新しいカルテで使う（定型文は複数行、作った後に表示名を直す）
  await page.goto(`${baseUrl}/settings#phrases`);
  await page.getByRole("button", { name: "定型文を追加", exact: true }).click();
  const phrasePanel = page.getByRole("dialog", { name: "定型文の編集" });
  // 差し込む欄は SOAP の区分ごと。追加の自由記載欄も選べる
  assert.equal(await phrasePanel.locator('optgroup[label^="O"] option[value="findings.other"]').count(), 1);
  assert.equal(await phrasePanel.locator('option[value="counselling.note"]').count(), 1);
  await phrasePanel.getByLabel("差し込む欄").selectOption("plan");
  await phrasePanel.getByLabel("本文").fill("点眼継続。\n次回同様。");
  await phrasePanel.getByRole("button", { name: "保存", exact: true }).click();
  await phrasePanel.getByText("保存しました").waitFor();
  await phrasePanel.getByLabel("表示名").fill("継続");
  await phrasePanel.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".master-row").filter({ hasText: "継続" }).filter({ hasText: "次回同様。" }).waitFor();
  await phrasePanel.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.locator(".settings-nav-item", { hasText: "セット" }).click();
  await page.waitForURL(/#sets$/u);
  await page.getByRole("button", { name: "セットを追加", exact: true }).click();
  const setPanel = page.getByRole("dialog", { name: "セットの編集" });
  await setPanel.getByLabel("セット名").fill("緑内障 定期");
  await setPanel.getByRole("button", { name: "検査", exact: true }).click();
  assert.equal(await setPanel.getByLabel("検査1", { exact: true }).inputValue(), "", "adding a test row does not pick a test by itself");
  await setPanel.getByRole("button", { name: "保存", exact: true }).click();
  await setPanel.getByText("検査が選ばれていない行があります").waitFor();
  await setPanel.getByLabel("検査1", { exact: true }).selectOption({ index: 1 });
  await setPanel.getByRole("button", { name: "保存", exact: true }).click();
  await setPanel.getByText("保存しました").waitFor();
  await page.locator(".master-row").filter({ hasText: "緑内障 定期" }).filter({ hasText: "検査1" }).waitFor();
  await setPanel.getByRole("button", { name: "閉じる", exact: true }).click();
  // フォルダは入れ子にできる（デジカルのセットのフォルダ）。選んでいるフォルダが親の既定になる
  const folderDialog = page.getByRole("dialog", { name: "フォルダを追加" });
  await page.getByRole("button", { name: "フォルダ", exact: true }).click();
  await folderDialog.getByLabel("フォルダ名").fill("緑内障");
  await folderDialog.getByRole("button", { name: "保存", exact: true }).click();
  await folderDialog.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "フォルダ", exact: true }).click();
  assert.equal(await folderDialog.getByLabel("親フォルダ").locator("option:checked").innerText(), "緑内障");
  await folderDialog.getByLabel("フォルダ名").fill("点眼");
  await folderDialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".set-list-head h3").filter({ hasText: "緑内障 / 点眼" }).waitFor();
  // セットをフォルダへ移し、病名（公開マスターから）と主訴・所見を足す
  await page.locator(".set-tree-item", { hasText: "すべて" }).click();
  await page.locator(".master-row").filter({ hasText: "緑内障 定期" }).locator(".master-row-open").click();
  await setPanel.getByLabel("フォルダ").selectOption({ index: 2 });
  await setPanel.getByRole("button", { name: "傷病名", exact: true }).click();
  await setPanel.getByLabel("傷病名1", { exact: true }).fill("開放隅角緑内障");
  await setPanel.locator(".master-search-option").first().click();
  assert.match(await setPanel.getByLabel("傷病名1", { exact: true }).inputValue(), /緑内障/u);
  await setPanel.getByLabel("主訴・所見").fill("視野 安定");
  await setPanel.getByRole("button", { name: "保存", exact: true }).click();
  await setPanel.getByText("保存しました").waitFor();
  await setPanel.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.locator(".master-row").filter({ hasText: "緑内障 定期" }).filter({ hasText: "緑内障 / 点眼" }).waitFor();
  // フォルダの中で作ったセットは先頭に入り、▲▼ で並べ替えられる
  await page.locator(".set-tree-item", { hasText: "点眼" }).click();
  await page.getByRole("button", { name: "セットを追加", exact: true }).click();
  await setPanel.getByLabel("セット名").fill("緑内障 追加");
  await setPanel.getByRole("button", { name: "保存", exact: true }).click();
  await setPanel.getByText("保存しました").waitFor();
  await setPanel.getByRole("button", { name: "閉じる", exact: true }).click();
  const setNames = () => page.locator(".set-list .master-row .master-name strong").allInnerTexts();
  await page.waitForFunction(() => document.querySelectorAll(".set-list .master-row").length === 2);
  assert.deepEqual(await setNames(), ["緑内障 追加", "緑内障 定期"]);
  await page.getByRole("button", { name: "緑内障 追加 を下へ" }).click();
  await page.waitForFunction(() => document.querySelector(".set-list .master-row .master-name strong")?.textContent === "緑内障 定期");
  await page.reload();
  await page.locator(".set-tree-item", { hasText: "点眼" }).click();
  assert.deepEqual(await setNames(), ["緑内障 定期", "緑内障 追加"], "the order is saved");

  await page.goto(`${baseUrl}/`);
  await openPatientFromSearch(page, "見本", "見本 花子");
  await page.getByRole("heading", { name: "経過" }).waitFor();
  // 今日の確定済みカルテがあるので、主ボタンは「本日のカルテを開く」。同じ日の 2 枚目は「…」から明示して作る
  await page.getByRole("link", { name: "本日のカルテを開く" }).waitFor();
  assert.equal(await page.getByRole("button", { name: /本日のカルテを作成/ }).count(), 0, "a finalized chart of today is opened, not duplicated");
  await page.locator(".pt-actions summary").click();
  await page.getByRole("button", { name: /同じ日にもう1枚作成/ }).click();
  // セット（右のオーダー、1 キー）: フォルダの木から押すと中央に入る
  await page.getByRole("textbox", { name: "主訴・所見", exact: true }).waitFor();
  await page.locator(".chart-head").click();
  await page.keyboard.press("1");
  // 設定で入れ子のフォルダ（緑内障 / 点眼）に入れたセットは、そのフォルダを開いてから押す
  await page.locator("details.set-folder:not([open]) > summary", { hasText: "点眼" }).click();
  await page.getByRole("button", { name: /緑内障 定期/ }).click();
  await page.getByText("セット「緑内障 定期」を追加しました。").waitFor();
  await page.locator(".rp-group.is-order").first().waitFor();
  await page.getByRole("tab", { name: "定型文" }).click();
  // 定型文はボタンの並び（トプコン）。眼ごとでない文はボタンを押すとそのまま入る
  await page.locator("button.phrase-tile").click();
  assert.match(await page.getByRole("textbox", { name: "方針", exact: true }).inputValue(), /点眼継続。\n次回同様。/u);
  // 現在のカルテからセット（フォルダもその場で作る）→ セットタブの先頭に入る
  await chartMenuItem(page, "セット登録");
  const setDialog = page.getByRole("dialog", { name: /セット登録/u });
  await setDialog.getByLabel("セット名").fill("緑内障 再診 Do");
  await setDialog.getByRole("button", { name: "フォルダ", exact: true }).click();
  await setDialog.getByLabel("新しいフォルダ名").fill("緑内障");
  await setDialog.getByRole("button", { name: "追加", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('select[aria-label="フォルダ"]')?.value, null, { timeout: 10_000 });
  await setDialog.getByRole("button", { name: "保存" }).click();
  await page.getByText("セット「緑内障 再診 Do」を保存しました。").waitFor();
  await page.locator(".set-folder").filter({ hasText: "緑内障" }).getByRole("button", { name: /緑内障 再診 Do/u }).waitFor();
  // 眼鏡処方（右のオーダーの「眼鏡・CL」から処置・行為に入れる）
  await page.getByRole("tab", { name: "眼鏡・CL" }).click();
  await page.getByRole("button", { name: /眼鏡処方箋/u }).click();
  // 7 列の表は幅の広い窓で開く（列の中で横スクロールにしない）
  const opticalDialog = page.getByRole("dialog", { name: "眼鏡処方" });
  await opticalDialog.waitFor();
  assert.equal(await opticalDialog.locator(".table-scroll").evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true, "the glasses table fits without sideways scroll");
  await page.getByLabel("右眼 S", { exact: true }).fill("-2");
  await page.getByLabel("左眼 S", { exact: true }).fill("-1.5");
  await page.getByLabel("瞳孔間距離").fill("62");
  // 詳細（素材・コート・カラー・装用方法）は畳んである。入れたら紙に ■ で出る
  assert.equal(await page.getByLabel("素材", { exact: true }).count(), 0, "optical details start collapsed");
  await page.getByRole("button", { name: /詳細（素材・コート・カラー・装用方法）/u }).click();
  await page.getByLabel("素材", { exact: true }).selectOption("polycarbonate");
  await page.getByLabel("コート", { exact: true }).fill("UVカット");
  await page.getByLabel("装用方法", { exact: true }).selectOption("always");
  await page.getByText("今回眼鏡処方箋を発行する").click();
  await page.getByRole("link", { name: "眼鏡処方箋を印刷" }).waitFor();
  assert.equal(await opticalDialog.locator(".readiness .is-blocker").count(), 0);
  await opticalDialog.getByRole("button", { name: "閉じる" }).click();
  await page.locator("#sec-optical .optical-summary").getByText(/R S-2\.00/u).waitFor();
  // 区分バッジのメニュー「左右に分ける」: 両眼の Rp を右眼・左眼の 2 つの Rp にする
  const carriedRp = page.locator(".rp-group.is-rx").first();
  await carriedRp.locator("summary.rp-badge").first().click();
  await page.getByRole("button", { name: "左右に分ける" }).click();
  assert.equal(await page.locator(".rp-group.is-rx").nth(0).getByRole("button", { name: "R", exact: true }).getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator(".rp-group.is-rx").nth(1).getByRole("button", { name: "L", exact: true }).getAttribute("aria-pressed"), "true");
  await page.getByText("保存済み").waitFor({ timeout: 15_000 });
  const opticalPage = await context.newPage();
  await opticalPage.goto(`${page.url()}/optical`);
  await opticalPage.getByRole("heading", { name: "眼鏡処方箋" }).waitFor();
  assert.equal(await opticalPage.getByText("-2.00").count() > 0, true);
  // 未確定のカルテの処方箋は、紙にも透かしが入り、医師名は空欄（最後に保存した人を医師として出さない）
  await opticalPage.getByRole("button", { name: "下書きとして印刷" }).waitFor();
  assert.equal(await opticalPage.locator(".sheet .print-watermark").count(), 1);
  assert.equal((await opticalPage.locator(".rx-sign-name").innerText()).replace("印", "").trim(), "");
  assert.match(await opticalPage.locator(".rx-values").innerText(), /62/u);
  assert.deepEqual(await opticalPage.locator(".rx-form .rx-choice.is-on").allInnerTexts(), ["■ポリカーボネート", "■単焦点", "■遠用", "■常時"], "selected details are printed as ■");
  await opticalPage.locator(".rx-form .rx-fill").filter({ hasText: "UVカット" }).waitFor();
  await opticalPage.getByRole("button", { name: "A5" }).click();
  assert.equal(await opticalPage.locator(".sheet.sheet-a5").count(), 1);
  const draftChart = await context.newPage();
  await draftChart.goto(`${page.url()}/print`);
  await draftChart.getByRole("button", { name: "下書きとして印刷" }).waitFor();
  assert.equal(await draftChart.locator(".sheet .print-watermark").count(), 1, "a draft chart prints with the watermark");
  await draftChart.close();
  await opticalPage.close();

  // 紹介状を作成・確定・印刷（左の「ファイル」タブの文書から）
  await page.getByRole("tab", { name: "ファイル" }).click();
  await page.locator(".cl-files-tools .cl-menu > summary").filter({ hasText: "文書作成" }).click();
  await page.getByRole("button", { name: "紹介状を作成" }).click();
  await page.getByRole("heading", { name: /診療情報提供書/ }).waitFor();
  // 医療機関情報の入力が差出人に入る
  await page.locator(".doc-preview-pane .ls-from").filter({ hasText: "スモーク眼科クリニック" }).filter({ hasText: "FAX 03-1234-5679" }).waitFor();
  const documentUrl = page.url();
  assert.match(documentUrl, /\?from=%2Fencounters%2F/u, "a document opened from the chart remembers the chart");
  // 様式11の順（備考にアレルギー）。紙の日付は和暦だけ（#99）。差出人の医師は下書きでも出る
  const referralBody = await page.locator("textarea.document-body").inputValue();
  assert.deepEqual([...referralBody.matchAll(/^【([^】]+)】/gmu)].map((match) => match[1]), ["傷病名", "紹介目的", "既往歴及び家族歴", "症状経過及び検査結果", "治療経過", "現在の処方", "備考"]);
  assert.match(referralBody, /【備考】\nアレルギー・副作用歴: ペニシリン系（発疹）/u);
  const sheetText = await page.locator(".doc-preview-pane .letter-sheet").innerText();
  assert.match(sheetText, /令和\d+年\d+月\d+日/u);
  assert.doesNotMatch(sheetText, /\d{4}-\d{2}-\d{2}|\d{4}\/\d{2}\/\d{2}/u, "one date style on the letter");
  assert.notEqual((await page.locator(".doc-preview-pane .ls-sign-name").innerText()).trim(), "", "the sender doctor shows on a draft");
  // 「← カルテ」で元のカルテへ戻る。もう一度「紹介状を作成」を押すと、新しく作らず「続きから」を先に出す（#85）
  await page.getByRole("link", { name: /^カルテ/u }).click();
  await page.waitForURL(/\/encounters\//u);
  await page.getByRole("tab", { name: "ファイル" }).click();
  await page.locator(".cl-files-list").getByText("診療情報提供書").first().waitFor();
  await page.locator(".cl-files-tools .cl-menu > summary").filter({ hasText: "文書作成" }).click();
  await page.getByRole("button", { name: "紹介状を作成" }).click();
  const continueDialog = page.getByRole("dialog", { name: "紹介状を作成" });
  await continueDialog.getByRole("heading", { name: "続きから（下書き）" }).waitFor();
  assert.equal(await continueDialog.getByRole("button", { name: /^診療情報提供書/u }).count(), 1);
  await continueDialog.getByRole("button", { name: /^診療情報提供書/u }).click();
  await page.waitForURL(documentUrl);
  await page.getByRole("heading", { name: /診療情報提供書/ }).waitFor();
  // 紹介目的が空の紹介状は確定できない
  await page.locator(".doc-checks").getByText("紹介目的が空です。").waitFor();
  await page.getByRole("button", { name: "確定する" }).click();
  assert.equal(await page.getByRole("dialog").getByRole("button", { name: "確定する" }).isDisabled(), true);
  await page.getByRole("dialog").getByRole("button", { name: "戻って編集" }).click();
  // 印刷プレビューは保存してから開く（打った直後の入力も紙に出る）。下書きは紙にも透かし
  await page.getByLabel("宛先 医療機関").fill("県立中央病院");
  // 敬称: 未設定は従来どおり「先生 御侍史」。「御中」にすると施設宛ての宛名になる
  await page.locator(".doc-preview-pane .ls-to-doctor").filter({ hasText: "ご担当 先生 御侍史" }).waitFor();
  await page.getByLabel("宛先 敬称").selectOption("御中");
  await page.locator(".doc-preview-pane .ls-to-inst").filter({ hasText: "県立中央病院 御中" }).waitFor();
  assert.equal(await page.locator(".doc-preview-pane .ls-to-doctor").count(), 0, "no doctor line when addressed to the institution");
  await page.getByRole("button", { name: "印刷プレビュー" }).click();
  await page.waitForURL(/\/documents\/[^/]+\/print(\?|$)/u);
  await page.locator(".sheet").getByText("県立中央病院").waitFor();
  await page.locator(".sheet .ls-to-inst").filter({ hasText: "県立中央病院 御中" }).waitFor();
  assert.equal(await page.locator(".sheet .print-watermark").count(), 1);
  await page.getByRole("button", { name: "下書きとして印刷" }).waitFor();
  await page.getByRole("link", { name: "文書に戻る", exact: true }).click();
  await page.waitForURL(documentUrl);
  await page.getByRole("textbox", { name: "紹介目的", exact: true }).fill("緑内障の精査をお願いいたします。");
  assert.match(await page.locator("textarea.document-body").inputValue(), /【紹介目的】\n緑内障の精査をお願いいたします。\n/u);
  await page.locator(".doc-preview-pane .ls-grid").getByText("緑内障の精査をお願いいたします。").waitFor();
  // カルテから挿入: 既にある本文は変えず、末尾（カーソル位置）に足すだけ
  const bodyBefore = await page.locator("textarea.document-body").inputValue();
  await page.getByRole("button", { name: "カルテから挿入", exact: true }).first().click();
  await page.getByRole("button", { name: /^選んだ [1-9]\d* 件をカーソル位置に挿入$/u }).click();
  const bodyAfter = await page.locator("textarea.document-body").inputValue();
  assert.equal(bodyAfter.startsWith(bodyBefore), true, `inserting keeps the existing text\n${JSON.stringify(bodyBefore)}\n${JSON.stringify(bodyAfter)}`);
  assert.equal(bodyAfter.length > bodyBefore.length, true);
  await page.getByText("保存済み").waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: "確定する" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "確定する" }).click();
  await page.getByRole("button", { name: "複製して修正" }).waitFor();
  await page.locator(".doc-done").getByRole("button", { name: "印刷する" }).waitFor();
  assert.equal(await page.locator("textarea.document-body").count(), 0, "a finalized document is shown read-only");
  const letter = await context.newPage();
  await letter.goto(`${documentUrl}/print`);
  await letter.locator(".sheet").getByText("県立中央病院").waitFor();
  await letter.getByRole("button", { name: "印刷", exact: true }).waitFor();
  assert.equal(await letter.locator(".print-watermark").count(), 0);
  await letter.close();
  // 複製した下書きは破棄できる（一覧から消える）
  await page.getByRole("button", { name: "複製して修正" }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/documents/") && url.href !== documentUrl);
  await page.locator('summary[aria-label="文書のその他の操作"]').click();
  await page.getByRole("button", { name: "下書きを破棄" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "破棄する" }).click();
  // 破棄したら、文書を開いた元のカルテへ戻る（患者ページではない）
  await page.waitForURL(/\/encounters\//u);

  assert.deepEqual(pageErrors, []);
  await context.close();
}

async function runReceptionFlow(browser) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 1000 }, acceptDownloads: true });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await loginWithRetry(page, "clerk");
  await page.goto(`${baseUrl}/reception`);
  await page.getByRole("heading", { name: "受付", exact: true }).waitFor();

  // デジカルの受付一覧: フラットな 1 枚の表（段階ごとのまとまり・人数チップはない）。列の順はデジカルと同じ
  const table = page.getByRole("table", { name: "受付一覧" });
  await table.waitFor();
  assert.equal(await page.locator(".flow-chips, .flow-group").count(), 0, "no grouped list and no count chips");
  const headers = await table.locator("thead .rc-sort").allInnerTexts();
  // 先頭はトプコンの患者マーク、ステータスの後はトプコンの場所（replicate-2）
  // 生年月日・目的は既定で隠す（デジカルの既定の表示に無い列。1366×768 で横にスクロールしない。絞り込みの「表示する列」で出せる）
  assert.deepEqual(headers.map((text) => text.replace(/[▲▼↕]/gu, "").trim()).slice(0, 10), ["マーク", "番号", "予約時間", "受付時間", "ステータス", "場所", "患者番号", "氏名", "年齢", "診療科"]);
  assert.deepEqual(headers.map((text) => text.replace(/[▲▼↕]/gu, "").trim()).slice(-4), ["会計", "進捗", "散瞳", "待ち"]);
  assert.equal(await table.getByRole("button", { name: "待ち時間", exact: true }).count(), 1, "the short heading keeps the full name for screen readers");
  await page.getByText("全 0件").waitFor();
  assert.equal(await page.title(), "受付｜ハルナス", "each page has its own tab title");

  // 予約（2 列のダイアログ）: 予約状況の枠を押すと予約日・予約時間に入る。医師・診療科を選ぶ
  await page.getByRole("button", { name: "予約を追加" }).click();
  const booking = page.getByRole("dialog", { name: "予約登録" });
  await booking.getByText("患者を選ぶと、その人の予約が出ます。").waitFor();
  await booking.getByLabel("患者を検索").fill("試験");
  await booking.getByRole("button", { name: /試験 一郎/ }).click();
  await booking.getByText("予約はありません。").waitFor();
  await booking.getByRole("button", { name: "予約状況" }).click();
  const jst = new Date(Date.now() + 9 * 3600000);
  await booking.getByRole("button", { name: new RegExp(`^${jst.getUTCMonth() + 1}月${jst.getUTCDate()}日\\(.\\) 9:30 予約0件$`, "u") }).click();
  assert.equal(await booking.getByRole("radio", { name: /^09:30 予約/u }).getAttribute("aria-checked"), "true", "a slot in the booking grid fills the time");
  // 時刻はその日の枠（30 分）から件数を見て選ぶ。枠の途中（10:07 など）は選べない
  assert.equal(await booking.locator("input[type=time]").count(), 0, "no free time input for bookings");
  assert.equal(await booking.getByRole("radio", { name: /^10:00 予約\d+件/u }).count(), 1);
  // 選択肢が眼科だけの診療科は出さない
  assert.equal(await booking.getByLabel("診療科").count(), 0, "a department field with a single choice is hidden");
  await booking.getByLabel("医師").selectOption({ label: "医師" });
  await booking.getByRole("button", { name: "登録", exact: true }).click();
  await page.locator(".rc-toast").filter({ hasText: /^\d+\/\d+\(.\) 09:30 試験 一郎さんを予約しました/u }).waitFor();
  const row = page.locator(".rc-row").filter({ hasText: "試験 一郎" });
  await row.waitFor();
  assert.equal(await statusOf(row), "booked");
  assert.equal((await row.locator(".rc-col-no").innerText()).trim(), "-");
  assert.equal((await row.locator(".rc-col-time .mono").innerText()).trim(), "09:30");
  // 予約時刻を過ぎて来院していなければ「遅れ」の印（今の時刻しだい）
  const jstMinutes = jst.getUTCHours() * 60 + jst.getUTCMinutes();
  assert.equal(await row.locator(".rc-late").count(), jstMinutes > 9 * 60 + 30 ? 1 : 0, "late bookings are marked");
  await row.locator(".rc-col-doctor").getByText("医師").waitFor();
  // 当日受付で予約のある患者を選ぶと「この予約で受付」を出し、新しい行は作らせない
  await page.getByRole("button", { name: "当日受付" }).click();
  const bookedWalkIn = page.getByRole("dialog", { name: "当日受付" });
  await bookedWalkIn.getByLabel("患者を検索").fill("試験");
  await bookedWalkIn.getByRole("button", { name: /試験 一郎/u }).click();
  await bookedWalkIn.getByText("本日 09:30 の予約があります。").waitFor();
  assert.equal(await bookedWalkIn.getByRole("button", { name: "登録", exact: true }).isDisabled(), true, "no second row for a booked patient");
  await bookedWalkIn.getByRole("button", { name: "キャンセル" }).click();
  // 予約済の行の［受付］で受付中にすると受付になる（番号 001）。動いた行は数秒光る
  await row.getByRole("button", { name: "試験 一郎 を受付" }).click();
  await waitForStatus(row, "checked_in");
  assert.equal(await row.evaluate((node) => node.classList.contains("is-flash")), true, "the moved row is highlighted");
  assert.equal((await row.locator(".rc-col-no").innerText()).trim(), "001");
  // 行の［カルテ］: 押すと何が起きるかは title で分かる（カルテを書けない受付の役割では、カルテが無ければ患者のページ）
  assert.equal(await row.getByRole("button", { name: "試験 一郎 のカルテ" }).getAttribute("title"), "この日のカルテはまだありません（患者のページを開きます）");

  // 当日受付で候補が出たら、候補を選ぶか「別の人として登録」を押すまで登録できない（同じ人の二重登録を防ぐ）
  await page.getByRole("button", { name: "当日受付" }).click();
  const duplicateCheck = page.getByRole("dialog", { name: "当日受付" });
  await duplicateCheck.getByLabel("患者を検索").fill("試験");
  await duplicateCheck.getByRole("button", { name: /試験 一郎/ }).waitFor();
  assert.match(await duplicateCheck.locator(".candidate").first().innerText(), /1948\(S23\)\/11\/02/u, "candidates show the birth date with the era");
  assert.equal(await duplicateCheck.getByRole("button", { name: "仮患者として受付", exact: true }).isDisabled(), true, "a candidate must be chosen first");
  await duplicateCheck.getByRole("button", { name: "別の人として登録" }).click();
  assert.equal(await duplicateCheck.getByRole("button", { name: "仮患者として受付", exact: true }).isDisabled(), true, "初診 or 再診 must be chosen");
  await duplicateCheck.getByRole("radio", { name: "再診" }).click();
  assert.equal(await duplicateCheck.getByRole("button", { name: "仮患者として受付", exact: true }).isDisabled(), false);
  await duplicateCheck.getByRole("button", { name: "キャンセル" }).click();

  // 予約なし・未登録の当日受付 → 患者登録（行の「…」メニューから）
  await page.getByRole("button", { name: "当日受付" }).click();
  await page.getByLabel("患者を検索").fill("飛込 花子");
  await page.getByRole("dialog", { name: "当日受付" }).getByRole("radio", { name: "初診" }).click();
  await page.getByRole("dialog", { name: "当日受付" }).getByRole("button", { name: "仮患者として受付", exact: true }).click();
  const walkIn = page.locator(".rc-row").filter({ hasText: "飛込 花子" });
  await walkIn.waitFor();
  assert.equal((await walkIn.locator(".rc-col-no").innerText()).trim(), "002");
  // 未登録の［カルテ］は押すと理由（患者登録が先）を出す
  assert.equal(await walkIn.getByRole("button", { name: "飛込 花子 のカルテ" }).getAttribute("title"), "患者登録が先です（押すと患者登録を開きます）");
  await walkIn.locator("summary").click();
  await walkIn.getByRole("menuitem", { name: "患者登録" }).click();
  // 共通の登録ダイアログ: 項目はデジカルの順（患者番号が先頭）。フリガナは必須で、ひらがなはカタカナにそろえる
  const registerDialog = page.getByRole("dialog", { name: /患者登録/u });
  assert.equal(await registerDialog.evaluate((node) => document.activeElement === node.querySelector("#reg-number")), true, "the patient number comes first");
  assert.equal(await registerDialog.getByRole("button", { name: "登録して受付に紐づける" }).isDisabled(), true, "kana is required");
  assert.equal(await registerDialog.getByRole("button", { name: "登録して受付", exact: true }).count(), 0, "linking an existing reception has no second reception button");
  await registerDialog.getByLabel("フリガナ").fill("とびこみ はなこ");
  await registerDialog.getByLabel("フリガナ").blur();
  assert.equal(await registerDialog.getByLabel("フリガナ").inputValue(), "トビコミ ハナコ");
  await registerDialog.getByText("保険証・資格確認はレセコンで登録します。").waitFor();
  // 性別（不明も選べる）と生年月日は必須。入力欄の Enter では登録しない
  assert.equal(await registerDialog.getByRole("button", { name: "登録して受付に紐づける" }).isDisabled(), true, "sex and birth date are required");
  await registerDialog.getByRole("radio", { name: "不明" }).click();
  await registerDialog.getByLabel("生年月日", { exact: true }).fill("S45.4.1");
  await registerDialog.getByLabel("電話番号1").press("Enter");
  assert.equal(await registerDialog.count(), 1, "Enter does not register");
  await registerDialog.getByRole("button", { name: "登録して受付に紐づける" }).click();
  await walkIn.getByText("未登録").waitFor({ state: "detached" });

  // ステータスはメニューでどこへでも（処置中・不在・予約済へ戻す）。受付し直しても番号は最初のまま。取消は最後（確認つき）
  await walkIn.getByRole("button", { name: "飛込 花子 のステータス", exact: true }).click();
  const menu = (await walkIn.getByRole("menuitemradio").allInnerTexts()).map((text) => text.replace("✓", "").trim());
  assert.deepEqual(menu, ["予約済", "受付中", "診察待", "診察中", "検査中", "処置中", "会計待", "会計済", "再計待", "不在", "受付取消"]);
  assert.equal(await walkIn.getByRole("menuitemradio", { name: "再計待" }).isDisabled(), true, "再計待 is derived from billing");
  await page.keyboard.press("Escape");
  for (const status of ["in_treatment", "absent", "booked", "checked_in"]) {
    await pickStatus(walkIn, "飛込 花子", status);
    await waitForStatus(walkIn, status);
  }
  assert.equal((await walkIn.locator(".rc-col-no").innerText()).trim(), "002", "the queue number stays from the first check-in");

  // 受付メモ・患者メモ: セルを押すと小さなダイアログ
  await row.getByRole("button", { name: /試験 一郎 の受付メモ/u }).click();
  await page.getByRole("dialog", { name: /受付メモ/u }).getByLabel("受付メモ").fill("保険証確認");
  await page.getByRole("dialog", { name: /受付メモ/u }).getByRole("button", { name: "保存" }).click();
  await row.locator(".rc-col-receptionMemo").getByText("保険証確認").waitFor();
  await row.getByRole("button", { name: /試験 一郎 の患者メモ/u }).click();
  await page.getByRole("dialog", { name: /患者メモ/u }).getByLabel("患者メモ").fill("耳が遠い");
  await page.getByRole("dialog", { name: /患者メモ/u }).getByRole("button", { name: "保存" }).click();
  await row.locator(".rc-col-patientMemo").getByText("耳が遠い").waitFor();
  assert.equal((await row.locator(".rc-col-previous").innerText()).trim(), "初");

  // 絞り込み: ステータスを外すと「表示数 / 全数件」、表示する列は端末に記憶する。×で解除
  await page.getByRole("button", { name: "絞り込み", exact: true }).click();
  const filter = page.getByRole("dialog", { name: "絞り込み" });
  await filter.getByRole("checkbox", { name: /受付中/u }).uncheck();
  await page.getByText("0 / 2件").waitFor();
  await filter.getByRole("checkbox", { name: "待ち時間" }).uncheck();
  assert.equal(await table.locator("th.rc-col-wait").count(), 0);
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.localStorage.getItem("halunasu-eye-reception-columns"))).sort(), ["birth", "purpose", "wait"]);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "絞り込みを解除" }).click();
  await page.getByText("全 2件").waitFor();
  await page.reload();
  await row.waitFor();
  assert.equal(await table.locator("th.rc-col-wait").count(), 0, "hidden columns are remembered on this device");
  await page.getByRole("button", { name: "絞り込み", exact: true }).click();
  await filter.getByRole("checkbox", { name: "待ち時間" }).check();
  await page.keyboard.press("Escape");
  // 見出しで並べ替え（氏名はカナ順）
  await table.getByRole("button", { name: /^氏名/u }).click();
  assert.equal(await table.locator("th.rc-col-name").getAttribute("aria-sort"), "ascending");
  assert.deepEqual((await table.locator("tbody .rc-kana").allInnerTexts()).map((text) => text.trim()), ["シケン イチロウ", "トビコミ ハナコ"]);
  await table.getByRole("button", { name: /^番号/u }).click();

  // 患者検索のモーダル（ヘッダーの虫めがね）: 行に［表示］［編集］［受付］［予約］、右上に［新規患者登録］
  const search = await searchPatient(page, "しけん");
  const found = search.locator(".ps-row").filter({ hasText: "試験 一郎" });
  await found.waitFor();
  // モーダルから新規登録: 入力した語が登録欄に入り、似た患者があれば警告が出る。Esc は登録だけを閉じる
  await search.getByRole("button", { name: "新規患者登録" }).click();
  const headerDialog = page.getByRole("dialog", { name: "新規患者を登録" });
  assert.equal(await headerDialog.getByLabel("フリガナ").inputValue(), "シケン");
  await headerDialog.getByText("似た患者がいます").waitFor();
  await headerDialog.locator(".register-similar").getByText("試験 一郎").waitFor();
  await page.keyboard.press("Escape");
  await headerDialog.waitFor({ state: "detached" });
  await search.waitFor();
  // 背景を押すと閉じる（入力を変えていなければそのまま、変えていれば確かめる）
  await search.getByRole("button", { name: "新規患者登録" }).click();
  await headerDialog.waitFor();
  await page.mouse.click(4, 4);
  await headerDialog.waitFor({ state: "detached" });
  await search.waitFor();
  await search.getByRole("button", { name: "新規患者登録" }).click();
  await headerDialog.getByLabel("氏名").fill("背景 確認");
  // 入力途中で閉じるときは、画面内の確認の窓で確かめる（ブラウザ標準の confirm は出さない）
  const nativeAsked = [];
  const onNative = async (dialog) => { nativeAsked.push(dialog.message()); await dialog.dismiss(); };
  page.on("dialog", onNative);
  await page.mouse.click(4, 4);
  const discard = page.getByRole("alertdialog", { name: "入力中の内容を破棄して閉じますか？" });
  await discard.waitFor();
  await discard.getByRole("button", { name: "キャンセル" }).click();
  await discard.waitFor({ state: "detached" });
  assert.equal(await headerDialog.count(), 1, "cancelling the confirm keeps the dialog");
  await headerDialog.getByLabel("氏名").focus();
  await page.keyboard.press("Escape");
  await discard.getByRole("button", { name: "破棄して閉じる" }).click();
  await headerDialog.waitFor({ state: "detached" });
  page.off("dialog", onNative);
  assert.deepEqual(nativeAsked, [], "no browser-native confirm");
  await search.waitFor();
  await found.getByText("耳が遠い").waitFor();
  for (const name of ["表示", "編集", "受付", "予約"]) await found.getByRole("button", { name, exact: true }).waitFor();
  // 新規患者登録 → ［登録して受付］で受付登録へ続け、受付一覧に行が増える
  await search.getByLabel("検索する語").fill("とうろく たろう");
  await search.getByRole("button", { name: "新規患者登録" }).click();
  const newPatient = page.getByRole("dialog", { name: "新規患者を登録" });
  assert.equal(await newPatient.getByLabel("フリガナ").inputValue(), "トウロク タロウ");
  await newPatient.getByLabel("氏名").fill("登録 太郎");
  await newPatient.getByLabel("都道府県").selectOption("東京都");
  await newPatient.getByLabel("電話番号1").fill("03-1234-5678");
  await newPatient.getByRole("radio", { name: "男性" }).click();
  await newPatient.getByLabel("生年月日", { exact: true }).fill("19800101");
  await newPatient.getByRole("button", { name: "登録して受付", exact: true }).click();
  const receive = page.getByRole("dialog", { name: "受付登録" });
  await receive.getByRole("button", { name: "登録", exact: true }).click();
  await search.waitFor({ state: "detached" });
  const added = page.locator(".rc-row").filter({ hasText: "登録 太郎" });
  await added.waitFor();
  assert.equal((await added.locator(".rc-col-no").innerText()).trim(), "003");

  // 状態を進める（検査中 → 診察待）
  await pickStatus(row, "試験 一郎", "in_exam");
  await waitForStatus(row, "in_exam");
  await pickStatus(row, "試験 一郎", "waiting_doctor");
  await waitForStatus(row, "waiting_doctor");
  // 予約状況の画面（受付の［予約状況］から）: 週 × 時間の表に件数が出る
  await page.getByRole("main").getByRole("link", { name: "予約状況" }).click();
  await page.getByRole("heading", { name: "予約状況", exact: true }).waitFor();
  // 予約のある枠は、押すとその枠の一覧（名前は枠に出さず、一覧で見る）
  await page.getByRole("button", { name: new RegExp(`^${jst.getUTCMonth() + 1}月${jst.getUTCDate()}日\\(.\\) 9:30 予約1件（一覧を開く）$`, "u") }).click();
  await page.locator(".bk-slot-dialog").getByText("試験 一郎").waitFor();
  await page.locator(".bk-slot-dialog").getByRole("button", { name: "閉じる" }).click();
  await page.getByRole("link", { name: "受付一覧へ" }).click();
  await row.waitFor();

  // 会計: 会計待で確定済みの行に［会計］。確認 → 1 人分の連携（POST /billing/send）→ CSV を保存（一覧と応答を差し替えて確かめる）
  await page.route(/\/v1\/eye\/appointments\?date=/u, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const target = body.appointments.find((item) => item.patientName === "飛込 花子");
    if (target) {
      target.status = "checkout";
      target.displayStatus = "checkout";
      body.encountersByPatient[target.patientId] = { encounterId: "enc_smoke", status: "finalized", exam: {}, orders: [] };
    }
    await route.fulfill({ response, json: body });
  });
  let sent = null;
  await page.route(/\/v1\/eye\/billing\/send$/u, async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { handoff: { handoffId: "ebh_smoke1" }, csv: "区分,名称\n", appointment: null, appointmentMoved: true, appointmentError: null } });
  });
  await page.reload();
  await walkIn.getByRole("button", { name: "会計", exact: true }).click();
  await page.getByRole("alertdialog", { name: /レセコンへ会計情報を渡しますか/u }).waitFor();
  const [handoffCsv] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "渡す", exact: true }).click()]);
  assert.match(handoffCsv.suggestedFilename(), /^eye-billing-\d{4}-\d{2}-\d{2}-smoke1\.csv$/u);
  assert.equal(sent.encounterId, "enc_smoke");
  assert.ok(sent.appointmentId, "the reception is sent so the API can mark it paid");
  await page.getByText(/会計情報を渡しました/u).waitFor();
  await page.unrouteAll({ behavior: "wait" });

  // 会計連携（デジカルの会計と同じく 1 人ずつ）: 行の［連携］→ 確認 → CSV を保存して連携済。受付の順の平らな表
  await page.getByRole("link", { name: "会計連携" }).click();
  const billRow = (state, name) => page.locator(`.bill-row-wrap[data-state="${state}"]`).filter({ hasText: name }).first();
  const pendingRow = billRow("pending", "見本 花子");
  await pendingRow.waitFor();
  await page.locator('.bill-row-wrap[data-state="draft"]').first().waitFor();
  assert.match(await pendingRow.locator(".bill-summary").innerText(), /処方\d/u);
  // 行を開けることを示す ▸（2026-11-21 #69）。連携のボタンは行の右端の 1 か所だけ
  assert.equal(await pendingRow.locator(".bill-caret").getAttribute("data-dir"), "right");
  assert.equal(await page.getByRole("button", { name: /全件 CSV/u }).isVisible(), false, "the all-day CSV is tucked away in the menu");
  assert.equal(await page.locator(".bill-selbar").count(), 0, "nobody is selected for the bulk handoff at first");
  // 行を開くと区分ごとの品目。連絡票は 1 人 1 枚で、その人だけを印刷する
  await pendingRow.locator(".flow-row-open").click();
  const detail = page.locator(".bill-detail").first();
  await detail.locator(".bill-items").waitFor();
  assert.equal(await pendingRow.locator(".bill-caret").getAttribute("data-dir"), "down");
  assert.equal(await detail.getByRole("button", { name: /を連携$|この人を連携/u }).count(), 0, "the detail has no second handoff button");
  await page.evaluate(() => {
    window.__printed = [];
    window.print = () => window.__printed.push(document.querySelectorAll(".bill-slips .bill-slip").length);
  });
  await detail.getByRole("button", { name: "この人の連絡票を印刷" }).click();
  // replicate-2（admin）: まず紙面のプレビュー（デジカルの帳票の PDF 表示）。［印刷］で印刷し、プレビューは閉じるまで残る
  const slipPreview = page.getByRole("dialog", { name: "会計連絡票" });
  await slipPreview.locator(".bill-slip").first().waitFor();
  assert.equal(await slipPreview.locator(".bill-slip").count(), 1, "the preview shows only that patient's slip");
  await slipPreview.getByRole("button", { name: "印刷", exact: true }).click();
  await page.waitForFunction(() => window.__printed.length === 1);
  await slipPreview.getByRole("button", { name: "閉じる" }).click();
  await slipPreview.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.__printed), [1]);
  // 全件 CSV は「…」から、確認してから
  await page.locator("summary[aria-label=\"会計連携のその他の操作\"]").click();
  await page.getByRole("button", { name: /全件 CSV/u }).click();
  await page.getByRole("dialog").getByText(/取込には使わないでください/u).waitFor();
  const [allDay] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "確認用に保存する" }).click()]);
  assert.match(allDay.suggestedFilename(), /-all\.csv$/u);
  // 1 人ずつ連携。確認は Esc でやめられる
  const sendDialog = page.getByRole("dialog", { name: /会計情報をレセコンへ渡しますか/u });
  await pendingRow.getByRole("button", { name: "見本 花子 を連携" }).click();
  await sendDialog.locator(".bill-items").waitFor();
  await page.keyboard.press("Escape");
  await sendDialog.waitFor({ state: "detached" });
  await pendingRow.getByRole("button", { name: "見本 花子 を連携" }).click();
  let [latestDownload] = await Promise.all([page.waitForEvent("download"), sendDialog.getByRole("button", { name: "連携する" }).click()]);
  // CSV の名前に患者番号と版（#71）
  assert.match(latestDownload.suggestedFilename(), /^eye-billing-\d{4}-\d{2}-\d{2}-(受付\d+-)?患者1001-v\d+\.csv$/u);
  await page.getByText(/見本 花子さんを連携しました。/u).waitFor();
  await billRow("handed_off", "見本 花子").locator(".bill-state").filter({ hasText: "連携済" }).waitFor();
  // 残りの未連携は、選んでまとめて連携もできる（補助）
  if (await page.locator('.bill-row-wrap[data-state="pending"]').count()) {
    await page.getByLabel("未連携の全員を選ぶ").check();
    const selbar = page.locator(".bill-selbar");
    assert.match(await selbar.innerText(), /人を選択中/u);
    // まとめても確認の窓を出す（人数・誰か・品目。#54）
    await selbar.getByRole("button", { name: "まとめて連携（CSV）" }).click();
    const bulkDialog = page.getByRole("dialog", { name: /人分の会計情報をまとめてレセコンへ渡しますか/u });
    await bulkDialog.locator(".bill-bulk-list li").first().waitFor();
    [latestDownload] = await Promise.all([page.waitForEvent("download"), bulkDialog.getByRole("button", { name: /人を連携する$/u }).click()]);
    await page.getByText(/人をまとめて連携しました。/u).waitFor();
    await selbar.waitFor({ state: "detached" });
  }
  // その回の CSV を取り直せる（連携したときと同じ中身）
  await page.getByRole("button", { name: /連携の記録/u }).click();
  const [again] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "この回の CSV" }).first().click()]);
  assert.equal(readFileSync(await again.path(), "utf8"), readFileSync(await latestDownload.path(), "utf8"));
  // 日付を変えると通知は消え、今日でないことを示す。会計の状態の絞り込みは日付を移っても保つ（#110 A03）
  await page.getByRole("button", { name: /^未連携/u }).click();
  await page.getByRole("button", { name: "前日" }).click();
  await page.getByText(/今日ではありません/u).waitFor();
  assert.equal(await page.getByText(/連携しました。/u).count(), 0);
  assert.equal(await page.getByRole("button", { name: /^未連携/u }).getAttribute("aria-pressed"), "true");
  await page.getByText("この日の未連携は0件です。").waitFor();
  await page.getByRole("button", { name: "今日", exact: true }).click();
  await page.getByRole("button", { name: /^すべて/u }).click();

  // 再計待: 前回の品目と違う行は差分チップを出し、差分を見てから［再連携］する（前回の品目は応答を差し替えて作る）
  const dayRoute = /\/v1\/eye\/billing\/day\?/u;
  await page.route(dayRoute, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const target = body.encounters.find((item) => item.handoff.state === "handed_off" && item.items.length > 0);
    if (target) {
      target.handoff = {
        ...target.handoff,
        state: "changed",
        previousItems: [...target.items.slice(1), { category: "処方", code: "", name: "旧点眼薬", eye: "ou", quantity: 1, unit: "本", days: null, route: "院外", usage: "", note: "" }],
        previousDiagnoses: []
      };
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  const changedRow = page.locator('.bill-row-wrap[data-state="changed"]').first();
  await changedRow.locator(".bill-chip.is-removed").filter({ hasText: "旧点眼薬" }).waitFor();
  await changedRow.locator(".bill-state").filter({ hasText: "再計待" }).waitFor();
  assert.equal(await page.locator('.bill-row-wrap[data-state="changed"] input[type=checkbox]').count(), 0, "rows that need another handoff are never bulk-selected");
  await page.getByRole("button", { name: /^再計待/u }).click();
  assert.equal(await page.locator(".bill-rows > .bill-row-wrap").count(), await page.locator('.bill-rows > .bill-row-wrap[data-state="changed"]').count(), "the tab shows only rows waiting for another handoff");
  await changedRow.locator(".flow-row-open").click();
  await page.locator(".bill-diff-row.is-removed").filter({ hasText: "旧点眼薬" }).waitFor();
  await page.locator(".bill-diff-row.is-added").first().waitFor();
  await page.getByText(/前回分（v\d+）を取り消すか直してから/u).waitFor();
  await changedRow.locator(".bill-actions").getByRole("button", { name: /を再連携$/u }).click();
  const resendDialog = page.getByRole("dialog", { name: /もう一度レセコンへ渡しますか/u });
  await resendDialog.getByText(/−旧点眼薬/u).waitFor();
  const [redo] = await Promise.all([page.waitForEvent("download"), resendDialog.getByRole("button", { name: "再連携する" }).click()]);
  assert.match(redo.suggestedFilename(), /^eye-billing-/u);
  await page.getByText(/再連携しました。/u).waitFor();
  await page.unrouteAll({ behavior: "wait" });
  // 連携済みの行のメニュー: CSV をもう一度保存・連携を取り消す（#72）
  await page.reload();
  const handedRow = page.locator('.bill-row-wrap[data-state="handed_off"]').first();
  await handedRow.locator("summary[aria-label$='のその他の操作']").click();
  const [resaved] = await Promise.all([page.waitForEvent("download"), handedRow.getByRole("button", { name: "CSV をもう一度保存" }).click()]);
  assert.match(resaved.suggestedFilename(), /^eye-billing-/u);
  await handedRow.locator("summary[aria-label$='のその他の操作']").click();
  await handedRow.getByRole("button", { name: "連携を取り消す…" }).click();
  const cancelDialog = page.getByRole("dialog", { name: /の連携を取り消しますか/u });
  await cancelDialog.getByText(/レセコン側で取り消してください/u).waitFor();
  await cancelDialog.getByRole("button", { name: "連携を取り消す" }).click();
  await page.getByText(/の連携を取り消しました。/u).waitFor();

  // ログアウトは利用者メニューの中。病院コードは端末に覚え、次回は入力を省く
  await page.locator(".eh-user-button").click();
  await page.getByRole("button", { name: "ログアウト" }).click();
  await page.locator(".operator-gate-remembered").getByText(LOCAL_ORGANIZATION_CODE).waitFor();
  assert.equal(await page.getByLabel("病院コード").count(), 0);
  await page.getByRole("button", { name: "変更" }).click();
  await page.getByLabel("病院コード").waitFor();

  assert.deepEqual(pageErrors, []);
  await context.close();
}

async function runOrthoptistFlow(browser) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page, "orthoptist");
  // 診察: 受付で検査を終えた患者が「診察待ち」に出て、ナビに人数が出る。要対応のチップで一覧を切り替える
  // 患者一覧: 最初は「診察待」のタブ。行を 1 回押すと右に概要（カルテは開かない）
  await page.getByRole("heading", { name: "診察", exact: true }).waitFor();
  const waitingRow = page.locator(".consult-row.stage-waiting").filter({ hasText: "試験 一郎" });
  await waitingRow.waitFor();
  assert.equal(await page.getByRole("tab", { name: /^診察待/u }).getAttribute("aria-selected"), "true");
  assert.equal((await page.locator(".eh-tool-list .eh-badge").innerText()).trim(), "1");
  assert.equal(await page.locator(".eh-tool-list").getAttribute("aria-label"), "患者リスト（診察）（診察待 1人）");
  // 施設管理は管理者だけ（視能訓練士の利用者メニューには出ない）
  await page.locator(".eh-user-button").click();
  await page.locator(".eh-user-list").getByRole("button", { name: "ログアウト" }).waitFor();
  assert.equal(await page.locator(".eh-user-list").getByRole("link").count(), 0, "non-admins have no 施設管理 entry");
  await page.locator(".eh-user-button").click();
  await waitingRow.click();
  const summary = page.getByRole("region", { name: /^カルテ概要/u });
  await summary.getByRole("button", { name: "診察開始" }).waitFor();
  await summary.locator(".ps-info").getByText("試験 一郎").waitFor();
  assert.equal(new URL(page.url()).pathname, "/", "a single click must not open the chart");
  assert.equal(await waitingRow.getAttribute("aria-selected"), "true");
  assert.equal(await page.getByRole("button", { name: "次の患者" }).isEnabled(), true);
  // ==== replicate-2 eye: 1280px 以上では概要の右に縦のランチャー（診察開始・カルテ・検査入力・患者・視力眼圧・画像・IOL・次の患者） ====
  await page.setViewportSize({ width: 1366, height: 768 });
  const launcher = page.getByRole("navigation", { name: "選んだ患者の操作" });
  await launcher.getByRole("button", { name: /診察開始/u }).waitFor();
  for (const name of ["患者", "視力眼圧", "画像", "IOL"]) await launcher.getByRole("link", { name: new RegExp(name, "u") }).first().waitFor();
  assert.equal(await summary.getByRole("button", { name: "診察開始" }).count(), 0, "actions move to the launcher");
  await page.setViewportSize({ width: 1024, height: 768 });
  await summary.getByRole("button", { name: "診察開始" }).waitFor();
  await page.getByRole("tab", { name: /^未確定カルテ/u }).click();
  await page.getByRole("region", { name: "未確定カルテ" }).waitFor();
  await page.getByRole("tab", { name: /^すべて/u }).click();
  await page.locator(".consult-row").filter({ hasText: "試験 一郎" }).waitFor();
  await openPatientFromSearch(page, "試験", "試験 一郎");
  await page.getByRole("button", { name: "初診カルテを作成" }).click();
  await page.getByRole("heading", { name: "検査", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /次へ/u }).count(), 0, "orthoptists cannot finalize");
  await page.getByText("確定は医師が行います").waitFor();
  const encounterUrl = page.url();

  // 当日受付（受付済）を 1 件作り、検査ページの「検査終了 → 診察待ちへ」で進める
  await page.goto(`${baseUrl}/reception`);
  await page.getByRole("button", { name: "当日受付" }).click();
  await page.getByLabel("患者を検索").fill("試験");
  await page.getByRole("dialog").getByRole("button", { name: /試験 一郎/u }).click();
  await page.getByRole("dialog", { name: "当日受付" }).getByRole("button", { name: "登録", exact: true }).click();
  await waitForRowStatuses(page, "試験 一郎", (values) => values.includes("checked_in"));

  // 検査入力: 記録の行（検査日・時刻・検者・登録）→ 大タブ 11 個 → 本文。下は「確定系 … キャンセル … 保存して戻る … 保存して次へ」
  await page.goto(`${encounterUrl}/exam`);
  await page.getByRole("heading", { name: "検査入力" }).waitFor();
  assert.deepEqual(await page.locator(".rd-tab").allInnerTexts(), ["視力", "眼圧", "屈折", "角膜曲率", "眼位", "両眼視", "色覚", "立体視", "調節", "前眼部", "その他"]);
  await page.getByRole("button", { name: "検査終了 → 診察待ちへ" }).waitFor();
  // 何も入れていないときは「保存して次へ」でなく「次へ」。検査値が 0 件のときは「保存済み」を出さない
  assert.deepEqual(await page.locator(".rd-bar-buttons .btn").allInnerTexts(), ["検査終了 → 診察待ちへ", "キャンセル", "保存して戻る", "次へ"]);
  assert.equal(await page.locator(".rd-bar .save-state.is-saved").count(), 0, "no 「保存済み」 with zero exam values");
  // 「仮の入力欄です」は利用者に出さない
  await page.getByRole("tab", { name: "前眼部", exact: true }).click();
  assert.equal(await page.getByText(/仮の入力欄/u).count(), 0);
  assert.equal(await page.locator(".rd-provisional-tag").count(), 0);
  // メモの欄に、書いた内容の出る範囲を添える
  await page.locator(".rd-tool-field").filter({ hasText: "メモ" }).getByText("この検査だけ").waitFor();
  await page.locator(".rd-record-note").getByText("今回の検査記録全体").waitFor();
  await page.locator("#sec-staff-note").getByText("診察画面に共有").waitFor();
  await page.getByRole("tab", { name: "視力", exact: true }).click();
  // 検査時刻は 24 時間の文字欄（英語設定のブラウザでも「01:48 P」にならない）
  assert.equal(await page.getByLabel("検査時刻").getAttribute("type"), "text");
  assert.match(await page.getByLabel("検査時刻").inputValue(), /^([01]\d|2[0-3]):[0-5]\d$/u);
  // 赤い欄（読めない視力・範囲外の軸）が残っている間は、登録・確認を押しても記録ができず、最初の赤い欄へカーソルが移る
  await page.getByLabel("遠見 右眼 矯正視力").fill("0.5");
  await page.getByLabel("遠見 右眼 裸眼視力").fill("25");
  await page.getByLabel("遠見 右眼 軸").fill("200");
  // （赤い欄がある間のボタンは aria-disabled。押しても進まないことを確かめるため force で押す）
  await page.getByRole("button", { name: "右眼を確認 → 診察待ちへ" }).click({ force: true });
  await page.getByText("赤い欄を直してから登録してください。").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "遠見 右眼 裸眼視力");
  assert.equal(await page.locator(".rd-record-chip:not(.is-new)").count(), 0, "no record is created while fields are red");
  await page.getByRole("button", { name: "登録", exact: true }).click({ force: true });
  assert.equal(await page.locator(".rd-record-chip:not(.is-new)").count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "遠見 右眼 裸眼視力");
  // 説明は吹き出しでなく、行のまとまりの下に 1 行で出す（下の行の欄を隠さない）
  const rowMessage = page.locator(".rd-grid-far + .rd-row-msg-group .rd-row-msg-text");
  await rowMessage.getByText("遠見 右眼 裸眼視力: 視力の書き方で入力", { exact: false }).waitFor();
  await rowMessage.getByText("遠見 右眼 軸: 0〜180の範囲で入力", { exact: false }).waitFor();
  assert.equal(await page.locator(".rd-panel .num-msg").count(), 0, "no floating bubbles over the next rows");
  const messageBox = await rowMessage.boundingBox();
  assert.ok(messageBox && messageBox.height < 30, "the message is one line");
  // タブを移る前にも直してもらう（赤い入力が見えないまま消えないように）
  await page.getByRole("tab", { name: "眼圧", exact: true }).click();
  assert.equal(await page.getByRole("tab", { name: "視力", exact: true }).getAttribute("aria-selected"), "true");
  // 視力の小数点なし 2 桁は 1/10（「03」→ 0.3、「12」→ 1.2）。読み替えた値をその場で見せる
  await page.getByLabel("遠見 右眼 裸眼視力").fill("03");
  await rowMessage.getByText("→ 0.3").waitFor();
  await page.getByLabel("遠見 右眼 裸眼視力").press("Enter");
  assert.equal(await page.getByLabel("遠見 右眼 裸眼視力").inputValue(), "0.3");
  await page.getByLabel("遠見 右眼 矯正視力").fill("12");
  await page.getByLabel("遠見 右眼 矯正視力").press("Enter");
  assert.equal(await page.getByLabel("遠見 右眼 矯正視力").inputValue(), "1.2");
  await page.getByLabel("遠見 右眼 軸").fill("");
  await page.getByLabel("遠見 右眼 軸").press("Enter");
  assert.equal(await page.locator(".rd-panel [aria-invalid=true]").count(), 0);
  // 入力が残ったまま画面の中のリンクで離れるときは、画面内の窓で確かめる（ブラウザ標準の窓は出さない）
  let nativeDialogs = 0;
  page.on("dialog", (dialog) => { nativeDialogs += 1; dialog.dismiss().catch(() => null); });
  await page.getByRole("link", { name: "過去履歴" }).click();
  const leave = page.getByRole("alertdialog", { name: "登録していない入力があります。破棄して移動しますか？" });
  await leave.waitFor();
  await leave.getByRole("button", { name: "キャンセル" }).click();
  await leave.waitFor({ state: "detached" });
  assert.match(new URL(page.url()).pathname, /\/exam$/u);
  await page.getByRole("button", { name: "キャンセル", exact: true }).click();
  assert.equal(nativeDialogs, 0, "no browser-native confirm");
  assert.equal(await page.locator(".rd-device").count(), 3, "kerato / refraction / tonometer reference panels");
  // 視力の表: 行 = 遠見 R/L/B・近見 R/L/B。Enter は行の順（裸眼 → 矯正 → S → C → A → RG → 次の行）
  await page.getByLabel("遠見 右眼 裸眼視力").click();
  await page.keyboard.type("0.3");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "遠見 右眼 矯正視力");
  await page.keyboard.type("0.7");
  await page.keyboard.press("Enter");
  await page.keyboard.type("-");
  assert.equal(await page.getByLabel("遠見 右眼 球面").inputValue(), "-", "a lone minus sign must stay while typing");
  await page.keyboard.type("2.5");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "遠見 右眼 円柱");
  assert.equal(await page.getByLabel("遠見 右眼 球面").inputValue(), "-2.50");
  await page.keyboard.type("-0.75");
  await page.keyboard.press("Enter");
  await page.keyboard.type("180");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "遠見 右眼 RG");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "遠見 左眼 裸眼視力");
  assert.equal(await page.getByLabel("遠見 両眼 球面").count(), 0, "the B rows hold VA only");
  // 3 桁の度数は 1/100 D（-125 → -1.25）。範囲外の軸・読めない視力は赤のまま欄に残し、保存しない
  const leftSphere = page.getByLabel("遠見 左眼 球面");
  await leftSphere.fill("-125");
  await page.getByText("→ -1.25").waitFor();
  await leftSphere.press("Enter");
  assert.equal(await leftSphere.inputValue(), "-1.25");
  const leftAxis = page.getByLabel("遠見 左眼 軸");
  await leftAxis.fill("200");
  await leftAxis.press("Enter");
  assert.equal(await leftAxis.inputValue(), "200", "an out-of-range axis stays visible instead of turning into 20");
  assert.equal(await leftAxis.getAttribute("aria-invalid"), "true");
  await page.getByText("0〜180の範囲で入力").waitFor();
  const leftVa = page.getByLabel("遠見 左眼 裸眼視力");
  await leftVa.fill("abc");
  await leftVa.press("Enter");
  assert.equal(await leftVa.getAttribute("aria-invalid"), "true");
  for (const field of [leftAxis, leftVa, leftSphere]) {
    await field.fill("");
    await field.press("Enter");
  }
  assert.equal(await page.locator(".rd-panel [aria-invalid=true]").count(), 0);
  await page.getByLabel("近見 両眼 矯正視力").fill("1.0");
  // 視力の候補に「矯正不能（n.c.）」がある
  assert.equal(await page.locator('#va-values option[value="n.c."]').count(), 1);
  // 眼圧: 3 回と平均（自動計算）・測定方法・時刻
  await page.getByRole("tab", { name: "眼圧" }).click();
  await page.waitForURL(/[?&]tab=iop/u);
  await page.getByLabel("右眼 眼圧 1回目").fill("14");
  await page.getByLabel("右眼 眼圧 2回目").fill("15");
  await page.getByLabel("右眼 眼圧 3回目").fill("15");
  assert.match(await page.locator('[aria-label="右眼 眼圧の平均"]').innerText(), /^14\.7/u);
  await page.getByLabel("眼圧の測定方法").selectOption("nct");
  await page.getByLabel("眼圧の測定時刻").fill("09:05");
  // 登録で「その時刻の記録」が 1 件できる
  await page.getByLabel("検査時刻").fill("09:00");
  await page.getByText("登録していない入力があります").waitFor();
  await page.getByRole("button", { name: "登録", exact: true }).click();
  await page.locator(".rd-record-chip").filter({ hasText: "09:00" }).waitFor();
  await page.getByText("登録していない入力があります").waitFor({ state: "detached" });
  assert.equal(await page.locator(".rd-tab.has-values").count(), 2, "tabs with values are marked");
  // 同じ日の 2 件目（散瞳後など）: 眼位の 9 方向と Worth 4 灯（図のボタン）
  await page.getByRole("button", { name: "新しい記録", exact: true }).click();
  await page.getByRole("tab", { name: "視力" }).click();
  assert.equal(await page.getByLabel("遠見 右眼 裸眼視力").inputValue(), "", "a new record starts empty");
  await page.getByRole("tab", { name: "眼位" }).click();
  await page.getByRole("button", { name: "すべて正常" }).click();
  await page.getByLabel("左上 左眼").selectOption("-2");
  assert.equal(await page.locator(".rd-nine-cell.is-abnormal").count(), 1);
  await page.getByRole("button", { name: "右上 クリア" }).click();
  assert.equal(await page.locator(".rd-nine-cell.is-normal").count(), 7);
  await page.getByRole("tab", { name: "両眼視" }).click();
  await page.getByRole("button", { name: /4灯（融像）/u }).click();
  assert.equal(await page.getByRole("button", { name: /4灯（融像）/u }).getAttribute("aria-pressed"), "true");
  await page.getByLabel("遮閉試験 近見 種類").selectOption("phoria");
  await page.getByLabel("検査時刻").fill("10:30");
  await page.getByRole("button", { name: "登録", exact: true }).click();
  await page.locator(".rd-record-chip").filter({ hasText: "10:30" }).waitFor();
  assert.equal(await page.locator(".rd-record-chip:not(.is-new)").count(), 2);
  // データ表示: 記録を検査ごとの見出しで並べる
  await page.getByRole("button", { name: "データ表示" }).click();
  const dataDialog = page.getByRole("dialog", { name: "本日の検査記録" });
  await dataDialog.getByText(/14 15 15/u).waitFor();
  await dataDialog.getByText(/4灯（融像）/u).waitFor();
  // ==== replicate-2 eye: データ表示はレポート（検査ごとの色の帯の見出し＋本文、左に目次） ====
  assert.ok(await dataDialog.locator(".rd-report-band").count() >= 2, "each exam has a heading band");
  assert.ok(await dataDialog.locator(".rd-report-index-link").count() >= 2, "the report has an index");
  await dataDialog.getByRole("button", { name: "閉じる" }).click();
  // ==== replicate-2 eye: 機器データ取込（貼り付け → プレビュー → 取り込む → レフ値のパネルに出る。登録前） ====
  await page.getByRole("tab", { name: "視力" }).click();
  await page.getByRole("button", { name: "機器データ取込" }).click();
  const importPanel = page.locator(".rd-import");
  await importPanel.getByLabel("機器データ（貼り付け）").fill("R -1.25 -0.50 180\nL -2.00 -0.75 90");
  await importPanel.locator(".rd-import-lines").getByText(/S-1\.25 C-0\.50 A180/u).waitFor();
  await importPanel.getByRole("button", { name: "取り込む", exact: true }).click();
  const refPanel = page.locator(".rd-device").filter({ hasText: "レフ値" });
  await refPanel.getByText(/<R> -1\.25 -0\.50 180/u).waitFor();
  await refPanel.getByText("手入力取込").waitFor();
  assert.equal(await page.locator(".rd-import").count(), 0, "import panel closes after import");
  // 取り込んだ値は登録前（入力中）。キャンセルで登録前に戻す
  await page.getByRole("button", { name: "キャンセル" }).click();
  // 前の記録に切り替えて直す → キャンセルで登録前に戻る
  await page.locator(".rd-record-chip").filter({ hasText: "09:00" }).click();
  await page.getByRole("tab", { name: "視力" }).click();
  assert.equal(await page.getByLabel("遠見 右眼 裸眼視力").inputValue(), "0.3");
  await page.getByLabel("遠見 右眼 裸眼視力").fill("0.4");
  await page.getByRole("button", { name: "キャンセル" }).click();
  assert.equal(await page.getByLabel("遠見 右眼 裸眼視力").inputValue(), "0.3");

  // 本日の検査: 追加 → 押して実施（オーダーを足しただけでは実施にしない）
  await page.getByRole("button", { name: "検査を追加", exact: true }).click();
  await page.locator(".checklist-choices").getByRole("button", { name: "視力検査" }).click();
  await page.locator(".checklist-row").filter({ hasText: "視力検査" }).getByText("値あり").waitFor();
  assert.equal(await page.locator(".checklist-row .order-status-performed").count(), 0, "adding an order does not mark it performed");
  await page.getByRole("button", { name: "視力検査を実施済みにする" }).click();
  await page.locator(".checklist-row .order-status-performed").waitFor();
  // 予定の検査は、値を登録すると自動で「実施」になる（眼圧の値を登録 → 眼圧検査が実施）
  await page.locator(".checklist-choices").getByRole("button", { name: "眼圧検査" }).click();
  const iopOrder = page.locator(".checklist-row").filter({ hasText: "眼圧検査" });
  await iopOrder.waitFor();
  assert.equal(await iopOrder.locator(".order-status-performed").count(), 0);
  await page.getByRole("tab", { name: "眼圧" }).click();
  // 基準超え（21 mmHg 超）は、カルテと同じく入力画面でも ↑ の印
  await page.getByLabel("右眼 眼圧 3回目").fill("24");
  await page.locator(".rd-iop-field.is-high .rd-iop-mark").filter({ hasText: "↑" }).waitFor();
  await page.getByLabel("右眼 眼圧 3回目").fill("16");
  await page.getByLabel("右眼 眼圧 3回目").press("Enter");
  assert.equal(await page.locator(".rd-iop-field.is-high").count(), 0);
  await page.getByRole("button", { name: "登録", exact: true }).click();
  await iopOrder.locator(".order-status-performed").waitFor({ timeout: 15_000 });
  await page.getByText(/眼圧検査を実施にしました/u).waitFor();
  await page.getByRole("tab", { name: "視力" }).click();

  // 散瞳: ボタン 1 つ + 眼の選択。散瞳オーダーは自動で実施にしない
  await page.locator(".checklist-choices").getByRole("button", { name: "ほかの検査" }).click();
  await page.locator(".checklist-choices").getByRole("button", { name: "散瞳", exact: true }).click();
  await page.getByRole("button", { name: "両眼の散瞳を開始" }).click();
  await page.getByText(/散瞳中（両眼） 0分/u).waitFor();
  assert.equal(await page.locator(".checklist-row").filter({ hasText: "散瞳" }).locator(".order-status-performed").count(), 0);
  await page.getByRole("button", { name: "散瞳オーダーを実施にする" }).click();
  await page.locator(".checklist-row").filter({ hasText: "散瞳" }).locator(".order-status-performed").waitFor();
  // （受付の「散瞳中」の組に入らないよう、散瞳は取り消してから検査終了を確かめる）
  await page.getByRole("button", { name: "散瞳を取り消す" }).click();
  await page.getByRole("button", { name: "両眼の散瞳を開始" }).waitFor();

  // 申し送り: 定型チップは末尾に追記
  await page.getByRole("textbox", { name: "スタッフメモ" }).fill("左眼は固視が不安定");
  await page.getByRole("button", { name: "CL装用中" }).click();
  assert.equal(await page.getByRole("textbox", { name: "スタッフメモ" }).inputValue(), "左眼は固視が不安定\nCL装用中");
  await page.getByText("保存済み").waitFor({ timeout: 15_000 });

  // 予定のままの検査（OCT）が残っていると、検査終了の前に画面内の窓で一言確かめる
  await page.locator(".checklist-choices").getByRole("button", { name: "OCT（網膜）" }).click();
  await page.locator(".checklist-row").filter({ hasText: "OCT（網膜）" }).waitFor();
  // 検査終了: 保存 → 値のある眼を確認 → 受付を「診察待ち」へ（値は右眼だけなので、ボタンは右眼を名指しする）
  const finish = page.getByRole("button", { name: "右眼を確認 → 診察待ちへ" });
  await finish.waitFor();
  await finish.click();
  const remaining = page.getByRole("alertdialog", { name: "予定のままの検査があります" });
  await remaining.getByText(/OCT（網膜） が「予定」のままです/u).waitFor();
  await remaining.getByRole("button", { name: "検査終了にする" }).click();
  await page.waitForURL(/\/reception$/u);
  await page.locator(".flash-toast").getByText("試験 一郎さんを診察待ちにしました").waitFor();
  await waitForRowStatuses(page, "試験 一郎", (values) => values.includes("waiting_doctor") && !values.includes("checked_in"));
  await page.goto(`${encounterUrl}/exam`);
  await page.locator(".exam-bar-eye.is-done").filter({ hasText: "R" }).waitFor();
  assert.equal(await page.locator(".exam-bar-eye.is-empty").filter({ hasText: "L" }).count(), 1, "an eye without values is not confirmed");
  await assertExamLayoutFits(page);
  // 該当する受付がなければ、確認だけにして受付は動かさない
  await page.getByRole("button", { name: "右眼を確認する" }).waitFor();
  // 次へ（保存するものがなければ「次へ」）: 次に検査する患者（受付中・検査中）の検査入力へ。いなければ、その旨を出して留まる
  await page.getByRole("button", { name: /^(保存して)?次へ$/u }).click();
  const examPath = new URL(`${encounterUrl}/exam`).pathname;
  await Promise.race([
    page.getByText("次に検査する患者はいません").waitFor(),
    page.waitForURL((url) => url.pathname.endsWith("/exam") && url.pathname !== examPath)
  ]);
  if (new URL(page.url()).pathname !== examPath) await page.getByRole("heading", { name: "検査入力" }).waitFor();
  // 管理者でない人は設定を見るだけ（追加・保存はできず、管理の項目は出ない）。医療機関情報は見られるが直せない
  await page.goto(`${baseUrl}/settings#audit`);
  await page.getByRole("heading", { name: "医療機関情報" }).waitFor();
  await page.locator(".kv-row").filter({ hasText: "医療機関名" }).getByText("スモーク眼科クリニック").waitFor();
  assert.equal(await page.getByRole("button", { name: "編集", exact: true }).count(), 0);
  assert.equal(await page.locator(".settings-nav-item", { hasText: "操作記録" }).count(), 0);
  assert.equal(await page.locator(".settings-nav-item", { hasText: "利用者" }).count(), 0);
  await page.locator(".settings-nav-item", { hasText: "よく使う薬剤" }).click();
  await page.getByRole("heading", { name: /よく使う薬剤/u }).waitFor();
  assert.equal(await page.getByRole("button", { name: "薬剤を追加", exact: true }).count(), 0);
  await page.locator(".master-row").first().click();
  await page.getByRole("dialog", { name: "薬剤の編集" }).getByText("変更は管理者が行います。").waitFor();
  assert.equal(await page.getByRole("button", { name: "保存", exact: true }).count(), 0);
  await page.keyboard.press("Escape");

  // パスワード変更（利用者メニュー）。この流れの最後に行い、ほかの流れの利用者には影響させない。
  // 2 つ目の端末（別のブラウザ）のログインは、変更のあと無効になる
  const otherDevice = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  const otherPage = await otherDevice.newPage();
  await login(otherPage, "orthoptist");
  await otherPage.getByRole("heading", { name: "診察", exact: true }).waitFor();
  const newPassword = "orthoptist-new-password-2026";
  await page.goto(baseUrl);
  await page.getByRole("heading", { name: "診察", exact: true }).waitFor();
  await page.locator(".eh-user-button").click();
  await page.locator(".eh-user-list").getByRole("button", { name: "パスワード変更" }).click();
  const passwordDialog = page.getByRole("dialog", { name: "パスワード変更" });
  await passwordDialog.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), "pw-currentPassword", "the current password field has focus on open");
  await passwordDialog.getByText(/12文字以上/u).waitFor();
  const currentField = passwordDialog.getByLabel("現在のパスワード", { exact: true });
  const newField = passwordDialog.getByLabel("新しいパスワード", { exact: true });
  const confirmField = passwordDialog.getByLabel("新しいパスワード（確認）", { exact: true });
  // 空のまま押すと、欄の案内が role=alert で出る
  await passwordDialog.getByRole("button", { name: "変更する" }).click();
  await passwordDialog.getByRole("alert").getByText("現在のパスワードを入力してください。").waitFor();
  assert.equal(await currentField.getAttribute("aria-invalid"), "true");
  // 短い・確認が違う は送る前に止める
  await currentField.fill(LOCAL_PASSWORD);
  await newField.fill("short-pass");
  await confirmField.fill("short-pass");
  await passwordDialog.getByRole("button", { name: "変更する" }).click();
  await passwordDialog.getByRole("alert").getByText(/12文字以上で入力してください/u).waitFor();
  await newField.fill(newPassword);
  await confirmField.fill(`${newPassword}x`);
  await passwordDialog.getByRole("button", { name: "変更する" }).click();
  await passwordDialog.getByRole("alert").getByText("確認のパスワードが一致しません。").waitFor();
  // 表示・非表示の切り替え
  assert.equal(await newField.getAttribute("type"), "password");
  await passwordDialog.getByRole("button", { name: "新しいパスワードを表示" }).click();
  assert.equal(await newField.getAttribute("type"), "text");
  await passwordDialog.getByRole("button", { name: "新しいパスワードを隠す" }).click();
  assert.equal(await newField.getAttribute("type"), "password");
  // Caps Lock の案内
  await currentField.focus();
  await page.evaluate(() => {
    document.getElementById("pw-currentPassword").dispatchEvent(new KeyboardEvent("keyup", { key: "A", bubbles: true, modifierCapsLock: true }));
  });
  await passwordDialog.getByText("Caps Lock がオンです").waitFor();
  assert.match(await currentField.getAttribute("aria-describedby"), /pw-caps/u);
  await newField.focus();
  await passwordDialog.getByText("Caps Lock がオンです").waitFor({ state: "detached" });
  // 現在のパスワードが違うとサーバーが断る（パスワードは変わらない）
  await currentField.fill("wrong-password-2026");
  await confirmField.fill(newPassword);
  await passwordDialog.getByRole("button", { name: "変更する" }).click();
  await passwordDialog.getByRole("alert").getByText("現在のパスワードが正しくありません。").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), "pw-currentPassword");
  // 正しく入れると変わり、この端末はログインしたまま
  await currentField.fill(LOCAL_PASSWORD);
  await passwordDialog.getByRole("button", { name: "変更する" }).click();
  await passwordDialog.getByRole("status").getByText(/パスワードを変更しました。この端末はログインしたままです/u).waitFor();
  await passwordDialog.getByRole("button", { name: "閉じる" }).click();
  await passwordDialog.waitFor({ state: "detached" });
  // 新しいトークンで eye-api が読める（画面の移動）・再読み込みしてもログインしたまま（cookie も新しい）
  await page.getByRole("link", { name: "受付画面", exact: true }).click();
  await page.getByRole("heading", { name: "受付", exact: true }).waitFor();
  await page.locator(".rc-row").filter({ hasText: "試験 一郎" }).first().waitFor();
  await page.reload();
  await page.locator(".rc-row").filter({ hasText: "試験 一郎" }).first().waitFor();
  assert.equal(await page.getByLabel("個人ID").count(), 0, "still signed in after reload");
  // ほかの端末は再読み込みでログイン画面に戻る
  await otherPage.reload();
  await otherPage.getByLabel("個人ID").waitFor();
  await otherDevice.close();
  // ログアウト → 古いパスワードでは入れず、新しいパスワードで入れる
  await page.locator(".eh-user-button").click();
  await page.locator(".eh-user-list").getByRole("button", { name: "ログアウト" }).click();
  await page.getByLabel("個人ID").waitFor();
  await page.getByLabel("個人ID").fill("orthoptist");
  await page.getByLabel("ログイン用パスワード", { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await page.getByRole("alert").getByText(/ログイン用パスワードが正しくありません/u).waitFor();
  await login(page, "orthoptist", newPassword);
  await page.getByRole("heading", { name: "診察", exact: true }).waitFor();
  assert.deepEqual(pageErrors, []);
  await context.close();
}

async function login(page, loginId, password = LOCAL_PASSWORD) {
  await page.goto(baseUrl);
  await page.getByLabel("個人ID").waitFor();
  // 病院コードを端末に覚えているときは入力欄が出ない
  if (await page.getByLabel("病院コード").count()) await page.getByLabel("病院コード").fill(LOCAL_ORGANIZATION_CODE);
  await page.getByLabel("個人ID").fill(loginId);
  await page.getByLabel("ログイン用パスワード", { exact: true }).fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await page.getByLabel("6桁コード").fill(currentLocalTotp());
  await page.getByRole("button", { name: "確認" }).click();
}

// ---- replicate-2（受付）: 患者マーク・場所・受付メモのラベル・患者メモ・受付編集履歴・受付票と予約票・受付取消・院内掲示・検索オプション・大きなダイアログ ----
async function runReceptionRep2Flow(browser) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page, "clerk");
  // 6 桁コードは同じ時間枠では 1 回しか使えない（直前の受付の流れで使った）。拒まれたら次の時間枠のコードで入り直す
  if (!(await page.locator(".eh-user-button").waitFor({ timeout: 8000 }).then(() => true).catch(() => false))) {
    await page.waitForTimeout(31_000);
    await page.getByLabel("6桁コード").fill(currentLocalTotp());
    await page.getByRole("button", { name: "確認" }).click();
    await page.locator(".eh-user-button").waitFor();
  }
  await page.goto(`${baseUrl}/reception`);
  await page.getByRole("heading", { name: "受付", exact: true }).waitFor();
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const seeded = await page.evaluate(async ({ today }) => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
    const call = async (method, path, body) => {
      const response = await fetch(`/api/eye${path}`, { method, credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: body ? JSON.stringify(body) : undefined });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`${method} ${path} ${response.status} ${JSON.stringify(payload).slice(0, 200)}`);
      return payload;
    };
    const { patient } = await call("POST", "/v1/eye/patients", { displayName: "目印 花子", displayNameKana: "メジルシ ハナコ", birthDate: "1960-02-03", sex: "female", primaryPatientNumber: "R2001", contact: { phone1: "03-5555-0123" } });
    const { appointment } = await call("POST", "/v1/eye/appointments", { date: today, patientId: patient.patientId, walkIn: true, purpose: "revisit" });
    // 院内掲示の確認用に、診察待の受付をもう 1 件
    const { appointment: waiting } = await call("POST", "/v1/eye/appointments", { date: today, patientName: "掲示 次郎", walkIn: true, purpose: "revisit" });
    await call("POST", `/v1/eye/appointments/${waiting.appointmentId}/status`, { expectedRevision: waiting.revision, status: "waiting_doctor" });
    return { patientId: patient.patientId, appointmentId: appointment.appointmentId, waitingNumber: String(waiting.queueNumber).padStart(3, "0") };
  }, { today });
  await page.getByRole("button", { name: "受付一覧を更新" }).click();
  const row = page.locator(".rc-row").filter({ hasText: "目印 花子" });
  await row.waitFor();

  // 患者マーク（トプコンの患者マーキング）: 行頭を押して付ける。毎回の受付に出る
  await row.getByRole("button", { name: "目印 花子 のマーク: なし" }).click();
  const marks = page.getByRole("dialog", { name: /患者マーク/u });
  await marks.getByLabel("車椅子").check();
  await marks.getByLabel("難聴").check();
  await marks.getByRole("button", { name: "保存" }).click();
  await row.getByRole("button", { name: "目印 花子 のマーク: 難聴・車椅子" }).waitFor();
  assert.deepEqual(await row.locator(".rc-mark").allInnerTexts(), ["耳", "車"]);

  // 場所（トプコンの場所一覧）: 受付中は「受付」。暗室に移すと暗室のタブで絞れる
  assert.equal(await row.getByLabel("目印 花子 の場所").inputValue(), "reception");
  await row.getByLabel("目印 花子 の場所").selectOption("darkroom");
  await page.locator(".rc-place-tab", { hasText: "暗室" }).locator(".rc-place-count").filter({ hasText: /^1$/u }).waitFor();
  await page.getByRole("tab", { name: /^暗室/u }).click();
  assert.equal(await page.locator(".rc-row").count(), 1, "the darkroom tab shows only patients in the darkroom");
  await page.getByRole("tab", { name: /^すべて/u }).click();

  // 受付メモ（デジカルの受付メモ）: ラベルのチップ＋［＋］で医院のラベルを選ぶ・新しく足す
  await row.getByRole("button", { name: /目印 花子 の受付メモ/u }).click();
  const memo = page.getByRole("dialog", { name: /受付メモ/u });
  await memo.getByRole("button", { name: "ラベルを追加" }).click();
  await memo.getByRole("button", { name: "紹介状あり", exact: true }).click();
  await memo.getByLabel("新しいラベル").fill("発熱あり");
  await memo.getByRole("button", { name: "足す" }).click();
  await memo.getByRole("listitem").filter({ hasText: "発熱あり" }).waitFor();
  await memo.getByLabel("受付メモ", { exact: true }).fill("隔離室で待機");
  await memo.getByRole("button", { name: "保存" }).click();
  await memo.waitFor({ state: "detached" });
  // セルにはラベルのチップと本文（幅を超えた分は省略するので、名前で確かめる）
  await row.getByRole("button", { name: "目印 花子 の受付メモ: 紹介状あり ・ 発熱あり ・ 隔離室で待機" }).waitFor();
  assert.deepEqual(await row.locator(".rc-col-receptionMemo .rc-label-chip").allInnerTexts(), ["紹介状あり", "発熱あり"]);
  const settings = await page.evaluate(async () => (await (await fetch("/api/eye/v1/eye/reception-settings", { credentials: "include" })).json()).settings);
  assert.ok(settings.labels.includes("発熱あり"), "a new label is added to the clinic's list");

  // 患者メモは行の「…」から（デジカルの患者メモ）
  await row.locator("summary").click();
  await row.getByRole("menuitem", { name: "患者メモ", exact: true }).click();
  await page.getByRole("dialog", { name: /患者メモ/u }).getByLabel("患者メモ").fill("右耳が聞こえにくい");
  await page.getByRole("dialog", { name: /患者メモ/u }).getByRole("button", { name: "保存" }).click();
  await page.getByRole("dialog", { name: /患者メモ/u }).waitFor({ state: "detached" });

  // 受付編集履歴（1 件）: 作成・ステータス・場所とラベルの変更
  await row.locator("summary").click();
  await row.getByRole("menuitem", { name: "受付編集履歴", exact: true }).click();
  const history = page.getByRole("dialog", { name: /受付の詳細履歴/u });
  await history.getByText("受付を作成").waitFor();
  await history.getByText(/場所: 受付 → 暗室|場所: （なし） → 暗室/u).waitFor();
  await history.getByText(/ラベル: （なし） → 紹介状あり、発熱あり/u).waitFor();
  await page.keyboard.press("Escape");
  await history.waitFor({ state: "detached" });

  // 受付票（トプコンの受診票）: 別のタブで印刷画面
  await row.locator("summary").click();
  const [visitSlip] = await Promise.all([context.waitForEvent("page"), row.getByRole("menuitem", { name: "受付票を印刷", exact: true }).click()]);
  await visitSlip.getByRole("heading", { name: "受付票" }).waitFor();
  await visitSlip.locator(".rcp-number-value").waitFor();
  await visitSlip.getByText("R2001").waitFor();
  await visitSlip.close();

  // 受付取消（デジカルのステータスの「取消」）: 確認してから取消。一覧からは消えるが、絞り込みで取消を選ぶと見える
  await row.getByRole("button", { name: "目印 花子 のステータス", exact: true }).click();
  await row.getByRole("menuitemradio", { name: "受付取消", exact: true }).click();
  const cancel = page.getByRole("alertdialog", { name: "受付を取り消しますか？" });
  await cancel.getByText("記録は消えません").waitFor();
  await cancel.getByRole("button", { name: "受付を取り消す" }).click();
  await row.waitFor({ state: "detached" });
  // 取消の知らせは数秒で消える通知（緑の帯を残さない）
  await page.locator(".rc-toast").filter({ hasText: "目印 花子さんの受付を取り消しました" }).waitFor();
  assert.equal(await page.locator(".alert-ok").count(), 0, "no lasting green band");
  await page.getByRole("button", { name: "絞り込み", exact: true }).click();
  await page.getByRole("dialog", { name: "絞り込み" }).getByRole("checkbox", { name: /取消/u }).check();
  await page.keyboard.press("Escape");
  await waitForStatus(row, "cancelled");
  await page.getByRole("button", { name: "絞り込みを解除" }).click();

  // 受付編集履歴（その日）: 取り消した受付も出る。［詳細］で 1 件の履歴
  await page.getByRole("button", { name: "編集履歴", exact: true }).click();
  const dayHistory = page.getByRole("dialog", { name: /受付編集履歴/u });
  const dayRow = dayHistory.locator("tr").filter({ hasText: "目印 花子" });
  await dayRow.getByText("取消").waitFor();
  await dayRow.getByRole("button", { name: "詳細" }).click();
  await page.getByRole("dialog", { name: /受付の詳細履歴/u }).getByText(/ステータスを「取消」に変更/u).waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await dayHistory.waitFor({ state: "detached" });

  // 予約登録（デジカルの予約登録）: 大きな 2 列のダイアログ。「予約票を印刷する」で登録のあと予約票を開く
  await page.getByRole("button", { name: "予約を追加" }).click();
  const booking = page.getByRole("dialog", { name: "予約登録" });
  assert.ok((await booking.boundingBox()).width >= 1000, "the booking dialog is wide like DigiKar's");
  await booking.getByLabel("患者を検索").fill("メジルシ");
  await booking.getByRole("button", { name: /目印 花子/u }).click();
  await booking.getByRole("radio", { name: /^15:30 予約/u }).click();
  await booking.getByLabel("受付メモ", { exact: true }).fill("次回は視野検査");
  await booking.getByLabel("予約票を印刷する").check();
  await booking.getByLabel("受付メモを備考に印字する").check();
  const [bookingSlip] = await Promise.all([context.waitForEvent("page"), booking.getByRole("button", { name: "登録", exact: true }).click()]);
  await bookingSlip.getByRole("heading", { name: "予約票" }).waitFor();
  await bookingSlip.getByText("15:30").waitFor();
  await bookingSlip.getByText("次回は視野検査").waitFor();
  await bookingSlip.close();
  // 予約状況カレンダーは画面いっぱいの大きさ
  await page.getByRole("button", { name: "予約を追加" }).click();
  await page.getByRole("dialog", { name: "予約登録" }).getByRole("button", { name: "予約状況" }).click();
  assert.ok((await page.locator(".ap-dialog.is-calendar").boundingBox()).width >= 1250, "the booking calendar uses most of the screen");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 患者検索の検索オプション（デジカルの ▼）: 電話番号で探す。条件は「条件を外す」で消える
  const search = await searchPatient(page, "");
  await search.getByRole("button", { name: "検索オプション" }).click();
  const options = search.getByRole("group", { name: "検索オプション" });
  for (const label of ["診療履歴", "傷病名", "電話番号"]) await options.getByLabel(label, { exact: true }).waitFor();
  await options.getByLabel("受診期間の開始").waitFor();
  await options.getByLabel("電話番号", { exact: true }).fill("5555-0123");
  await options.getByRole("button", { name: "検索", exact: true }).click();
  await search.locator(".ps-options-applied").getByText(/電話番号「5555-0123」/u).waitFor();
  await search.locator(".ps-row").filter({ hasText: "目印 花子" }).waitFor();
  await search.locator(".ps-caption").filter({ hasText: /^1件/u }).waitFor();
  assert.deepEqual(await search.locator(".ps-row").filter({ hasText: "目印 花子" }).locator(".rc-mark").allInnerTexts(), ["耳", "車"], "search rows show patient marks");
  await search.getByRole("button", { name: "条件を外す" }).click();
  await search.locator(".ps-options-applied").waitFor({ state: "detached" });
  // 新規患者登録は 1 列の大きなフォーム（デジカルの患者情報登録）
  await search.getByRole("button", { name: "新規患者登録" }).click();
  const register = page.getByRole("dialog", { name: "新規患者を登録" });
  assert.ok((await register.boundingBox()).width >= 780, "the registration form is a large single-column dialog");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 予約は登録済みの患者だけ: 未登録の氏名では［登録］できず、［新規患者登録］で登録するとそのまま予約の患者になる
  await page.getByRole("button", { name: "予約を追加" }).click();
  const newBooking = page.getByRole("dialog", { name: "予約登録" });
  await newBooking.getByText("予約は登録済みの患者で取ります。見つからないときは［新規患者登録］から登録してください。").waitFor();
  await newBooking.getByLabel("患者を検索").fill("予約 新子");
  await newBooking.getByText("該当なし。［新規患者登録］から登録すると、そのまま予約できます。").waitFor();
  assert.equal(await newBooking.getByRole("button", { name: "登録", exact: true }).isDisabled(), true, "a booking needs a registered patient");
  assert.equal(await newBooking.getByRole("button", { name: "別の人として登録" }).count(), 0, "no name-only booking");
  await newBooking.getByRole("button", { name: "新規患者登録" }).click();
  const inlineRegister = page.getByRole("dialog", { name: "新規患者登録" });
  assert.equal(await inlineRegister.getByLabel("氏名").inputValue(), "予約 新子", "the search word goes into the name");
  // フリガナ: 日本語入力の変換前の読みが入る（CDP で IME の変換をまねる）。手で直したら変えない
  const nameField = inlineRegister.getByLabel("氏名");
  await nameField.fill("");
  await nameField.focus();
  const ime = await context.newCDPSession(page);
  const compose = async (steps, committed) => {
    for (const text of steps) await ime.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    await ime.send("Input.insertText", { text: committed });
  };
  await compose(["よ", "よや", "よやく", "予約"], "予約");
  await page.keyboard.insertText(" ");
  await compose(["し", "しん", "しんこ", "新子"], "新子");
  assert.equal(await nameField.inputValue(), "予約 新子");
  assert.equal(await inlineRegister.getByLabel("フリガナ").inputValue(), "ヨヤク シンコ", "the reading typed before conversion fills the furigana");
  await nameField.press("Backspace");
  await nameField.press("Backspace");
  assert.equal(await inlineRegister.getByLabel("フリガナ").inputValue(), "ヨヤク", "deleting the given name drops its reading");
  await compose(["あ", "あら", "あらた", "新子"], "新子");
  assert.equal(await inlineRegister.getByLabel("フリガナ").inputValue(), "ヨヤク アラタ");
  await inlineRegister.getByLabel("フリガナ").fill("ヨヤク シンコ");
  await nameField.press("End");
  await compose(["さ", "さん", "さん"], "さん");
  assert.equal(await inlineRegister.getByLabel("フリガナ").inputValue(), "ヨヤク シンコ", "a furigana edited by hand is kept");
  await nameField.press("Backspace");
  await nameField.press("Backspace");
  await ime.detach();
  // 生年月日は和暦でも打てる。読めた日付は「1975年1月1日（昭和50年）」と出し、元号の境目を確かめる
  const birthField = inlineRegister.getByLabel("生年月日", { exact: true });
  await birthField.fill("h1.1.7");
  await birthField.blur();
  await inlineRegister.getByRole("alert").filter({ hasText: "平成元年1月7日はありません" }).waitFor();
  assert.equal(await inlineRegister.getByRole("button", { name: "登録して予約へ" }).isDisabled(), true, "an impossible birth date blocks registration");
  await inlineRegister.getByRole("radio", { name: "女性" }).click();
  await birthField.fill("Ｓ５０．１．１");
  await inlineRegister.getByText(/1975年1月1日（昭和50年）/u).waitFor();
  await inlineRegister.getByRole("button", { name: "カレンダー" }).click();
  const birthCalendar = inlineRegister.getByLabel("カレンダーで生年月日を選ぶ");
  assert.equal(await birthCalendar.inputValue(), "1975-01-01");
  await birthCalendar.fill("1975-01-02");
  assert.equal(await birthField.inputValue(), "S50.1.2", "a date picked on the calendar shows in the era form");
  await inlineRegister.getByText(/1975年1月2日（昭和50年）/u).waitFor();
  await inlineRegister.getByRole("button", { name: "登録して予約へ" }).click();
  await inlineRegister.waitFor({ state: "detached" });
  await newBooking.locator(".picked-patient").getByText("予約 新子").waitFor();
  await newBooking.getByRole("radio", { name: /^16:00 予約/u }).click();
  await newBooking.getByRole("button", { name: "登録", exact: true }).click();
  await newBooking.waitFor({ state: "detached" });
  const newBookingRow = page.locator(".rc-row").filter({ hasText: "予約 新子" });
  await newBookingRow.waitFor();
  assert.equal(await statusOf(newBookingRow), "booked");

  // 前に氏名だけで取った予約（未登録）: 一覧に出て、編集を開くと患者を選ぶか登録して紐づけるよう促す（一覧の応答に足して確かめる）
  await page.route(/\/v1\/eye\/appointments\?date=/u, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const base = body.appointments.find((item) => item.patientName === "予約 新子");
    if (base) {
      body.appointments.push({ ...base, appointmentId: "eapt_legacy_smoke", patientId: "", patientSnapshot: null, patientName: "電話 予約", time: "16:30", queueNumber: null, walkIn: false, status: "booked", displayStatus: "booked" });
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  const legacyRow = page.locator(".rc-row").filter({ hasText: "電話 予約" });
  await legacyRow.waitFor();
  await legacyRow.getByText("未登録").waitFor();
  await legacyRow.locator("summary").click();
  await legacyRow.getByRole("menuitem", { name: "予約を編集" }).click();
  const legacyEdit = page.getByRole("dialog", { name: "予約の編集" });
  await legacyEdit.getByText("この予約は患者が未登録です。患者を選ぶか新規患者登録をすると、この予約に紐づけます。").waitFor();
  assert.equal(await legacyEdit.getByLabel("患者を検索").inputValue(), "電話 予約");
  await legacyEdit.getByRole("button", { name: "新規患者登録" }).waitFor();
  assert.equal(await legacyEdit.getByRole("button", { name: "保存", exact: true }).isDisabled(), false, "an old name-only booking can still be edited");
  await legacyEdit.getByRole("button", { name: "キャンセル" }).click();
  await page.unrouteAll({ behavior: "wait" });
  await page.reload();
  await newBookingRow.waitFor();

  // 院内掲示（デジカルの受付番号院内掲示）: 診察待・診察中の番号だけを大きく出す（氏名は出さない）
  await page.goto(`${baseUrl}/reception/display`);
  const board = page.getByRole("main", { name: "受付番号の院内掲示" });
  await board.locator(".rcd-panel.is-waiting .rcd-number").filter({ hasText: seeded.waitingNumber }).waitFor();
  assert.equal(await board.getByText("掲示 次郎").count(), 0, "the board never shows names");

  // 後の流れ（診察待の人数など）に影響しないよう、ここで足した受付は取消にしておく（記録は残る）
  await page.evaluate(async ({ today }) => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
    const call = async (method, path, body) => (await fetch(`/api/eye${path}`, { method, credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: body ? JSON.stringify(body) : undefined })).json();
    const { appointments } = await call("GET", `/v1/eye/appointments?date=${today}`);
    for (const item of appointments.filter((row) => ["目印 花子", "掲示 次郎", "予約 新子"].includes(row.patientName) && row.status !== "cancelled")) {
      await call("POST", `/v1/eye/appointments/${item.appointmentId}/status`, { expectedRevision: item.revision, status: "cancelled" });
    }
  }, { today });

  assert.deepEqual(pageErrors, []);
  await context.close();
}

// 受付一覧の行のステータス（ボタンの data-status）
async function statusOf(row) {
  return row.locator("button.rc-status").getAttribute("data-status");
}

async function waitForStatus(row, status) {
  await row.locator(`button.rc-status.is-${status}`).waitFor();
  assert.equal(await statusOf(row), status);
}


// ステータスのボタンを押してメニューから選ぶ（デジカルの「診察待 ▾」）
async function pickStatus(row, name, status) {
  const labels = { booked: "予約済", checked_in: "受付中", waiting_doctor: "診察待", in_consult: "診察中", in_exam: "検査中", in_treatment: "処置中", checkout: "会計待", done: "会計済", absent: "不在", cancelled: "受付取消" };
  await row.getByRole("button", { name: `${name} のステータス`, exact: true }).click();
  await row.getByRole("menu", { name: `${name} のステータスを変える` }).getByRole("menuitemradio", { name: labels[status], exact: true }).click();
}

// 同じ氏名の行（同じ患者の複数の受付）のステータスが条件を満たすまで待つ
async function waitForRowStatuses(page, name, predicate, timeoutMs = 10_000) {
  const started = Date.now();
  let values = [];
  while (Date.now() - started < timeoutMs) {
    values = await page.locator(".rc-row").filter({ hasText: name }).locator("button.rc-status").evaluateAll((nodes) => nodes.map((node) => node.dataset.status));
    if (predicate(values)) return values;
    await page.waitForTimeout(200);
  }
  throw new Error(`${name}: statuses ${values.join(",")} did not reach the expected state`);
}

// ヘッダーは 1 行・高さ 40px・画面の幅いっぱい（ロゴは左端の余白 16px 以内）。左（画面名）と右（アイコン）が重ならず、横にあふれない。
// 767px 以下はロゴ・画面名・検索・メニューだけ
async function assertNavFits(page) {
  const original = page.viewportSize();
  for (const width of [390, 768, 900, 1024, 1280, 1713]) {
    await page.setViewportSize({ width, height: original.height });
    const bar = await page.locator(".eh-bar").boundingBox();
    const brand = await page.locator(".eh-brand").boundingBox();
    const left = await page.locator(".eh-left").boundingBox();
    const right = await page.locator(".eh-right").boundingBox();
    assert.ok(Math.abs(bar.height - (width < 768 ? 48 : 40)) <= 1, `header height at ${width}px is ${bar.height}`);
    assert.ok(brand.x <= 16, `logo starts at ${brand.x}px at ${width}px`);
    assert.ok(left.x + left.width <= right.x + 1, `header left and right overlap at ${width}px`);
    assert.ok(right.x + right.width <= width + 1, `header overflows at ${width}px`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `page scrolls sideways at ${width}px`);
    assert.equal(await page.getByRole("button", { name: "患者検索（/）" }).isVisible(), true, `search icon is visible at ${width}px`);
    assert.equal(await page.locator(".eh-menu-button").isVisible(), width < 768, `menu button visibility at ${width}px`);
    if (width < 768) {
      // メニューに同じ行き先が並び、現在地が分かる
      await page.locator(".eh-menu-button").click();
      const menu = page.getByRole("navigation", { name: "メイン（メニュー）" });
      for (const name of [/^受付画面/u, /^患者リスト/u, /^会計連携/u]) await menu.getByRole("link", { name }).waitFor();
      assert.equal(await menu.getByRole("link", { name: /^患者リスト/u }).getAttribute("aria-current"), "page");
      await page.locator(".eh-menu").getByRole("link", { name: "施設管理" }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "the open menu does not scroll sideways");
      await page.locator(".eh-menu-button").click();
    }
  }
  await page.setViewportSize(original);
}

// 共通の位置合わせ（components/popover-placement.js）と、ダイアログの高さの上限:
// 操作帯の「…」・印刷のメニューが画面の左右にはみ出さない。横向きスマホの高さでも、ダイアログは画面に収まり、
// 下のボタンまでスクロールで届く。
async function assertEditorPopoversFit(page) {
  const original = page.viewportSize();
  const insideViewport = async (selector, label) => {
    const box = await page.locator(selector).boundingBox();
    const view = page.viewportSize();
    assert.ok(box && box.x >= 0 && box.x + box.width <= view.width + 1 && box.y >= 0 && box.y + box.height <= view.height + 1, `${label} fits in ${view.width}x${view.height}: ${JSON.stringify(box)}`);
  };
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.locator(".actionbar-more > summary").click();
  await insideViewport(".actionbar-more > .more-menu-list", "the action bar … menu");
  await page.locator(".actionbar-more > summary").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".actionbar-print > summary").click();
  await insideViewport(".actionbar-print > .more-menu-list", "the print menu");
  await page.locator(".actionbar-print > summary").click();
  await page.setViewportSize({ width: 844, height: 390 });
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Slash");
  const dialog = page.getByRole("dialog", { name: "ショートカット" });
  await dialog.waitFor();
  await insideViewport(".dialog-backdrop > .dialog", "the shortcut dialog");
  const close = dialog.getByRole("button", { name: "閉じる" });
  await close.scrollIntoViewIfNeeded();
  await insideViewport(".dialog-backdrop .dialog-actions", "the dialog buttons");
  await close.click();
  await page.setViewportSize(original);
}

// ヘッダーの虫めがねで患者検索のモーダルを開き、語を入れる
// 表示の設定（利用者メニュー）: 上のアイコン・カルテ左のタブの出す・隠す・並び、カルテガイド、文字の大きさ。端末・利用者ごとに覚える
async function assertDisplaySettings(page) {
  const open = async () => {
    await page.locator(".eh-user-button").click();
    await page.locator(".eh-user-list").getByRole("button", { name: "表示の設定" }).click();
    const dialog = page.getByRole("dialog", { name: "表示の設定" });
    await dialog.waitFor();
    return dialog;
  };
  const tabNames = () => page.locator(".chart-left .pane-tab").evaluateAll((nodes) => nodes.map((node) => node.firstChild?.textContent || ""));
  let dialog = await open();
  await dialog.getByRole("checkbox", { name: "予約状況" }).uncheck();
  await dialog.getByRole("checkbox", { name: "診療履歴" }).uncheck();
  // ↑↓ はキーボードでも押せる（端でもフォーカスは外れない）
  await dialog.getByRole("button", { name: "病名を上へ" }).focus();
  await page.keyboard.press("Enter");
  assert.equal(await dialog.getByRole("button", { name: "病名を上へ" }).evaluate((node) => node === document.activeElement), true, "focus stays on the moved row");
  await dialog.getByRole("checkbox", { name: /カルテガイド/u }).uncheck();
  await dialog.getByRole("radio", { name: "大" }).check();
  await dialog.getByRole("button", { name: "保存" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await page.locator(".eh-tool-schedule").count(), 0, "a hidden header icon is gone");
  assert.equal(await page.getByRole("button", { name: "患者検索（/）" }).isVisible(), true, "search always stays");
  assert.equal(await page.locator(".chart-guide").count(), 0, "the chart guide can be hidden");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.textSize), "large");
  assert.equal(await page.evaluate(() => window.localStorage.getItem("halunasu-eye-text-size")), "large", "the text size is kept for the next paint");
  const names = await tabNames();
  assert.equal(names.includes("診療履歴"), false, "a hidden tab is not listed");
  assert.deepEqual(names.slice(-2), ["病名", "サマリー"], "tabs follow the chosen order");
  // 隠したタブも Shift+数字（元の割り当て）で開け、開いている間だけ最後に出る
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Digit7");
  await page.locator(".chart-left .pane-tab.is-hidden-tab[aria-selected='true']").filter({ hasText: "診療履歴" }).waitFor();
  // 「…」からもカルテガイドを出せる
  await chartMenuItem(page, "カルテガイドを出す");
  await page.locator(".chart-guide").waitFor();
  // 既定に戻す
  dialog = await open();
  await dialog.getByRole("button", { name: "既定に戻す" }).click();
  await dialog.getByRole("button", { name: "保存" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.locator(".eh-tool-schedule").first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.textSize || ""), "");
  assert.equal((await tabNames()).join(","), "患者情報,問診,副作用等,バイタル,検査結果,診療履歴,薬歴,ファイル,サマリー,病名");
}

// カルテ上の「…」（その他の操作）から項目を選ぶ（版履歴・定期登録・セット登録・カルテガイドはここ）
async function chartMenuItem(page, name) {
  await page.locator(".actionbar-more > summary").click();
  await page.locator(".actionbar-more > .more-menu-list").getByRole("button", { name }).click();
}

async function searchPatient(page, query) {
  await page.getByRole("button", { name: "患者検索（/）" }).click();
  const dialog = page.getByRole("dialog", { name: "患者検索" });
  await dialog.getByLabel("検索する語").fill(query);
  return dialog;
}

// 患者検索のモーダルで探して、その行の［表示］で患者のカルテを開く
async function openPatientFromSearch(page, query, name) {
  const dialog = await searchPatient(page, query);
  await dialog.locator(".ps-row").filter({ hasText: name }).getByRole("button", { name: "表示", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
}

// 画面の中から eye-api を呼ぶ（ログインの Cookie と CSRF をそのまま使う）。検査値は検査ページの担当なので、カルテの確認用に記録を直接入れる。
async function addExamRecord(page, encounterId, values) {
  return page.evaluate(async ({ encounterId, values }) => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
    const call = async (method, path, body) => {
      const response = await fetch(`/api/eye${path}`, { method, credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: body ? JSON.stringify(body) : undefined });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`${method} ${path} ${response.status} ${JSON.stringify(payload).slice(0, 200)}`);
      return payload;
    };
    const current = await call("GET", `/v1/eye/encounters/${encounterId}`);
    return call("POST", `/v1/eye/encounters/${encounterId}/exam-records`, { expectedRevision: current.encounter.revision, values });
  }, { encounterId, values });
}

// 主訴・所見の「＋欄を追加」のメニューから欄を開く
async function addChartField(page, name) {
  await page.locator(".add-field-menu > summary").click();
  await page.locator(".add-field-menu").getByRole("button", { name, exact: true }).click();
}

async function drawStroke(page) {
  const canvas = page.locator(".sketch-dialog .sketch-canvas").first();
  // hover で画面内に入れてから座標を取り直す（固定ヘッダーの下に隠れないよう中央付近を使う）。
  await canvas.hover({ position: { x: 150, y: 150 } });
  const box = await canvas.boundingBox();
  const startX = box.x + box.width * 0.4;
  const startY = box.y + box.height * 0.5;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let step = 1; step <= 10; step += 1) {
    await page.mouse.move(startX + step * 8, startY + step * 5);
  }
  await page.mouse.up();
  await page.locator(".sketch-dialog .sketch-canvas polyline").first().waitFor();
}

async function launchBrowser(args = []) {
  try {
    return await chromium.launch({ args });
  } catch {
    return chromium.launch({ channel: "chrome", args });
  }
}

async function waitForHttp(url, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // 起動待ち
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function findOpenPort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

// ---- 受付まわりのレスポンシブ（領域 A）----
// 受付一覧の固定列・スマホのカード、絞り込みの［閉じる］、予約状況のダイアログ、患者検索のモーダルの位置を確かめる。
// 受付の流れ（runReceptionFlow）で作った当日の受付を使う。
async function runReceptionResponsiveChecks(browser) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const inside = async (locator, label) => {
    const box = await locator.boundingBox();
    const view = page.viewportSize();
    assert.ok(box && box.x >= -1 && box.x + box.width <= view.width + 1 && box.y >= -1 && box.y + box.height <= view.height + 1, `${label} fits in ${view.width}x${view.height}: ${JSON.stringify(box)}`);
    return box;
  };
  await login(page, "clerk");
  // 二段階認証の確認が済んでヘッダーが出るまで待ってから移る（すぐに移るとログイン画面に戻ることがある）
  await page.locator("header.eh").waitFor();
  await page.goto(`${baseUrl}/reception`);
  const table = page.getByRole("table", { name: "受付一覧" });
  const firstRow = page.locator(".rc-row").first();
  await firstRow.waitFor();

  // 1024: 診療科・医師・患者メモの列は既定で隠れ、行の［予約］［…］は右端に固定されて画面の中にある
  assert.equal(await table.locator("th.rc-col-doctor").count(), 0, "the doctor column is hidden by default below 1366px");
  await inside(firstRow.locator(".rc-col-actions summary"), "the row … button");
  // 横にスクロールしても氏名の列は左に残る
  await page.locator(".rc-table-wrap").evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  const wrapBox = await page.locator(".rc-table-wrap").boundingBox();
  const nameBox = await firstRow.locator("td.rc-col-name").boundingBox();
  assert.ok(nameBox.x >= wrapBox.x - 1 && nameBox.x + nameBox.width <= wrapBox.x + wrapBox.width, `the name column stays visible while scrolled: ${JSON.stringify(nameBox)}`);

  // 絞り込み: 1100px 以下は背景を暗くし、［閉じる］は見出しの行（画面の中）にある
  await page.getByRole("button", { name: "絞り込み", exact: true }).click();
  const filter = page.getByRole("dialog", { name: "絞り込み" });
  await page.locator(".rc-filter-backdrop").waitFor();
  await inside(filter.getByRole("button", { name: "閉じる" }), "the filter close button");
  await filter.getByRole("button", { name: "閉じる" }).click();
  await filter.waitFor({ state: "detached" });

  // 横向きスマホの高さ: 予約状況はダイアログの中身と入れ替わり、週の表が画面の中でスクロールする
  await page.setViewportSize({ width: 844, height: 390 });
  await page.getByRole("button", { name: "予約を追加" }).click();
  const booking = page.getByRole("dialog", { name: "予約登録" });
  await booking.getByRole("button", { name: "予約状況" }).click();
  const grid = booking.locator(".bk-grid-scroll");
  const gridBox = await inside(grid, "the week grid");
  assert.ok(gridBox.height >= 120, `the week grid has room: ${gridBox.height}px`);
  await inside(booking, "the booking dialog");
  await booking.getByRole("button", { name: "閉じる" }).click();
  await inside(booking.getByRole("button", { name: "キャンセル" }), "the booking dialog buttons");
  await booking.getByRole("button", { name: "キャンセル" }).click();

  // スマホ縦: 受付一覧はカードになり、ページは横にはみ出さない。行の「…」メニューも画面の中
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.localStorage.removeItem("halunasu-eye-reception-columns"));
  await page.reload();
  await firstRow.waitFor();
  assert.equal(await firstRow.evaluate((element) => getComputedStyle(element).display), "flex", "reception rows are cards on phones");
  assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1), "no horizontal page scroll on phones");
  await page.getByLabel("並べ替え").waitFor();
  await firstRow.locator(".rc-col-actions summary").click();
  await inside(firstRow.locator(".more-menu-list"), "the row menu on a phone");
  await firstRow.locator(".rc-col-actions summary").click();

  // 患者検索のモーダル: 上に寄せて出し、結果の件数が変わっても入力欄の位置は変わらない
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.getByRole("button", { name: "患者検索（/）" }).click();
  const search = page.getByRole("dialog", { name: "患者検索" });
  const input = search.getByLabel("検索する語");
  await search.locator(".ps-row").first().waitFor();
  const before = await input.boundingBox();
  await input.fill("試験");
  await search.locator(".ps-caption").filter({ hasText: /\d+件/u }).waitFor();
  const after = await input.boundingBox();
  assert.ok(Math.abs(after.y - before.y) <= 1, `the search input does not jump: ${before.y} -> ${after.y}`);
  await page.keyboard.press("Escape");

  // 1366: オーダーの多い会計待の行も、ほかの行と同じ 1 行の高さ（進捗のチップを折り返さない）。
  // ［会計］のボタンは、横にスクロールして出したとき右に固定した列の下に隠れない
  await page.route(/\/v1\/eye\/appointments\?date=/u, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const target = body.appointments.find((item) => item.patientId);
    if (target) {
      target.status = "checkout";
      target.displayStatus = "checkout";
      const orders = ["視力検査", "眼圧検査", "OCT（視神経乳頭）", "細隙灯顕微鏡検査", "眼底検査"].map((name, index) => ({ orderId: `o${index}`, code: `c${index}`, name, kind: "exam", eye: "ou", status: index % 2 ? "ordered" : "performed" }));
      body.encountersByPatient[target.patientId] = { encounterId: "enc_smoke_rows", status: "finalized", exam: {}, orders };
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  const checkoutRow = page.locator(".rc-row.status-checkout").first();
  await checkoutRow.locator(".rc-col-progress .flow-step").first().waitFor();
  const rowHeights = await page.locator(".rc-row").evaluateAll((rows) => rows.map((row) => ({ checkout: row.classList.contains("status-checkout"), height: Math.round(row.getBoundingClientRect().height) })));
  const normalHeight = rowHeights.find((item) => !item.checkout)?.height;
  for (const item of rowHeights.filter((entry) => entry.checkout)) assert.equal(item.height, normalHeight, `the checkout row is as tall as a normal row at 1366: ${JSON.stringify(rowHeights)}`);
  const sendButton = checkoutRow.getByRole("button", { name: "会計", exact: true });
  await sendButton.scrollIntoViewIfNeeded();
  const sendBox = await sendButton.boundingBox();
  const actionsBox = await checkoutRow.locator("td.rc-col-actions").boundingBox();
  assert.ok(sendBox.x + sendBox.width <= actionsBox.x + 1, `the billing button is not under the pinned actions column: ${JSON.stringify({ sendBox, actionsBox })}`);
  await page.unrouteAll({ behavior: "wait" });

  assert.deepEqual(pageErrors, []);
  await context.close();
}

// ---- カルテ編集のレスポンシブ（docs/eye-ux/responsive-issues-20261110.md の B） ----
// スマホ縦: 患者の帯は 2 段・操作帯は 1 段、帯から開く編集ダイアログはヘッダーより手前。
// スマホ横（高さ 390）: 3 ペインにせず、左右とも引き出し・ページ全体のスクロールになる。
// 1024px: 用法のメニューの回数のチップ（1回〜6回）が縦 1 列にならない。
async function assertEditorResponsiveB(page) {
  const original = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const phone = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    banner: document.querySelector(".chart-topbar").getBoundingClientRect().height,
    bar: document.querySelector(".chart-actionbar").getBoundingClientRect().height
  }));
  assert.ok(phone.overflow <= 1, `the chart does not scroll sideways at 390px: ${JSON.stringify(phone)}`);
  assert.ok(phone.banner <= 120, `the patient banner is 2 rows at 390px: ${JSON.stringify(phone)}`);
  assert.ok(phone.bar <= 72, `the action bar is 1 row at 390px: ${JSON.stringify(phone)}`);
  await page.locator(".chart-topbar").getByRole("button", { name: "アレルギー・病名" }).click();
  const profile = page.getByRole("dialog", { name: "アレルギー・病名・既往" });
  await profile.waitFor();
  const front = await page.evaluate(() => {
    const dialog = document.querySelector("[aria-labelledby='profile-heading']");
    const heading = dialog.querySelector("h2").getBoundingClientRect();
    const hit = document.elementFromPoint(heading.left + 8, heading.top + heading.height / 2);
    return { inBody: dialog.parentElement.parentElement === document.body, onTop: Boolean(hit && dialog.contains(hit)) };
  });
  assert.ok(front.inBody && front.onTop, `the banner profile dialog is drawn above the header: ${JSON.stringify(front)}`);
  await profile.getByRole("button", { name: "キャンセル" }).click();
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(300);
  await page.locator(".encounter-actions").getByRole("button", { name: "患者の情報", exact: true }).waitFor();
  const landscape = await page.evaluate(() => ({
    pageScrolls: document.documentElement.scrollHeight > window.innerHeight + 100,
    rightFixed: getComputedStyle(document.querySelector(".chart-right")).position === "fixed",
    leftFixed: getComputedStyle(document.querySelector(".chart-left")).position === "fixed"
  }));
  assert.ok(landscape.pageScrolls && landscape.rightFixed && landscape.leftFixed, `844x390 uses the phone layout (page scroll, both drawers): ${JSON.stringify(landscape)}`);
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(300);
  const usage = page.locator(".rp-group.is-rx summary[aria-label='用法']").first();
  if (await usage.count()) {
    await usage.scrollIntoViewIfNeeded();
    await usage.click();
    const rows = await page.locator(".usage-menu[open] .usage-times .btn").evaluateAll((buttons) => new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().top))).size);
    assert.ok(rows <= 2, `the usage times chips sit in a row (rows: ${rows})`);
    await usage.click();
  }
  await page.setViewportSize(original);
}

// ---- 検査入力のレスポンシブ（C 領域）: 大タブ・視力の表・下のバー ----
// 大タブは 768px 以上で 1 行、スマホは 1 行の横スクロール。スマホの視力の表は横に送っても R/L の列が残る。
// 1920 では下のバーの中身が本文と同じ 1440px の幅に入り、スマホ横ではバーが 1 段。
async function assertExamLayoutFits(page) {
  const original = page.viewportSize();
  const tabRows = () => page.locator(".rd-tab").evaluateAll((tabs) => new Set(tabs.map((tab) => Math.round(tab.getBoundingClientRect().top))).size);
  for (const width of [1280, 1024, 768]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await tabRows(), 1, `exam tabs stay on one row at ${width}px`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await tabRows(), 1, "exam tabs scroll sideways on one row on phones");
  assert.equal(await page.locator(".rd-tabs").evaluate((node) => node.scrollWidth > node.clientWidth), true, "the phone tab row can scroll");
  const stuck = await page.locator(".rd-grid-scroll").evaluate((node) => {
    node.scrollLeft = node.scrollWidth;
    const eye = node.querySelector(".rd-eye").getBoundingClientRect();
    const frame = node.getBoundingClientRect();
    const result = eye.left >= frame.left - 1 && eye.right <= frame.right;
    node.scrollLeft = 0;
    return result;
  });
  assert.equal(stuck, true, "the R/L column stays visible while the vision grid scrolls");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "the exam page does not scroll sideways on phones");
  await page.setViewportSize({ width: 1920, height: 1080 });
  const barLeft = await page.locator(".rd-bar .exam-bar-row").evaluate((node) => node.getBoundingClientRect().left);
  assert.ok(barLeft >= (1920 - 1440) / 2 - 2, `the exam bar content is centered at 1920px (left ${barLeft})`);
  await page.setViewportSize({ width: 844, height: 390 });
  const barHeight = await page.locator(".rd-bar").evaluate((node) => node.getBoundingClientRect().height);
  assert.ok(barHeight <= 64, `the exam bar is one row on landscape phones (${barHeight}px)`);
  await page.setViewportSize(original);
}


// ==== replicate-2 chart-left: カルテ左ペイン（デジカルの 2 段タブ・副作用薬等・バイタル・問診・サマリー・診療履歴の一覧・患者情報） ====
async function runChartLeftChecks(page) {
  const tabs = await page.locator(".chart-left .pane-tab").allInnerTexts();
  assert.deepEqual(tabs.map((text) => text.replace(/\d+$/u, "").trim()), ["患者情報", "問診", "副作用等", "バイタル", "検査結果", "診療履歴", "薬歴", "ファイル", "サマリー", "病名"], "left tabs follow the DigiKar two-row order");
  // 診療履歴の「一覧」: 日付 × 区分の表。行を押すとその日のカルテ 1 件だけを下に出す
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Digit7");
  await page.locator(".history-tab .pane-tools").getByRole("button", { name: "一覧", exact: true }).click();
  const matrix = page.getByRole("table", { name: "診療履歴の一覧" });
  await matrix.waitFor();
  assert.ok(await matrix.locator("tbody tr").count() >= 1, "the history matrix has a row per past chart");
  await matrix.getByRole("columnheader", { name: "眼圧" }).waitFor();
  assert.equal(await page.locator(".history-pane .history-card").count(), 1, "the matrix shows one chart at a time");
  assert.ok(await matrix.locator("tbody tr").first().locator(".is-on").count() >= 1, "kinds with records are marked");
  await page.locator(".history-tab .pane-tools").getByRole("button", { name: "一覧", exact: true }).click();
  // 副作用薬等（Shift+4）: 常用薬を検索して登録 → 編集で用法を入れる
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Digit4");
  await page.getByRole("heading", { name: "副作用薬", exact: true }).waitFor();
  await page.getByRole("button", { name: "常用薬を追加" }).click();
  const addDialog = page.getByRole("dialog", { name: "常用薬の追加" });
  await addDialog.getByLabel("医薬品を検索").fill("アムロジピン");
  await addDialog.locator(".cl-pick").first().click();
  await addDialog.getByText(/登録しました: /u).waitFor();
  await addDialog.getByRole("button", { name: "キャンセル" }).click();
  const regularRow = page.locator(".cl-section").filter({ has: page.getByRole("heading", { name: "常用薬" }) }).locator("tbody tr").first();
  await regularRow.getByRole("button", { name: /を編集$/u }).click();
  await page.getByRole("dialog", { name: "常用薬の編集" }).getByLabel("用法等").fill("1日1回 朝食後");
  await page.getByRole("dialog", { name: "常用薬の編集" }).getByRole("button", { name: "更新" }).click();
  await regularRow.getByText("1日1回 朝食後").waitFor();
  // アレルギーは区画ごとの編集で発症時期を持つ（既存のアレルギーは消えない）
  await page.getByText("ペニシリン系").first().waitFor();
  // バイタル（Shift+5）: 登録して複写 → 表に値が出て、主訴・所見に 1 行入る。基準値外は色分け
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Digit5");
  await page.getByRole("button", { name: "バイタルを追加" }).click();
  const vitalDialog = page.getByRole("dialog", { name: "バイタルの追加" });
  await vitalDialog.getByLabel("血圧（上）").fill("152");
  await vitalDialog.getByLabel("血圧（下）").fill("84");
  await vitalDialog.getByLabel("体温").fill("36.6");
  await vitalDialog.getByRole("button", { name: "登録して複写" }).click();
  await vitalDialog.waitFor({ state: "detached" });
  const vitalTable = page.getByRole("table", { name: "バイタル" });
  await vitalTable.getByRole("row", { name: /血圧（上）/u }).locator(".cl-matrix-cell.is-high").waitFor();
  assert.match(await page.getByRole("textbox", { name: "主訴・所見", exact: true }).inputValue(), /血圧 152\/84 mmHg 体温 36\.6 ℃/u);
  await page.locator(".cl-graph-svg .cl-ref-line").first().waitFor({ state: "attached" });
  // 問診（Shift+3）とサマリー（Shift+0）
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Digit3");
  await page.getByRole("button", { name: "問診を追加" }).click();
  await page.getByRole("dialog", { name: "問診の追加" }).getByLabel("問診の内容").fill("3日前から右眼のかすみ");
  await page.getByRole("dialog", { name: "問診の追加" }).getByRole("button", { name: "登録" }).click();
  await page.locator(".cl-entry").getByText("3日前から右眼のかすみ").waitFor();
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Digit0");
  await page.getByRole("button", { name: "サマリーを編集" }).click();
  await page.getByRole("dialog", { name: "サマリーの編集" }).getByLabel("サマリー").fill("緑内障で経過観察中。");
  await page.getByRole("dialog", { name: "サマリーの編集" }).getByRole("button", { name: "更新" }).click();
  await page.locator(".cl-summary-text").getByText("緑内障で経過観察中。").waitFor();
  // 患者情報（Shift+1）: ラベルと値の表（住所・電話の行がある）
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Digit1");
  const info = page.locator(".cl-info-table").first();
  await info.getByRole("rowheader", { name: "住所" }).waitFor();
  await info.getByRole("rowheader", { name: "電話番号" }).waitFor();
  // 病名タブの［レセコン送信］: 未確定のあいだは確定が先であることを知らせる
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Minus");
  await page.getByRole("button", { name: "レセコン送信" }).click();
  await page.locator(".dx-send-note").waitFor();
  await page.locator(".chart-head").click();
  await page.keyboard.press("Shift+Digit7");
}

// ---- replicate-2 chart-main（docs/eye-ux/rep2-chart-main-20261111.md） ----
// 中央（検査の帯を畳む・カルテガイド）、右下の 5 つの大きいボタン、Rp のコメント追加ダイアログ、用法の未入力、
// 検査依頼、定期の登録・削除、印刷メニュー、警告一覧の無効化。下書きの初診カルテ（1366 幅）で確かめ、入れたものは消して戻す。
async function assertChartMainRep2(page) {
  const bar = page.getByRole("toolbar", { name: "カルテの操作" });
  for (const name of ["送信", "検査依頼", "保存"]) await bar.getByRole("button", { name, exact: true }).waitFor();
  await bar.locator('summary[aria-label="印刷"]').waitFor();
  assert.equal(await bar.getByRole("button", { name: "送信", exact: true }).isDisabled(), true, "send waits for a finalized chart");
  // カルテガイド: 主訴（自由記載あり）は入力済み
  assert.match(await page.getByRole("navigation", { name: "カルテガイド" }).getByRole("button", { name: /^主訴/u }).getAttribute("class"), /is-done/u);
  // UX 3 の 118: チップを押すと欄を開いてカーソルが入り、右のオーダー欄の区分も合う。チップは中央の上に固定
  {
    const guideNav = page.getByRole("navigation", { name: "カルテガイド" });
    const focused = (label) => page.waitForFunction((name) => document.activeElement?.getAttribute("aria-label") === name, label);
    const rightTab = (name) => page.locator(".chart-right").getByRole("tab", { name, exact: true }).getAttribute("aria-selected");
    await guideNav.getByRole("button", { name: /^方針/u }).click();
    await focused("評価");
    await guideNav.getByRole("button", { name: /^主訴/u }).click();
    await focused("主訴");
    await guideNav.getByRole("button", { name: /^所見/u }).click();
    await focused("主訴・所見");
    await guideNav.getByRole("button", { name: /^処方/u }).click();
    await focused("オーダーを検索");
    assert.equal(await rightTab("投薬"), "true", "処方 → 投薬");
    await guideNav.getByRole("button", { name: /^処置/u }).click();
    await page.waitForFunction(() => document.querySelector(".chart-right [role='tab'][aria-selected='true']")?.textContent.trim() === "処置");
    assert.equal(await rightTab("処置"), "true", "処置 → 処置");
    await guideNav.getByRole("button", { name: /^次回/u }).click();
    await focused("次回まで（週）");
    await page.locator(".chart-center").evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await page.waitForTimeout(200);
    const [navBox, centerBox] = [await guideNav.boundingBox(), await page.locator(".chart-center").boundingBox()];
    assert.ok(Math.abs(navBox.y - centerBox.y) < 4, `the guide stays at the top of the chart (${navBox.y} vs ${centerBox.y})`);
    await page.locator(".chart-center").evaluate((element) => { element.scrollTop = 0; });
    // UX 3 の 119: 患者バーの病名を押すと病名タブ（見たあとは元のタブに戻す）
    const leftBefore = await page.locator(".chart-left .pane-tab[aria-selected='true']").innerText();
    await page.locator(".patient-banner .banner-dx-link").first().click();
    assert.equal(await page.getByRole("tab", { name: "病名" }).getAttribute("aria-selected"), "true", "a banner diagnosis opens the 病名 tab");
    await page.locator(".chart-left .pane-tab").filter({ hasText: leftBefore.trim().split(/\s/u)[0].replace(/\d+$/u, "") }).first().click();
  }
  // 検査の帯は畳める（もう一度押すと開く）
  await page.getByRole("button", { name: "検査の欄を畳む" }).click();
  await page.locator(".exam-band.is-collapsed").waitFor();
  await page.getByRole("button", { name: "検査の欄を開く" }).click();
  // Rp のコメント追加ダイアログ: 記載先（カルテのみ）→ キーワード → 押すと入る
  const firstRp = page.locator(".rp-group.is-rx").first();
  await firstRp.locator('summary[aria-label="点眼の操作"]').first().click();
  await page.getByRole("button", { name: /コメントを追加（探す/u }).first().click();
  const commentDialog = page.getByRole("dialog", { name: "コメント追加" });
  await commentDialog.getByRole("radio", { name: "カルテのみ" }).check();
  await commentDialog.getByLabel("コメントを探す").fill("冷所");
  await commentDialog.getByRole("button", { name: "冷所保存" }).click();
  await commentDialog.waitFor({ state: "detached" });
  const added = firstRp.locator(".rp-row.is-comment").filter({ has: page.locator(".rp-comment-scope", { hasText: "カルテのみ" }) });
  assert.equal(await added.getByLabel("コメント", { exact: true }).inputValue(), "冷所保存");
  await added.getByRole("button", { name: "コメント「冷所保存」を削除" }).click();
  // 用法の未入力は目立つボタン: 選択を外して新しい Rp に薬を入れる → 赤いボタン → その Rp を消す
  if (await page.locator(".rp-group.is-rx.is-selected").count()) await firstRp.locator(".rp-name").first().click();
  await page.locator(".chart-head").click();
  await page.keyboard.press("3");
  await page.getByLabel("オーダーを検索").fill("ヒアルロン酸");
  await page.locator(".order-item").filter({ hasText: /ヒアルロン酸/u }).first().click();
  const newRp = page.locator(".rp-group.is-rx").nth(1);
  await newRp.locator("summary.usage-pill.is-missing").waitFor();
  await newRp.getByRole("button", { name: "Rp2を削除" }).click();
  assert.equal(await page.locator(".rp-group.is-rx").count(), 1);
  await page.getByLabel("オーダーを検索").fill("");
  // 検査依頼: 項目を選ぶとこのカルテに予定として入る（この患者は受付が無いので受付は変えない）
  // 過去の日のカルテでは「今日の」「本日の」と出さず、カルテの日付で呼ぶ（7/28 の受付…）
  await bar.getByRole("button", { name: "検査依頼", exact: true }).click();
  const request = page.getByRole("dialog", { name: "検査依頼" });
  await request.getByText(/^\d{1,2}\/\d{1,2} の受付が見つからない/u).waitFor();
  await request.getByText(/^検査してほしい項目を選びます。\d{1,2}\/\d{1,2} のカルテに「予定」/u).waitFor();
  await request.getByRole("checkbox", { name: "眼圧検査" }).check();
  await request.getByRole("button", { name: "1件を依頼" }).click();
  await page.getByText(/検査依頼: 眼圧検査を予定に入れました。/u).waitFor({ timeout: 15_000 });
  const requested = page.locator(".rp-group.is-order").filter({ hasText: "眼圧検査" }).first();
  await requested.locator(".order-status-planned").waitFor();
  await requested.locator("summary.rp-badge").first().click();
  await requested.locator("details[open] .more-menu-list").getByRole("button", { name: "削除", exact: true }).click();
  assert.equal(await page.locator(".rp-group.is-order").filter({ hasText: "眼圧検査" }).count(), 0);
  // 定期: 今のカルテから登録 → 右下の「定期」に出る → 編集から削除
  await chartMenuItem(page, "定期登録");
  const regular = page.getByRole("dialog", { name: "定期登録" });
  await regular.getByText(/処方 ラタノプロスト/u).first().waitFor();
  await regular.getByLabel("定期の名前").fill("スモーク定期");
  await regular.getByRole("radio", { name: /毎回/u }).check();
  await regular.getByRole("button", { name: "登録" }).click();
  await page.getByText("定期「スモーク定期」を登録しました（毎回）。").waitFor({ timeout: 15_000 });
  const regularSection = page.locator(".order-regular");
  if (!(await page.locator(".order-regular[open]").count())) await regularSection.locator("summary").click();
  await regularSection.getByText("スモーク定期").waitFor();
  await regularSection.getByText("毎回").first().waitFor();
  await regularSection.getByRole("button", { name: "定期「スモーク定期」を編集" }).click();
  await page.getByRole("dialog", { name: "定期の編集" }).getByRole("button", { name: "この定期を削除" }).click();
  await page.getByText("定期「スモーク定期」を削除しました。").waitFor();
  // 通知は一覧の読み直しより先に出るので、行が消えるのを待つ
  await regularSection.locator(".order-regular-row", { hasText: "スモーク定期" }).waitFor({ state: "detached" });
  assert.equal(await regularSection.locator(".order-regular-row", { hasText: "スモーク定期" }).count(), 0);
  // 印刷メニュー: 作れる帳票だけ。条件がそろわないものは押せない
  await page.locator(".actionbar-print > summary").click();
  const printMenu = page.locator(".actionbar-print .more-menu-list");
  await printMenu.getByRole("link", { name: "カルテ（2 号紙）" }).waitFor();
  await printMenu.getByRole("button", { name: "紹介状・診断書などの文書…" }).waitFor();
  assert.equal(await printMenu.getByRole("button", { name: "会計連絡票（確定後）" }).isDisabled(), true);
  // 「紹介状・診断書などの文書…」は左の欄を切り替えるのではなく、文書の選択を直接開く（#85）
  await printMenu.getByRole("button", { name: "紹介状・診断書などの文書…" }).click();
  const documentPicker = page.getByRole("dialog", { name: "文書を作成" });
  await documentPicker.getByRole("button", { name: "紹介状を新しく作成" }).waitFor();
  await documentPicker.getByRole("button", { name: "閉じる" }).click();
  await documentPicker.waitFor({ state: "detached" });
  // 警告一覧: 行ごとに「今回は確認しない」にでき、元に戻せる
  await bar.getByRole("button", { name: /次へ/u }).click();
  const warnings = page.getByRole("dialog", { name: /警告一覧/u });
  const rows = warnings.locator(".warnings-table tbody tr");
  await rows.first().waitFor();
  // 開いたときは［確認して次へ］にカーソルを置かない（Q のあとの Enter で引き継ぎ処方まで確認済みにしない）
  assert.equal(await warnings.evaluate((node) => node === document.activeElement), true, "the warnings dialog itself has focus, not the proceed button");
  await page.keyboard.press("Enter");
  assert.equal(await warnings.isVisible(), true, "Enter right after opening does not proceed");
  assert.ok(await warnings.getByRole("button", { name: /を直す$/u }).count() > 0, "each warning row can open the place to fix it");
  const before = await rows.count();
  await warnings.getByRole("button", { name: /を今回は確認しない$/u }).first().click();
  assert.equal(await rows.count(), before - 1, "a dismissed warning leaves the table");
  await warnings.getByText(/今回は確認しない項目 1件/u).waitFor();
  await warnings.getByRole("button", { name: "元に戻す" }).click();
  assert.equal(await rows.count(), before);
  await warnings.getByRole("button", { name: "戻って編集" }).click();
  // 「次へ」の要確認の数字を押すと、確定に進まずに一覧だけを開く
  if (await bar.locator(".finalize-count").count()) {
    await bar.locator(".finalize-count").click();
    const preview = page.getByRole("dialog", { name: "確認事項の一覧" });
    await preview.locator(".warnings-table tbody tr").first().waitFor();
    assert.equal(await preview.getByRole("button", { name: /次へ/u }).count(), 0, "the list opened from the count does not finalize");
    await preview.getByRole("button", { name: "閉じる" }).click();
  }
}

// 確定済みのカルテ: ［¥ 送信］が押せ、確認ダイアログに会計連携と同じ品目が出る（ここでは送らない）
async function assertChartMainSendRep2(page) {
  const send = page.getByRole("toolbar", { name: "カルテの操作" }).getByRole("button", { name: "送信", exact: true });
  assert.equal(await send.isDisabled(), false, "send is ready on a finalized chart");
  assert.match(await send.getAttribute("class"), /is-ready/u);
  await send.click();
  const dialog = page.getByRole("dialog", { name: /会計情報をレセコンへ送りますか/u });
  await dialog.getByRole("table", { name: "送る内容" }).getByText(/ラタノプロスト/u).first().waitFor({ timeout: 15_000 });
  await dialog.getByRole("button", { name: "キャンセル" }).click();
}

// ---- replicate-2 の統合: 受付ラベル・患者マークの保存先は受付の設定 1 つ、診療時間・予約枠を予約状況と予約登録に使う、
// 受付一覧は 1366×768 で横にスクロールしない、副作用薬は患者帯のアレルギーの隣 ----
async function runRep2ReconcileChecks(browser) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page, "director");
  if (!(await page.locator("header.eh").waitFor({ timeout: 8000 }).then(() => true).catch(() => false))) {
    await page.waitForTimeout(31_000);
    await page.getByLabel("6桁コード").fill(currentLocalTotp());
    await page.getByRole("button", { name: "確認" }).click();
    await page.locator("header.eh").waitFor();
  }
  const call = (method, path, body) => page.evaluate(async ({ method, path, body }) => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
    const response = await fetch(`/api/eye${path}`, { method, credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  }, { method, path, body });

  // 受付ラベル・患者マーク: 施設管理の画面は受付の設定（受付メモの［＋］で足したラベルも並ぶ）を読み書きする
  await page.goto(`${baseUrl}/settings#labels`);
  const section = page.getByRole("region", { name: "受付ラベル・患者マーク" });
  await section.getByText("発熱あり", { exact: true }).waitFor();
  await section.getByRole("button", { name: "ラベルを追加", exact: true }).click();
  const labelDialog = page.getByRole("dialog", { name: "受付ラベルの登録" });
  await labelDialog.getByLabel("ラベル名").fill("要再検");
  await labelDialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("受付ラベルを保存しました。").waitFor();
  await section.getByRole("button", { name: "マークを追加", exact: true }).click();
  const markDialog = page.getByRole("dialog", { name: "患者マークの登録" });
  await markDialog.getByLabel("マークの名前").fill("杖");
  await markDialog.getByLabel("表示する字（1〜2文字）").fill("杖");
  await markDialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("患者マークを保存しました。").waitFor();
  const settings = (await call("GET", "/v1/eye/reception-settings")).body.settings;
  assert.ok(settings.labels.includes("要再検") && settings.labels.includes("発熱あり"), "labels are saved to the reception settings");
  const cane = settings.marks.find((mark) => mark.label === "杖");
  assert.match(cane?.key || "", /^m_[a-z0-9]+$/u, "a new mark gets a stable key");
  assert.equal((await call("GET", "/v1/eye/clinic-config/receptionLabels")).status, 404, "there is no second copy in clinic-config");
  // 施設管理で「使う」を外したマークは、付ける候補に出ない
  await section.getByRole("button", { name: "杖を編集" }).click();
  const markEdit = page.getByRole("dialog", { name: "患者マークの編集" });
  await markEdit.getByRole("checkbox", { name: /^使う/u }).uncheck();
  await markEdit.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("患者マークを保存しました。").waitFor();
  // 保存の知らせは前の保存から出たままなので、保存が届くまで読み直す
  const caneActive = async () => (await call("GET", "/v1/eye/reception-settings")).body.settings.marks.find((mark) => mark.key === cane.key).active;
  for (let attempt = 0; attempt < 20 && (await caneActive()) !== false; attempt += 1) await page.waitForTimeout(250);
  assert.equal(await caneActive(), false);

  // 診療時間・予約枠: 15 分枠、9:00〜11:30。同じ週のほかの 1 日を休診にする
  const jst = new Date(Date.now() + 9 * 3600000);
  const today = jst.toISOString().slice(0, 10);
  const weekday = jst.getUTCDay();
  const keys = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  // 休診にするのは明日の曜日（過去の日の枠は「過去の日」になるので、今日より後の日で確かめる）
  const closedIndex = (weekday + 1) % 7;
  const closedDate = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const hours = (await call("GET", "/v1/eye/clinic-config/clinicHours")).body;
  // 祝日の行も開けておく（週に祝日があっても休診の日は 1 日だけ）
  const days = { ...Object.fromEntries(keys.map((key, index) => [key, index === closedIndex ? [] : [{ from: "09:00", to: "11:30" }]])), holiday: [{ from: "09:00", to: "11:30" }] };
  const savedHours = await call("PUT", "/v1/eye/clinic-config/clinicHours", { expectedRevision: hours.revision, value: { slotMinutes: 15, days, note: "" } });
  assert.equal(savedHours.status, 200);
  await page.goto(`${baseUrl}/reception/schedule`);
  await page.getByRole("heading", { name: "予約状況", exact: true }).waitFor();
  const dayLabel = (iso) => `${Number(iso.slice(5, 7))}月${Number(iso.slice(8, 10))}日\\(.\\)`;
  await page.getByRole("button", { name: new RegExp(`^${dayLabel(today)} 9:15 予約\\d+件$`, "u") }).waitFor();
  assert.equal(await page.getByRole("img", { name: new RegExp(`^${dayLabel(today)} 11:30 休診$`, "u") }).count(), 1, "a slot after closing time cannot be booked");
  assert.equal(await page.locator(".bk-hour").filter({ hasText: /^8:00$/u }).count(), 0, "the grid starts at the clinic opening hour");
  await page.goto(`${baseUrl}/reception/schedule?date=${closedDate}`);
  await page.getByRole("img", { name: new RegExp(`^${dayLabel(closedDate)} 10:00 休診$`, "u") }).waitFor();
  assert.equal(await page.getByRole("img", { name: new RegExp(`^${dayLabel(closedDate)} 10:00 休診$`, "u") }).count(), 1, "a closed day cannot be booked");
  assert.equal(await page.locator(".bk-day-head.is-closed .bk-closed-tag").count(), 1);
  assert.equal(await page.locator(".bk-hours-unset").count(), 0, "no hint to set the hours once they are set");
  await page.goto(`${baseUrl}/reception/schedule?date=${today}`);
  // 受付の担当と分かってから枠を押す（それまでは枠を押しても予約登録を開かない）
  await page.getByText(/空いている枠を押すと/u).waitFor();
  await page.getByRole("button", { name: new RegExp(`^${dayLabel(today)} 9:15 予約\\d+件$`, "u") }).click();
  const booking = page.getByRole("dialog", { name: "予約登録" });
  assert.equal(await booking.getByRole("radio", { name: /^09:15 予約/u }).getAttribute("aria-checked"), "true");
  // 時刻は 15 分枠から選ぶ。閉院後の枠は印付きで、選ぶと注意が出る
  assert.equal(await booking.getByRole("radio", { name: /^09:45 予約/u }).count(), 1, "slots follow the 15 minute step");
  await booking.getByRole("radio", { name: /^11:30 予約0件・診療時間外$/u }).click();
  await booking.getByText(/診療時間外です/u).waitFor();
  await booking.getByRole("button", { name: "キャンセル" }).click();
  // 元に戻す（未設定なら 8〜18 時・30 分）
  await call("PUT", "/v1/eye/clinic-config/clinicHours", { expectedRevision: savedHours.body.revision, value: { slotMinutes: 30, days: Object.fromEntries(keys.map((key) => [key, []])), note: "" } });

  // 受付一覧: 1366×768 で既定の列は横にスクロールしない。生年月日は「表示する列」で出せる
  await page.evaluate(() => window.localStorage.removeItem("halunasu-eye-reception-columns"));
  await page.goto(`${baseUrl}/reception`);
  const table = page.getByRole("table", { name: "受付一覧" });
  await page.locator(".rc-row").first().waitFor();
  assert.equal(await table.locator("th.rc-col-birth").count(), 0, "the birth date column is hidden by default");
  const fits = await page.locator(".rc-table-wrap").evaluate((node) => ({ scroll: node.scrollWidth, client: node.clientWidth }));
  assert.ok(fits.scroll <= fits.client + 1, `the reception table fits at 1366x768: ${JSON.stringify(fits)}`);
  await page.getByRole("button", { name: "絞り込み", exact: true }).click();
  await page.getByRole("dialog", { name: "絞り込み" }).getByRole("checkbox", { name: "生年月日" }).check();
  await table.locator("th.rc-col-birth").waitFor();
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.localStorage.removeItem("halunasu-eye-reception-columns"));

  // 副作用薬は患者帯のアレルギーの隣に短く（どの画面でも見える）
  const found = (await call("POST", "/v1/eye/patients/search", { q: "試験" })).body.patients[0];
  const profile = (await call("GET", `/v1/eye/patients/${found.patientId}/profile`)).body.profile;
  const savedProfile = await call("PUT", `/v1/eye/patients/${found.patientId}/profile/sections`, { expectedRevision: profile.revision || 0, section: "adverseDrugs", value: [{ name: "ロキソプロフェン", reaction: "胃痛" }, { name: "アトロピン点眼", reaction: "" }, { name: "セフカペン", reaction: "発疹" }] });
  assert.equal(savedProfile.status, 200);
  await page.goto(`${baseUrl}/patients/${found.patientId}`);
  const badge = page.locator(".patient-banner .adverse-badge");
  await badge.waitFor();
  assert.equal((await badge.innerText()).trim(), "副作用薬: ロキソプロフェン、アトロピン点眼 ほか1");
  assert.match(await badge.getAttribute("title"), /ロキソプロフェン（胃痛）、アトロピン点眼、セフカペン（発疹）/u);
  const flags = await page.locator(".patient-banner-flags").boundingBox();
  const badgeBox = await badge.boundingBox();
  assert.ok(badgeBox.x + badgeBox.width <= flags.x + flags.width + 1, "the adverse drug badge stays inside the banner");

  assert.deepEqual(pageErrors, []);
  await context.close();
}

// ---- replicate-2（approval）: カルテの承認（指導医）と基準値の設定 ----
// 院長（管理者・医師）を承認者、医師を「承認が必要」にし、医師が確定したカルテを 承認待ち → 差し戻し → 直して確定 → 承認 と進める。
// 見出し・バー・版履歴・診察の「承認待ち」タブ・患者のカルテ一覧・会計の「未承認」・紙の「未承認」・設定の 2 項目・基準値の色分けを確かめる。
async function runApprovalFlow(browser) {
  const directorContext = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const doctorContext = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const director = await directorContext.newPage();
  const doctor = await doctorContext.newPage();
  const pageErrors = [];
  for (const page of [director, doctor]) page.on("pageerror", (error) => pageErrors.push(error.message));
  await loginWithRetry(director, "director");
  await loginWithRetry(doctor, "doctor");
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);

  // 設定（院長）: 承認を使う・医師ごとの印・眼圧の基準値の上限 20
  await director.goto(`${baseUrl}/settings#approval`);
  const approvalSection = director.getByRole("region", { name: "カルテの承認" });
  await approvalSection.waitFor();
  const enabled = approvalSection.locator("[data-approval-setting='enabled']");
  if (!(await enabled.isChecked())) {
    // 保存が終わってから印が付く（押した直後は変わらない）ので、click して知らせを待つ
    await enabled.click();
    await approvalSection.getByText("カルテの承認を使う設定にしました。").waitFor();
  }
  for (const name of [/院長.*を承認者にする/u, /^医師のカルテに承認を必要にする/u]) {
    const box = approvalSection.getByRole("checkbox", { name });
    await box.click();
    await director.waitForFunction((element) => element.checked && !element.disabled, await box.elementHandle());
  }
  const staff = await callApi(director, "GET", "/v1/eye/staff-profiles");
  assert.equal(staff.staff.find((item) => item.loginId === "director").approver, true);
  assert.equal(staff.staff.find((item) => item.loginId === "doctor").requiresApproval, true);
  await director.goto(`${baseUrl}/settings#ranges`);
  const ranges = director.getByRole("region", { name: "基準値（バイタル・検査）" });
  await ranges.locator("[data-range-row='exam.iop'] td.ranges-num").first().getByText("10〜21").waitFor();
  await ranges.getByRole("button", { name: "編集", exact: true }).click();
  await director.locator("[data-range-input='exam.iop.high']").fill("20");
  await director.getByRole("dialog", { name: "基準値の編集" }).getByRole("button", { name: "保存", exact: true }).click();
  await ranges.locator("[data-range-row='exam.iop'] td.ranges-changed").getByText("10〜20").waitFor();
  assert.match(await ranges.locator("[data-range-row='exam.cd']").innerText(), /0\.6 以下/u, "C/D has a default reference");

  // 医師: カルテを作り、眼圧 21（上限 20 を超える）を入れて確定 → 承認待ち
  await doctor.goto(`${baseUrl}/`);
  const { patient } = await callApi(doctor, "POST", "/v1/eye/patients", { displayName: "承認 試験", displayNameKana: "ショウニン シケン", birthDate: "1970-05-06", sex: "male", primaryPatientNumber: "AP001" });
  const created = await callApi(doctor, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: today, visitType: "revisit" });
  const encounterId = created.encounter.encounterId;
  await addExamRecord(doctor, encounterId, { iop: { od: { readings: [21, 21, 21], method: "nct" }, os: { readings: [15, 15, 15], method: "nct" } } });
  let current = await callApi(doctor, "GET", `/v1/eye/encounters/${encounterId}`);
  current = await callApi(doctor, "PATCH", `/v1/eye/encounters/${encounterId}`, { expectedRevision: current.encounter.revision, sections: { chiefComplaint: "眼圧の経過観察" } });
  const finalized = await callApi(doctor, "POST", `/v1/eye/encounters/${encounterId}/finalize`, { expectedRevision: current.encounter.revision });
  assert.equal(finalized.approval.status, "pending");

  await doctor.goto(`${baseUrl}/encounters/${encounterId}`);
  await doctor.locator("[data-approval-bar='pending']").waitFor();
  await doctor.locator(".chart-head .approval-tag[data-approval='pending']").waitFor();
  assert.equal(await doctor.locator("[data-approval-action='approve']").count(), 0, "the author cannot approve");
  await doctor.locator(".chart-guide").getByRole("button", { name: /^承認（要確認・承認待ち）/u }).waitFor();
  // 基準値: 医院の設定（上限 20）で 21 が「高い」
  await doctor.locator(".chart-left").getByRole("tab", { name: /^検査/u }).click();
  const iopRow = doctor.locator(".cl-matrix tbody tr", { hasText: "R 眼圧" });
  assert.equal((await iopRow.locator(".cl-matrix-ref").innerText()).trim(), "10〜20");
  assert.equal(await iopRow.locator(".cl-matrix-cell.is-high").count(), 1, "21 mmHg is above the clinic's 20");

  // 会計（止めない・未承認と出す）と紙
  await director.goto(`${baseUrl}/billing`);
  await director.getByText("承認 試験").first().waitFor();
  await director.locator("[data-approval='unapproved']").first().waitFor();
  await director.goto(`${baseUrl}/encounters/${encounterId}/print`);
  await director.locator(".cs-approval.is-unapproved").waitFor();
  await director.locator("[data-approval-note='print']").waitFor();

  // 承認者（院長）: 診察の「承認待ち」タブ → カルテ → 差し戻し（理由必須）
  await director.goto(`${baseUrl}/`);
  const approvalTab = director.getByRole("tab", { name: /^承認待ち/u });
  await approvalTab.waitFor({ timeout: 90_000 });
  await approvalTab.click();
  await director.getByRole("region", { name: "承認待ち" }).getByText("承認 試験").waitFor();
  await director.goto(`${baseUrl}/encounters/${encounterId}`);
  await director.locator("[data-approval-action='return']").click();
  const returnDialog = director.getByRole("dialog", { name: /を差し戻す$/u });
  await returnDialog.getByRole("button", { name: "差し戻す", exact: true }).click();
  await returnDialog.getByText("差し戻しの理由を入れてください。").waitFor();
  await returnDialog.getByLabel(/差し戻しの理由/u).fill("眼圧の測定方法と時刻を追記してください");
  await returnDialog.getByRole("button", { name: "差し戻す", exact: true }).click();
  await returnDialog.waitFor({ state: "detached" });
  await director.locator("[data-approval-bar='returned'] .approval-comment").getByText(/眼圧の測定方法と時刻/u).waitFor();

  // 医師: 理由が見える → 直して確定 → v2 が承認待ち
  await doctor.reload();
  await doctor.locator("[data-approval-bar='returned'] .approval-comment").getByText(/眼圧の測定方法と時刻/u).waitFor();
  current = await callApi(doctor, "GET", `/v1/eye/encounters/${encounterId}`);
  current = await callApi(doctor, "PATCH", `/v1/eye/encounters/${encounterId}`, { expectedRevision: current.encounter.revision, amendmentReason: "差し戻しの対応", sections: { plan: "NCT 10:30 測定。1か月後に再検" } });
  const refinalized = await callApi(doctor, "POST", `/v1/eye/encounters/${encounterId}/finalize`, { expectedRevision: current.encounter.revision });
  assert.equal(refinalized.approval.version, 2);

  // 承認者: 承認 → 承認済み。版履歴に版ごとの記録
  await director.reload();
  await director.locator("[data-approval-bar='pending']").waitFor();
  await director.locator("[data-approval-action='approve']").click();
  await director.locator("[data-approval-bar='approved']").waitFor();
  await director.getByText(/v2 を承認しました/u).waitFor();
  await chartMenuItem(director, /^版履歴/u);
  const versions = director.getByRole("dialog", { name: "版履歴" });
  await versions.locator(".approval-version.is-danger").first().waitFor();
  await versions.locator(".approval-version.is-ok").first().waitFor();

  // 患者のカルテ一覧に承認済みの札
  await director.goto(`${baseUrl}/patients/${patient.patientId}`);
  await director.locator(".v-status .approval-tag[data-approval='approved']").first().waitFor();
  const logs = await callApi(director, "GET", "/v1/eye/audit-logs?category=finalize");
  const types = (logs.auditLogs || []).map((item) => item.eventType);
  assert.ok(types.includes("eye.encounter_approved") && types.includes("eye.encounter_returned"), "approval events are audited");

  assert.deepEqual(pageErrors, []);
  await directorContext.close();
  await doctorContext.close();
}

// 要望 #40: 記載の型（医師ごと）と定型文の S・O・A・P。医師は自分の型だけを直し、新しいカルテの主訴・所見に入る
async function runChartTemplateFlow(browser) {
  const directorContext = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const doctorContext = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const director = await directorContext.newPage();
  const doctor = await doctorContext.newPage();
  const pageErrors = [];
  for (const page of [director, doctor]) page.on("pageerror", (error) => pageErrors.push(error.message));
  await loginWithRetry(director, "director");
  await loginWithRetry(doctor, "doctor");
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);

  // 管理者でない医師: 設定の「記載の型」に自分の行だけが出る。例（SOAP）から入れて保存
  await doctor.goto(`${baseUrl}/settings#chart-templates`);
  const section = doctor.getByRole("region", { name: "記載の型" });
  await section.getByText("自分の型だけを変えられます。").waitFor();
  assert.equal(await section.locator("tbody tr").count(), 1, "a doctor sees only their own template");
  await section.getByRole("button", { name: /の記載の型を編集$/u }).click();
  const dialog = doctor.getByRole("dialog", { name: /^記載の型/u });
  await dialog.getByRole("button", { name: "SOAP", exact: true }).click();
  assert.equal(await dialog.getByLabel("記載の型の文").inputValue(), "S)\nO)\nA)\nP)");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await section.getByText(/記載の型を保存しました/u).waitFor();
  assert.match(await section.locator(".chart-template-preview").innerText(), /^S\)\nO\)\nA\)\nP\)/u);

  // 管理者は全員の型が見える（院長・医師）
  await director.goto(`${baseUrl}/settings#chart-templates`);
  await director.getByRole("region", { name: "記載の型" }).locator("tbody tr").nth(1).waitFor();

  // 定型文（管理者）: 主訴・所見の S)・P) と方針の文。区分は設定で選べる
  await director.goto(`${baseUrl}/settings#phrases`);
  await director.getByRole("button", { name: "定型文を追加", exact: true }).click();
  const phrasePanel = director.getByRole("dialog", { name: "定型文の編集" });
  await phrasePanel.getByLabel("差し込む欄").selectOption("findingsText");
  await phrasePanel.getByLabel("S・O・A・P の区分").selectOption("S");
  await phrasePanel.getByLabel("本文").fill("S) 見え方の変化なし");
  await phrasePanel.getByRole("button", { name: "保存", exact: true }).click();
  await phrasePanel.getByText("保存しました").waitFor();
  await phrasePanel.getByRole("button", { name: "閉じる", exact: true }).click();
  await callApi(director, "POST", "/v1/eye/phrases", { target: "findingsText", text: "P) 点眼を続ける", soap: "P" });

  // 新しいカルテ: 主訴・所見に自分の型が入っている
  await doctor.goto(`${baseUrl}/`);
  const { patient } = await callApi(doctor, "POST", "/v1/eye/patients", { displayName: "型 試験", displayNameKana: "カタ シケン", birthDate: "1965-07-08", sex: "female", primaryPatientNumber: "TP001" });
  const created = await callApi(doctor, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: today, visitType: "initial" });
  assert.equal(created.encounter.content.findingsText, "S)\nO)\nA)\nP)");
  await doctor.goto(`${baseUrl}/encounters/${created.encounter.encounterId}`);
  const text = doctor.getByRole("textbox", { name: "主訴・所見", exact: true });
  await text.waitFor();
  assert.equal(await text.inputValue(), "S)\nO)\nA)\nP)");
  // 見出しの「型を入れる」で、もう一度入れられる（自由記載の外なら末尾）
  await doctor.locator(".chart-col-findings .col-tools").getByRole("button", { name: "型を入れる" }).click();
  assert.equal(await text.inputValue(), "S)\nO)\nA)\nP)\nS)\nO)\nA)\nP)");

  // 定型文は S・O・A・P・その他の見出しに分かれ、区分で絞り込める
  await doctor.getByRole("tab", { name: "定型文" }).click();
  const phraseList = doctor.locator(".phrase-list");
  await phraseList.locator(".order-group-title").first().waitFor();
  const headings = await phraseList.locator(".order-group-title").allInnerTexts();
  assert.deepEqual(headings.filter((item) => ["S 主観", "P 計画"].includes(item)), ["S 主観", "P 計画"], `phrases are grouped by SOAP: ${headings.join(",")}`);
  await phraseList.getByRole("group", { name: "定型文を S・O・A・P で絞り込む" }).getByRole("button", { name: /^S/u }).click();
  assert.deepEqual(await phraseList.locator(".order-group-title").allInnerTexts(), ["S 主観"]);
  await phraseList.locator("button.phrase-tile", { hasText: "見え方の変化なし" }).click();
  assert.match(await text.inputValue(), /S\) 見え方の変化なし$/u);

  // 型を使わない設定にすると、新しいカルテには入らない
  const { context: me } = await callApi(doctor, "GET", "/v1/eye/context");
  const own = (await callApi(doctor, "GET", "/v1/eye/chart-templates")).templates.find((item) => item.memberId === me.memberId);
  await callApi(doctor, "PUT", `/v1/eye/chart-templates/${own.memberId}`, { expectedRevision: own.revision, text: own.text, active: false });
  const { patient: other } = await callApi(doctor, "POST", "/v1/eye/patients", { displayName: "型 なし", displayNameKana: "カタ ナシ", birthDate: "1966-07-08", sex: "male", primaryPatientNumber: "TP002" });
  const plain = await callApi(doctor, "POST", "/v1/eye/encounters", { patientId: other.patientId, encounterDate: today, visitType: "initial" });
  assert.equal(plain.encounter.content.findingsText || "", "");

  assert.deepEqual(pageErrors, []);
  await directorContext.close();
  await doctorContext.close();
}

async function loginWithRetry(page, loginId) {
  await login(page, loginId);
  if (!(await page.locator(".eh-user-button, .eh-menu-button").first().waitFor({ timeout: 8000 }).then(() => true).catch(() => false))) {
    await page.waitForTimeout(31_000);
    await page.getByLabel("6桁コード").fill(currentLocalTotp());
    await page.getByRole("button", { name: "確認" }).click();
    await page.locator(".eh-user-button, .eh-menu-button").first().waitFor();
  }
}

async function callApi(page, method, path, body) {
  return page.evaluate(async ({ method, path, body }) => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
    const response = await fetch(`/api/eye${path}`, { method, credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: body ? JSON.stringify(body) : undefined });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${method} ${path} ${response.status} ${JSON.stringify(payload).slice(0, 200)}`);
    return payload;
  }, { method, path, body });
}

// 診察の録音 → 文字起こし → AIの下書き（2026-11）。eye-api が GET /voice-sessions に 200 を返すときだけ通す（偽のエンジンで動く）。
// 発振音の偽のマイクで録り、見出しのマイク → 同意 → 録音の窓（録音中・移動の確認・一時停止・Esc・再開）→ 完了 → 進み具合 → 窓の中の下書き → 取り込み、
// 2 回目は［中止］→ 破棄 を確かめる。
// 区切りの録音（2026-12）: 31 秒録ってから発振音を消し（無音）、話の切れ目で区切って送る → 区切りの文字起こし（話した内容の行数）→
// 録音中は下書きを頼まない → 完了（finish で下書きを 1 回）→ 欄の文を直して取り込む（PATCH の edits）。eye-api が区切りの録音に対応していなければ
// （セッションが segmented を返さない・区切りの文字起こしが 404）、録音を中止して飛ばす。
async function runVoiceFlow() {
  const browser = await launchBrowser(["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"]);
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, permissions: ["microphone"] });
    await context.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = "nextjs-portal{display:none!important}";
        document.head.appendChild(style);
      });
      // ヘッドレスの Chrome（158〜）は偽のマイクでも getUserMedia が返らないことがあるので、発振器の音をマイクの代わりにする
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = async () => {
          const audio = new AudioContext();
          const oscillator = audio.createOscillator();
          // 音量の部品で無音にできる（window.__voiceMute(true)。話の切れ目の代わり）
          const gain = audio.createGain();
          const destination = audio.createMediaStreamDestination();
          oscillator.connect(gain);
          gain.connect(destination);
          oscillator.start();
          window.__voiceMute = (muted) => { gain.gain.value = muted ? 0 : 1; };
          return destination.stream;
        };
      }
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const consoleLines = [];
    page.on("console", (message) => { if (message.type() !== "debug") consoleLines.push(`${message.type()}: ${message.text().slice(0, 200)}`); });
    page.on("request", (request) => { if (request.url().includes("voice")) consoleLines.push(`req ${request.method()} ${request.url().replace(/^.*\/api\/eye/u, "")}`); });
    await loginWithRetry(page, "doctor");
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const { patient } = await callApi(page, "POST", "/v1/eye/patients", { displayName: "音声 試験", displayNameKana: "オンセイ シケン", birthDate: "1950-04-05", sex: "female", primaryPatientNumber: "VC001" });
    const created = await callApi(page, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: today, visitType: "initial" });
    const encounterId = created.encounter.encounterId;
    const probe = await page.evaluate(async (path) => (await fetch(`/api/eye${path}`, { credentials: "include" })).status, `/v1/eye/encounters/${encounterId}/voice-sessions`);
    if (probe !== 200) {
      console.log(`Voice flow skipped (GET voice-sessions returned ${probe})`);
      await context.close();
      return;
    }
    await page.goto(`${baseUrl}/encounters/${encounterId}`);
    const head = page.locator(".chart-head");
    const panel = page.locator("#voice-panel");
    const sessionsPath = `/v1/eye/encounters/${encounterId}/voice-sessions`;
    // 初めての患者は同意を確かめてから録る
    await head.getByRole("button", { name: "診察を録音する" }).click();
    const consent = page.getByRole("alertdialog", { name: "録音の説明をして同意を得ましたか" });
    const createdSession = page.waitForResponse((response) => response.url().endsWith(`/encounters/${encounterId}/voice-sessions`) && response.request().method() === "POST", { timeout: 60_000 });
    await consent.getByRole("button", { name: "同意を得た" }).click();
    const recording = head.locator(".voice-chip.is-recording");
    // マイクの準備が時間切れになったら（負荷の高い端末で起きる）もう一度押す。同意は記録済みなので確認は出ない
    if (!(await recording.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false))) {
      await head.getByRole("button", { name: "診察を録音する" }).click();
      if (!(await recording.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false))) {
        const notices = await page.locator(".chart-toast, .chart-notice, .toast, [role=status], [role=alert]").allInnerTexts().catch(() => []);
        throw new Error(`recording did not start; chip="${await head.locator(".voice-chip").first().innerText().catch(() => "")}" notices=${JSON.stringify(notices)} console=${JSON.stringify(consoleLines.slice(-8))} errors=${JSON.stringify(pageErrors)}`);
      }
    }
    const startedAt = Date.now();
    // 録音の窓: 録音中・経過 / 20:00・波形・保存の状態。タブの見出しに「● 録音中」
    await panel.getByRole("heading", { name: "録音中" }).waitFor();
    // 区切りの録音に対応していない eye-api（segmented を返さない）なら、中止して飛ばす
    const segmented = (await (await createdSession).json().catch(() => ({})))?.session?.segmented === true;
    if (!segmented) {
      await panel.getByRole("button", { name: "中止", exact: true }).click();
      await page.getByRole("alertdialog", { name: "録音を中止して破棄しますか" }).getByRole("button", { name: "中止して破棄" }).click();
      await panel.waitFor({ state: "detached" });
      console.log("Voice flow skipped (the eye-api does not return segmented voice sessions yet)");
      await context.close();
      return;
    }
    assert.match(await panel.locator(".voice-rec-save").innerText(), /話の区切りで保存/u);
    // Do カルテ（既定はしない）。録音中に「する」へ切り替えると、完了の時点の値で下書きを作る
    const doGroup = panel.getByRole("radiogroup", { name: "Do カルテ" });
    assert.equal(await doGroup.getByRole("radio", { name: "しない" }).getAttribute("aria-checked"), "true", "Do chart defaults to off");
    await doGroup.getByRole("radio", { name: "する" }).click();
    assert.equal(await doGroup.getByRole("radio", { name: "する" }).getAttribute("aria-checked"), "true");
    await page.waitForTimeout(2500);
    assert.match(await panel.locator(".voice-rec-time").innerText(), /^00:0[1-9]\s*\/\s*20:00$/u, "the panel shows elapsed / 20:00");
    assert.match(await recording.innerText(), /00:0[1-9]/u, "the chip shows the elapsed time");
    assert.ok(await panel.locator(".voice-wave").isVisible(), "level waveform");
    assert.ok((await page.title()).startsWith("● 録音中 "), `title while recording: ${await page.title()}`);
    // 録音中に患者リストへ移ろうとすると、止めるか聞く（キャンセルでそのまま）
    await page.locator(".eh-tool-list").click();
    const leave = page.getByRole("alertdialog", { name: "録音中です。録音を止めて移動しますか？" });
    await leave.waitFor();
    await leave.getByRole("button", { name: "キャンセル" }).click();
    assert.equal(new URL(page.url()).pathname, `/encounters/${encounterId}`, "cancel keeps the chart open");
    await recording.waitFor();
    // 一時停止: 見出しのボタンとタブの見出しが「一時停止中」、経過は止まる
    await panel.getByRole("button", { name: "一時停止", exact: true }).click();
    await head.locator(".voice-chip.is-paused").waitFor();
    await panel.getByRole("heading", { name: "一時停止中" }).waitFor();
    assert.ok((await page.title()).startsWith("❚❚ 一時停止中 "), `title while paused: ${await page.title()}`);
    const frozen = await panel.locator(".voice-rec-time strong").innerText();
    await page.waitForTimeout(2500);
    assert.equal(await panel.locator(".voice-rec-time strong").innerText(), frozen, "elapsed time is frozen while paused");
    // Esc は窓をたたむだけ（録音は止めない）。見出しのボタンで開き直す
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    await head.locator(".voice-chip.is-paused").click();
    await panel.waitFor();
    await panel.getByRole("button", { name: "再開", exact: true }).click();
    await recording.waitFor();
    assert.ok((await page.title()).startsWith("● 録音中 "), "title is back to recording");
    // 区切り: 録った時間が 31 秒を超えるまで話し（発振音）、そこで黙る → 0.7 秒の無音で区切って送り、区切りを文字起こしする
    // 録音中は下書きを頼まない（finish で 1 回だけ）ので、下書きの要求を数えておく
    const draftRequests = [];
    page.on("request", (request) => { if (/\/voice-sessions\/[^/]+\/draft$/u.test(request.url()) && request.method() === "POST") draftRequests.push(request.url()); });
    await page.waitForFunction(() => {
      const [minutes, seconds] = (document.querySelector("#voice-panel .voice-rec-time strong")?.textContent || "0:0").split(":").map(Number);
      return minutes * 60 + seconds >= 31;
    }, null, { timeout: 60_000 });
    const transcribed = page.waitForResponse((response) => /\/segments\/0\/transcribe$/u.test(response.url()), { timeout: 30_000 });
    await page.evaluate(() => window.__voiceMute?.(true));
    const segmentResponse = await transcribed;
    if (segmentResponse.status() === 404 || segmentResponse.status() === 405) {
      await page.evaluate(() => window.__voiceMute?.(false));
      await panel.getByRole("button", { name: "中止", exact: true }).click();
      await page.getByRole("alertdialog", { name: "録音を中止して破棄しますか" }).getByRole("button", { name: "中止して破棄" }).click();
      await panel.waitFor({ state: "detached" });
      console.log(`Voice flow skipped (segment transcribe returned ${segmentResponse.status()})`);
      await context.close();
      return;
    }
    assert.equal(segmentResponse.status(), 200, `segment transcribe ${segmentResponse.status()}`);
    const segmentBody = segmentResponse.request().postDataJSON();
    assert.ok(segmentBody?.context?.fields, "the chart context goes with the segment transcription");
    assert.ok(!JSON.stringify(segmentBody.context).includes("音声 試験"), "no patient name in the context");
    await panel.locator(".voice-rec-lines").filter({ hasText: /話した内容（\d+行）/u }).waitFor({ timeout: 15_000 });
    // 黙ったまま（話の間が長くても）録音中は下書きを頼まない
    await page.waitForTimeout(2500);
    assert.deepEqual(draftRequests, [], "no draft is requested while recording");
    await page.evaluate(() => window.__voiceMute?.(false));
    await page.waitForTimeout(1200);
    // 完了 → 進み具合（✓録音 → ●文字起こし → ○下書き）→ 窓の中に下書き。進み具合が見えるよう finish の応答を少し遅らせる
    await page.route("**/voice-sessions/*/finish", async (route) => { await new Promise((resolve) => setTimeout(resolve, 2500)); await route.continue(); });
    const finishedAt = Date.now();
    await panel.getByRole("button", { name: "完了", exact: true }).click();
    const steps = panel.locator(".voice-steps");
    await steps.waitFor();
    assert.match(await steps.innerText(), /録音[\s\S]*文字起こし[\s\S]*下書き/u);
    assert.match(await steps.locator("li.is-done").first().innerText(), /録音/u, "recording is done");
    assert.match(await panel.innerText(), /このまま診察を続けられます/u);
    assert.ok(!(await page.title()).includes("録音中") && !(await page.title()).includes("一時停止中"), `title restored after 完了: ${await page.title()}`);
    await panel.getByRole("heading", { name: "AIの下書き", exact: true }).waitFor({ timeout: 90_000 });
    await page.unroute("**/voice-sessions/*/finish");
    const before = (await callApi(page, "GET", sessionsPath)).sessions[0];
    assert.equal(before.status, "ready");
    assert.equal(before.encounterId, encounterId);
    assert.equal(before.doChart, true, "the Do chart choice reaches the session");
    assert.match(await panel.locator(".voice-do-made").innerText(), /Do カルテとして作成/u);
    // 下書きはサーバーの finish が 1 回だけ作る（画面は /draft を呼ばない）
    assert.deepEqual(draftRequests, [], "the web never calls /draft; finish makes the draft once");
    assert.equal(before.draftRevision, 1, "one draft, made by finish");
    // 一時停止の時間（2.5 秒以上）は録音の長さに入れない
    assert.ok(before.durationSec <= Math.round((finishedAt - startedAt) / 1000) - 2, `durationSec ${before.durationSec} excludes the pause (wall ${Math.round((finishedAt - startedAt) / 1000)}s)`);
    await head.getByRole("button", { name: "AIの下書き", exact: true }).waitFor();
    await panel.locator(".voice-patient").filter({ hasText: "音声 試験" }).waitFor();
    const fields = panel.locator(".voice-field");
    assert.ok(await fields.count() > 0, "the fake engine returns at least one draft field");
    // 話者の役割を変えると保存される（話した人の一覧は「文字起こし」を開いた中。出てきた順に 声A・声B…）
    const transcriptToggle = panel.locator(".voice-transcript > summary");
    if (await transcriptToggle.count()) await transcriptToggle.click();
    const roleSelect = panel.getByLabel("声Aの役割");
    if (await roleSelect.count()) {
      await roleSelect.selectOption("doctor");
      await page.waitForFunction(async (path) => {
        const response = await fetch(`/api/eye${path}`, { credentials: "include" });
        return Object.values((await response.json()).sessions?.[0]?.speakerRoles || {}).includes("doctor");
      }, sessionsPath);
    }
    // 1 欄だけ直して取り込む（取り込むのは直した文。PATCH に edits を添える）→ 取り込み済み
    // （欄が 1 つだけなら、そのまま取り込み済みで閉じる）。残りは［すべて取り込む］
    const fieldCount = await panel.getByRole("button", { name: /を取り込む$/u }).count();
    assert.ok(fieldCount > 0, "at least one importable field");
    // 取り込むと［取り込む］が消えるので、欄は並びの位置で指す
    const firstIndex = await fields.evaluateAll((sections) => sections.findIndex((section) => [...section.querySelectorAll("button")].some((button) => /を取り込む$/u.test(button.getAttribute("aria-label") || ""))));
    const firstField = fields.nth(firstIndex);
    const editor = firstField.locator("textarea.voice-edit");
    assert.equal(await editor.count(), 1, "each draft field is an editable textarea");
    const edited = `${await editor.inputValue()} 追記`;
    await editor.fill(edited);
    await firstField.getByText("（直しました）").waitFor();
    const importPatch = page.waitForRequest((request) => request.method() === "PATCH" && /\/voice-sessions\/[^/]+$/u.test(request.url()) && request.postDataJSON()?.status === "imported");
    await firstField.getByRole("button", { name: /を取り込む$/u }).click();
    const importBody = (await importPatch).postDataJSON();
    assert.ok(Object.values(importBody.edits || {}).includes(edited), `the edited text is sent with the import: ${JSON.stringify(importBody)}`);
    if (fieldCount > 1) {
      await firstField.getByText("取り込み済み").waitFor();
      assert.ok((await firstField.innerText()).includes("追記"), "the imported field shows the edited text");
      await panel.getByRole("button", { name: "すべて取り込む" }).click();
    }
    await panel.waitFor({ state: "detached" });
    const after = (await callApi(page, "GET", sessionsPath)).sessions[0];
    assert.equal(after.status, "imported");
    assert.equal(after.importedFields.length, fieldCount, "all fields imported");
    const findingsText = typeof before.draft?.findings === "string" ? before.draft.findings : before.draft?.findings?.add || "";
    if (findingsText.trim()) {
      assert.ok((await page.getByRole("textbox", { name: "主訴・所見", exact: true }).inputValue()).includes(findingsText.trim()), "findings go to the free text");
    }
    // 取り込んだら見出しはマイクに戻る。2 回目は同意を聞かない。録って［中止］→ 確認 → 破棄（文字起こしはしない）
    await head.getByRole("button", { name: "診察を録音する" }).click();
    await recording.waitFor();
    assert.equal(await consent.count(), 0, "consent is asked only once per patient");
    await page.waitForTimeout(1500);
    await panel.getByRole("button", { name: "中止", exact: true }).click();
    const cancelAsk = page.getByRole("alertdialog", { name: "録音を中止して破棄しますか" });
    await cancelAsk.getByRole("button", { name: "中止して破棄" }).click();
    await panel.waitFor({ state: "detached" });
    await head.getByRole("button", { name: "診察を録音する" }).waitFor();
    const cancelled = (await callApi(page, "GET", sessionsPath)).sessions[0];
    assert.equal(cancelled.status, "discarded");
    assert.ok(cancelled.audioDeletedAt, "the uploaded audio is deleted");
    assert.equal(cancelled.transcript?.length || 0, 0, "a cancelled recording is not transcribed");
    assert.ok(!(await page.title()).includes("録音中"), "title restored after 中止");
    assert.deepEqual(pageErrors, []);
    await context.close();
    console.log("Voice flow passed (panel: record, pause, resume, silence cut, segment transcribe, no draft while recording, finish, steps, draft, edit, import, cancel)");
  } finally {
    await browser.close().catch(() => null);
  }
}
