// UI 監査。デモデータ入りのローカル環境（メモリストア）と Next 開発サーバーを起動し、
// 画面と状態（ダイアログ・メニュー・タブ・引き出し）を画面幅ごとに撮影して、文字サイズ・コントラスト・タップ領域・横あふれと、
// レスポンシブの不具合（画面外へのはみ出し・切れ・スクロールできない枠・隠れた操作・小さいタップ領域/文字・文字の重なり）を計測する。
// 状態の一覧は下の STATES（名前 → 開く URL と、開いた後の操作）。-dark で終わる名前は暗室表示。
//
//   node scripts/ui-audit.mjs [--out DIR] [--pages editor,reception] [--viewports 1440x900,390x844 | responsive]
//                             [--concurrency 4] [--no-full] [--dark-viewports 1366x768,390x844]
//   --pages は名前（"editor" は editor と editor-dark）。前方一致は後ろに "*"（"editor*" で editor-* すべて）。
//   --viewports responsive は 12 の画面幅（PC 4・タブレット 4・スマホ 3・スマホ横 1）。768〜1024 の縦長はタッチ、
//   スマホはタッチ + モバイルの表示（isMobile）で開く。--dark-viewports を付けると -dark の状態はその幅だけで撮る。
//   出力: DIR/<状態>-<幅>x<高さ>.png（--no-full でなければ -full.png も）、metrics.json、responsive.json（要素ごとの指摘）、responsive-summary.txt
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = resolve(root, "../..");
const { LOCAL_ORGANIZATION_CODE, LOCAL_PASSWORD, currentLocalTotp, startLocalEyeStack } = await import(resolve(repositoryRoot, "scripts/dev_eye_stack.mjs"));
const metricsScript = readFileSync(join(root, "scripts/ui-audit-metrics.js"), "utf8");

const args = parseArgs(process.argv.slice(2));
const outDir = resolve(args.get("out") || join(tmpdir(), "eye-ui-audit"));
const pageFilters = args.get("pages") ? args.get("pages").split(",").filter(Boolean) : null;
const matchesFilter = (name) => !pageFilters || pageFilters.some((filter) => (filter.endsWith("*") ? name.startsWith(filter.slice(0, -1)) : name === filter || name.replace(/-dark$/u, "") === filter));
const wants = (prefix) => !pageFilters || Object.keys(STATES).some((name) => name.startsWith(prefix) && matchesFilter(name));
const RESPONSIVE_VIEWPORTS = [
  [1920, 1080], [1440, 900], [1366, 768], [1280, 800], [1024, 768],
  [1024, 1366], [820, 1180], [768, 1024],
  [430, 932], [390, 844], [360, 740], [844, 390]
];
const parseViewports = (value) => (value === "responsive" ? RESPONSIVE_VIEWPORTS : value.split(",").map((item) => item.split("x").map(Number)));
// --viewports 1713x900,1440x900 で画面幅を指定できる（既定は下の 5 つ）
const VIEWPORTS = args.get("viewports") ? parseViewports(args.get("viewports")) : [[1440, 900], [1280, 800], [1024, 768], [768, 1024], [390, 844]];
const DARK_VIEWPORTS = args.get("dark-viewports") ? parseViewports(args.get("dark-viewports")) : null;
const CONCURRENCY = Math.max(1, Number(args.get("concurrency") || 1));
const FULL = !args.has("no-full");
mkdirSync(outDir, { recursive: true });

// 端末の種類: 768〜1024 の縦長の画面（iPad など）はタッチ、スマホ（短い辺が 500 未満）はタッチ + モバイル表示
const deviceOf = (width, height) => {
  const phone = Math.min(width, height) < 500;
  const tablet = !phone && width <= 1024 && height > width;
  return { hasTouch: phone || tablet, isMobile: phone };
};

// ---- 状態の一覧: 名前 → { path（prepare が返す場所の名前）, run(page, view) } ----
// view = { width, height, touch, ids }。run の中で失敗しても、その時点の画面を撮って setupError に残す。
const editorPath = "editor";
const finalizedPath = "finalized";
const openUserMenu = (page, view) => page.locator(view.width < 768 ? ".eh-menu-button" : ".eh-user-button").click();
// カルテの左「患者の情報」は 768px 未満で引き出し、右「オーダー」は 1280px 未満で引き出し
const openLeftPane = async (page, view) => { if (view.width < 768) await page.locator(".encounter-actions").getByRole("button", { name: "患者の情報", exact: true }).click(); };
const openRightPane = async (page, view) => { if (view.width < 1280) await page.locator(".encounter-actions").getByRole("button", { name: "オーダー", exact: true }).click(); };
// 受付の状態の札に「過去の日」の印を付ける（会計待・診察中 → 未会計、予約済 → 未来院。components/reception-dialogs.js と同じ形）
const markPastOpen = async (page) => {
  await page.locator(".rc-status").first().waitFor();
  await page.evaluate(() => {
    const plan = [["checkout", "未会計"], ["in_consult", "未会計"], ["booked", "未来院"]];
    const buttons = [...document.querySelectorAll("button.rc-status")];
    plan.forEach(([status, label], index) => {
      const button = buttons[index];
      if (!button) return;
      button.className = `rc-status is-${status} is-past-open`;
      button.firstChild.textContent = label;
    });
  });
};
// カルテ上の「…」（その他の操作）から項目を選ぶ（版履歴・定期登録・セット登録はここ）
const chartMenuItem = async (page, name) => {
  await page.locator(".actionbar-more > summary").click();
  await page.locator(".actionbar-more > .more-menu-list").getByRole("button", { name }).click();
};
const leftTab = (label) => ({ path: editorPath, run: async (page, view) => { await openLeftPane(page, view); await page.locator(".chart-left").getByRole("tab", { name: new RegExp(`^${label}`, "u") }).click(); } });
const rightCategory = (label, query = "") => ({
  path: editorPath,
  run: async (page, view) => {
    await openRightPane(page, view);
    await page.locator(".chart-right").getByRole("tab", { name: label, exact: true }).click();
    if (query) { await page.getByLabel("オーダーを検索").fill(query); await page.waitForTimeout(900); }
  }
});
const examTab = (label) => ({ path: "exam", run: async (page) => { await page.getByRole("tab", { name: label, exact: true }).click(); await page.waitForTimeout(300); } });
const printMedia = (path) => ({ path, run: async (page) => { await page.emulateMedia({ media: "print" }); await page.waitForTimeout(300); } });
const settingsRow = (path, index = 0) => ({ path, run: async (page) => { await page.locator(".master-row-open").nth(index).click(); await page.waitForTimeout(400); } });
const settingsButton = (path, name) => ({ path, run: async (page) => { await page.getByRole("button", { name, exact: true }).click(); await page.waitForTimeout(400); } });
const firstRp = (page) => page.locator(".rp-block, [aria-label^='処方 Rp']").first();
// 確認が済んだ Rp は 1 行で出る（UX 3 の 122）。入力欄を撮るときは押して開く
const openRp = async (page) => {
  const rp = firstRp(page);
  await rp.scrollIntoViewIfNeeded();
  if (await rp.locator(".rp-compact").count()) await rp.locator(".rp-compact").click();
  return rp;
};

// 診察の録音（components/voice-chip.js）の撮影用。音声の API はローカルの eye-api に無いことがあるので、ブラウザの中で答えを差し替える。
// マイクは発振音の偽物にする（撮影のブラウザは偽のマイクの起動オプションを付けていない）。
const VOICE_SESSION = {
  sessionId: "vs-audit", status: "ready", encounterId: "", patientId: "", mimeType: "audio/webm;codecs=opus", chunkCount: 3, durationSec: 312,
  transcript: [
    { i: 1, speaker: "1", text: "今日はどうされましたか。" },
    { i: 2, speaker: "2", text: "右目がかすんで、夜に見えにくいです。左は変わりません。" },
    { i: 3, speaker: "1", text: "右眼の視力は0.6、左は1.2ですね。眼圧は右15、左14です。" },
    { i: 4, speaker: "1", text: "前房は清明、右の水晶体に混濁があります。充血はありません。" },
    { i: 5, speaker: "3", text: "手術はいつ頃になりますか。" },
    { i: 6, speaker: "1", text: "白内障の手術について説明しました。点眼は1日4回で続けて、4週後にまた来てください。" }
  ],
  speakerRoles: { 1: "doctor", 2: "patient" },
  // 下書きは欄ごとに「足す文」（add）・要確認（conflicts）・変更なし（unchanged）・根拠（2026-12 の形）。
  // 所見の数値は検査の値と照合して警告が出る（撮影のカルテの検査値と違う・無い）
  draft: {
    chiefComplaint: { add: "右眼のかすみ、夜間の見えにくさ", conflicts: [], unchanged: false, evidence: [2] },
    history: { add: "", conflicts: [], unchanged: true, evidence: [] },
    findings: { add: "視力 右0.6 左1.2、眼圧 右15 左14 mmHg。前房清明、右水晶体混濁あり。", conflicts: [{ text: "充血なし", reason: "メモは「右眼充血」" }], unchanged: false, evidence: [3, 4] },
    assessment: { add: "", conflicts: [], unchanged: true, evidence: [] },
    plan: { add: "点眼1日4回継続", conflicts: [], unchanged: false, evidence: [6] },
    counselling: { add: "白内障手術について説明", conflicts: [], unchanged: false, evidence: [5, 6] },
    nextVisit: { add: "4週後", conflicts: [], unchanged: false, evidence: [6] }
  },
  draftRevision: 3,
  draftBasedOn: 6,
  segmented: true,
  doctorEdits: {},
  importedFields: [],
  error: null
};
// 医師が方針を直したあとに新しい下書きが来た（PATCH の答えが新しい版）。「新しい内容があります［反映］」の撮影用
const VOICE_REFRESHED_PLAN = { add: "点眼1日4回継続。左眼も同じ点眼を開始", conflicts: [], unchanged: false, evidence: [6] };
const voiceMock = async (page, { status = "ready", consent = true, open = false, silent = false, refreshOnPatch = false } = {}) => {
  const encounterId = new URL(page.url()).pathname.split("/").at(-1);
  let session = status ? { ...VOICE_SESSION, encounterId, status, ...(status === "failed" ? { draft: null, transcript: [], error: { code: "transcribe_failed" } } : {}), ...(status === "transcribing" || status === "drafting" ? { draft: null } : {}) } : null;
  const json = (route, body, statusCode = 200) => route.fulfill({ status: statusCode, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/eye/v1/eye/encounters/*/voice-sessions", (route) => (route.request().method() === "POST"
    ? json(route, { session: { ...VOICE_SESSION, encounterId, status: "recording", draft: null, transcript: [] } }, 201)
    : json(route, { sessions: session ? [session] : [] })));
  await page.route("**/api/eye/v1/eye/patients/*/voice-consent", (route) => json(route, { consent: consent || route.request().method() === "PUT" ? { consentedAt: "2026-11-29T09:00:00.000Z", method: "verbal", withdrawnAt: null } : null }));
  // 区切りの文字起こし（録音中）と、直した文の保存（PATCH の edits）。録音中に下書きは頼まない（finish で 1 回）
  await page.route("**/api/eye/v1/eye/voice-sessions/**", (route) => {
    const url = route.request().url();
    const body = route.request().postDataJSON?.() || {};
    if (/\/segments\/\d+\/transcribe$/u.test(url)) return json(route, { lines: VOICE_SESSION.transcript.slice(0, 2).map((line) => ({ ...line, segment: 0 })), session: { ...VOICE_SESSION, encounterId, status: "recording", draft: null } });
    if (route.request().method() === "PATCH" && body.edits && session) {
      const doctorEdits = { ...(session.doctorEdits || {}) };
      for (const [key, text] of Object.entries(body.edits)) doctorEdits[key] = { text, editedAt: "2026-12-07T10:00:00.000Z" };
      session = { ...session, doctorEdits, ...(refreshOnPatch ? { draftRevision: 4, draft: { ...session.draft, plan: VOICE_REFRESHED_PLAN } } : {}) };
    }
    return json(route, { session: session || VOICE_SESSION });
  });
  // silent: 音の無いマイク（無音の警告の撮影用）
  await page.addInitScript((quiet) => {
    if (!navigator.mediaDevices) return;
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      const destination = context.createMediaStreamDestination();
      if (!quiet) {
        const oscillator = context.createOscillator();
        oscillator.connect(destination);
        oscillator.start();
      }
      return destination.stream;
    };
  }, silent);
  await page.reload({ waitUntil: "networkidle", timeout: 60_000 }).catch(() => null);
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
  await page.locator(".chart-head .voice-chip").waitFor();
  // 読み込み直しでスクロールの位置が戻るので、見出しを画面に入れる（スマホは画面全体がスクロールする）
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator(".chart-head .voice-chip").scrollIntoViewIfNeeded();
  if (open) {
    await page.locator(".chart-head .voice-chip").first().click();
    await page.locator("#voice-panel").waitFor();
  }
};
// 録音を始める（録音の窓が開く）。silent は音の無いマイクで 10 秒待ち、無音の警告を出す
const voiceRecording = async (page, { silent = false } = {}) => {
  await voiceMock(page, { status: null, silent });
  await page.locator(".chart-head").getByRole("button", { name: "診察を録音する" }).click();
  await page.locator(".chart-head .voice-chip.is-recording").waitFor();
  await page.locator(".chart-head .voice-chip").scrollIntoViewIfNeeded();
  await page.locator("#voice-panel").waitFor();
  if (silent) await page.locator("#voice-panel .voice-silence").waitFor({ timeout: 20_000 });
  else await page.waitForTimeout(3200);
};

const STATES = {
  // ログイン
  login: { path: "login", noAuth: true },
  "login-totp": {
    path: "login",
    noAuth: true,
    run: async (page) => {
      await page.getByLabel("病院コード").fill(LOCAL_ORGANIZATION_CODE);
      await page.getByLabel("個人ID").fill("director");
      await page.getByLabel("ログイン用パスワード", { exact: true }).fill(LOCAL_PASSWORD);
      await page.getByRole("button", { name: "ログイン", exact: true }).click();
      await page.getByLabel("6桁コード").waitFor();
    }
  },
  // ヘッダー（受付・カルテ・メニュー・ヘルプ）とパスワード変更
  header: { path: "reception" },
  "header-editor": { path: editorPath },
  "header-menu": { path: "reception", run: openUserMenu },
  menu: { path: "reception", run: openUserMenu },
  "header-help": {
    path: "reception",
    run: async (page, view) => {
      if (view.width < 768) await page.locator(".eh-menu-button").click();
      await page.getByRole("button", { name: "ショートカット・ヘルプ" }).first().click();
      await page.getByRole("dialog", { name: "ショートカット" }).waitFor();
    }
  },
  "header-dark": { path: "reception" },
  password: { path: "reception", run: async (page, view) => openPassword(page, view) },
  "password-dark": { path: "reception", run: async (page, view) => openPassword(page, view) },
  "password-error": {
    path: "reception",
    run: async (page, view) => {
      const dialog = await openPassword(page, view);
      await dialog.getByLabel("現在のパスワード", { exact: true }).fill("wrong-password-2026");
      await dialog.getByLabel("新しいパスワード", { exact: true }).fill("audit-new-password-2026");
      await dialog.getByLabel("新しいパスワード（確認）", { exact: true }).fill("audit-new-password-2026");
      await dialog.getByRole("button", { name: "変更する" }).click();
      await dialog.getByRole("alert").first().waitFor();
    }
  },
  "password-empty": {
    path: "reception",
    run: async (page, view) => {
      const dialog = await openPassword(page, view);
      await dialog.getByRole("button", { name: "変更する" }).click();
      await page.waitForTimeout(300);
    }
  },

  // 受付・予約・検索・登録
  reception: { path: "reception" },
  "reception-dark": { path: "reception" },
  "reception-filter": { path: "reception", run: async (page) => page.getByRole("button", { name: "絞り込み", exact: true }).click() },
  "reception-booking": { path: "reception", run: async (page) => openRowBooking(page) },
  "reception-booking-calendar": { path: "reception", run: async (page) => { const dialog = await openRowBooking(page); await dialog.getByRole("button", { name: "予約状況" }).click(); } },
  "reception-booking-calendar-dark": { path: "reception", run: async (page) => { const dialog = await openRowBooking(page); await dialog.getByRole("button", { name: "予約状況" }).click(); } },
  "reception-add-booking": { path: "reception", run: async (page) => { await page.getByRole("button", { name: "予約を追加", exact: true }).click(); await page.getByRole("dialog").first().waitFor(); } },
  "reception-walkin": { path: "reception", run: async (page) => { await page.getByRole("button", { name: "当日受付", exact: true }).click(); await page.getByRole("dialog", { name: "当日受付" }).waitFor(); } },
  "reception-rowmenu": { path: "reception", run: async (page) => { await page.locator(".rc-row summary[aria-label$='のその他の操作']").first().click(); } },
  "reception-memo": { path: "reception", run: async (page) => { await page.locator(".rc-row").getByRole("button", { name: /の受付メモ/u }).first().click(); await page.getByRole("dialog").first().waitFor(); } },
  "reception-search": { path: "reception", run: async (page) => { await page.getByRole("button", { name: "患者検索（/）" }).click(); await page.waitForTimeout(800); } },
  "reception-search-results": {
    path: "reception",
    run: async (page) => {
      await page.getByRole("button", { name: "患者検索（/）" }).click();
      await page.getByRole("dialog", { name: "患者検索" }).getByLabel("検索する語").fill("模");
      await page.waitForTimeout(900);
    }
  },
  "reception-register": {
    path: "reception",
    run: async (page) => {
      await page.getByRole("button", { name: "患者検索（/）" }).click();
      await page.waitForTimeout(800);
      await page.getByRole("button", { name: "新規患者登録" }).click();
    }
  },
  "reception-schedule": { path: "schedule" },
  "reception-schedule-dark": { path: "schedule" },
  // ---- replicate-2（受付）: 比較 PNG 01〜11 と「対応する画面がない機能」の撮影 ----
  "reception-places": { path: "reception", run: async (page) => { await page.locator(".rc-place-tab").nth(1).click(); } },
  "reception-status-menu": { path: "reception", run: async (page) => { await page.locator(".rc-row button.rc-status:not(:disabled)").first().click(); await page.getByRole("menu").first().waitFor(); } },
  "reception-status-menu-dark": { path: "reception", run: async (page) => { await page.locator(".rc-row button.rc-status:not(:disabled)").first().click(); await page.getByRole("menu").first().waitFor(); } },
  "reception-cancel": { path: "reception", run: async (page) => { await page.locator(".rc-row button.rc-status:not(:disabled)").first().click(); await page.getByRole("menuitemradio", { name: "受付取消" }).first().click(); await page.getByRole("alertdialog").waitFor(); } },
  "reception-memo-labels": { path: "reception", run: async (page) => { await page.locator(".rc-row").getByRole("button", { name: /の受付メモ/u }).first().click(); await page.getByRole("button", { name: "ラベルを追加" }).click(); } },
  "reception-patient-memo": { path: "reception", run: async (page) => { await openRowMenuItem(page, "患者メモ"); await page.getByRole("dialog").first().waitFor(); } },
  "reception-marks": { path: "reception", run: async (page) => { await openRowMenuItem(page, "患者マーク"); await page.getByRole("dialog", { name: /患者マーク/u }).waitFor(); } },
  "reception-history": { path: "reception", run: async (page) => { await page.locator(".rc-row summary[aria-label$='のその他の操作']").first().click(); await page.getByRole("menuitem", { name: "受付編集履歴", exact: true }).first().click(); await page.getByRole("dialog").first().waitFor(); await page.waitForTimeout(500); } },
  "reception-day-history": { path: "reception", run: async (page) => { await page.getByRole("button", { name: "編集履歴", exact: true }).click(); await page.getByRole("dialog").first().waitFor(); } },
  "reception-search-options": {
    path: "reception",
    run: async (page) => {
      await page.getByRole("button", { name: "患者検索（/）" }).click();
      await page.getByRole("dialog", { name: "患者検索" }).getByRole("button", { name: "検索オプション" }).click();
    }
  },
  "reception-search-options-applied": {
    path: "reception",
    run: async (page) => {
      await page.getByRole("button", { name: "患者検索（/）" }).click();
      const dialog = page.getByRole("dialog", { name: "患者検索" });
      await dialog.getByRole("button", { name: "検索オプション" }).click();
      await dialog.getByRole("button", { name: "今月" }).click();
      await dialog.getByRole("button", { name: "検索", exact: true }).click();
      await page.waitForTimeout(900);
    }
  },
  "reception-print-booking": { path: "receptionPrintBooking" },
  "reception-print-visit": { path: "receptionPrintVisit" },
  "reception-display": { path: "receptionDisplay" },
  "reception-display-dark": { path: "receptionDisplay" },
  // 診察（/）
  home: { path: "home" },
  "home-dark": { path: "home" },
  "home-summary": {
    path: "home",
    run: async (page) => {
      await page.getByRole("tab", { name: /^すべて/u }).click().catch(() => null);
      await page.locator(".consult-row").first().click();
      await page.waitForTimeout(1200);
    }
  },
  // ==== replicate-2 eye: 概要の右の縦のランチャー（1280px 以上。狭い幅では概要の見出しの操作のまま） ====
  "home-launcher": {
    path: "home",
    run: async (page) => {
      await page.getByRole("tab", { name: /^すべて/u }).click().catch(() => null);
      await page.locator(".consult-row").first().click();
      await page.waitForTimeout(1200);
    }
  },
  "home-tasks": { path: "home", run: async (page) => { await page.getByRole("tab", { name: /^未確定カルテ/u }).click(); await page.waitForTimeout(500); } },
  "home-all": { path: "home", run: async (page) => { await page.getByRole("tab", { name: /^すべて/u }).click(); await page.waitForTimeout(500); } },
  search: {
    path: "home",
    run: async (page) => {
      await page.getByRole("button", { name: "患者検索（/）" }).click();
      await page.getByRole("dialog", { name: "患者検索" }).getByLabel("検索する語").fill("模");
      await page.waitForTimeout(800);
    }
  },
  register: {
    path: "home",
    run: async (page) => {
      await page.getByRole("button", { name: "患者検索（/）" }).click();
      await page.getByRole("dialog", { name: "患者検索" }).getByLabel("検索する語").fill("もぎ");
      await page.waitForTimeout(800);
      await page.getByRole("dialog", { name: "患者検索" }).getByRole("button", { name: "新規患者登録" }).click();
      await page.waitForTimeout(800);
    }
  },

  // カルテ編集
  editor: { path: editorPath },
  "editor-dark": { path: editorPath },
  "editor-tab-info": leftTab("患者情報"),
  "editor-tab-exam": leftTab("検査結果"),
  // 視力のグラフ（0.01〜2.0 の対数軸）: 矯正視力の行をグラフに出す
  "editor-tab-exam-va": {
    path: editorPath,
    run: async (page, view) => {
      await leftTab("検査結果").run(page, view);
      for (const box of await page.locator(".chart-left").getByRole("checkbox", { name: /視力をグラフに出す/u }).all()) await box.check();
      await page.locator(".chart-left .cl-graph").last().scrollIntoViewIfNeeded();
    }
  },
  "editor-tab-historylist": leftTab("診療履歴"),
  "editor-tab-drugs": leftTab("薬歴"),
  "editor-tab-files": leftTab("ファイル"),
  "editor-history": leftTab("病名"),
  "editor-dx-add": {
    path: editorPath,
    run: async (page, view) => {
      await openLeftPane(page, view);
      await page.getByRole("tab", { name: "病名" }).click();
      await page.getByRole("button", { name: "病名を追加" }).click();
      const dialog = page.getByRole("dialog", { name: "傷病名新規登録" });
      await dialog.getByLabel("傷病名を検索").fill("緑内障");
      await page.waitForTimeout(900);
    }
  },
  "editor-dx-edit": {
    path: editorPath,
    run: async (page, view) => {
      await openLeftPane(page, view);
      await page.getByRole("tab", { name: "病名" }).click();
      await page.locator(".dx-table").getByRole("button", { name: /を編集$/u }).first().click();
      await page.getByRole("dialog").first().waitFor();
      await page.locator(".dx-modifier-candidates li").first().waitFor().catch(() => null);
    }
  },
  "editor-set-panel": rightCategory("セット"),
  "editor-side": rightCategory("投薬", "ラタノ"),
  "editor-order-exam": rightCategory("検査"),
  "editor-order-optical": rightCategory("眼鏡・CL"),
  "editor-order-phrase": rightCategory("定型文"),
  "editor-order-all": rightCategory("すべて", "眼"),
  "editor-rp": {
    path: editorPath,
    run: async (page) => {
      const rp = await openRp(page);
      await rp.locator('summary[aria-label="用法"]').first().click();
      await page.waitForTimeout(300);
    }
  },
  "editor-rp-menu": {
    path: editorPath,
    run: async (page) => {
      const rp = await openRp(page);
      await rp.locator("summary.rp-badge").first().click();
      await page.waitForTimeout(300);
    }
  },
  // UX 3 の 122: 確認が済んだ Rp の 1 行（数量・用法を入れてから畳む）
  "editor-rp-compact": {
    path: editorPath,
    run: async (page) => {
      const rp = await openRp(page);
      // 引継の束は先に「継続」で確認する
      if (await rp.getByRole("button", { name: "継続", exact: true }).count()) await rp.getByRole("button", { name: "継続", exact: true }).click();
      if (await rp.locator(".rp-compact").count()) await rp.locator(".rp-compact").click();
      const quantities = rp.getByLabel("数量", { exact: true });
      for (let index = 0; index < await quantities.count(); index += 1) {
        if (!(await quantities.nth(index).inputValue())) await quantities.nth(index).fill("1");
      }
      const usage = rp.locator("summary.usage-pill.is-missing");
      if (await usage.count()) {
        await usage.first().click();
        await rp.getByRole("group", { name: "1日の回数" }).getByRole("button", { name: "2回" }).click();
      }
      await page.locator(".chart-head").click();
      await rp.locator(".rp-collapse").click();
      await rp.locator(".rp-compact").waitFor();
      await page.waitForTimeout(300);
    }
  },
  // UX 3 の 124: 次回の［検査▾］を開いた状態
  "editor-next-exams": {
    path: editorPath,
    run: async (page) => {
      const plan = page.locator("#sec-next-visit");
      await plan.scrollIntoViewIfNeeded();
      await plan.locator(".plan-exam-toggle").click();
      await plan.locator(".plan-exam-panel").waitFor();
      await page.locator(".plan-exam-panel").scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
    }
  },
  "editor-next": {
    path: editorPath,
    run: async (page) => {
      await page.getByRole("toolbar", { name: "カルテの操作" }).getByRole("button", { name: /次へ/u }).click();
      await page.getByRole("dialog", { name: /警告一覧|カルテを確定します/u }).waitFor();
    }
  },
  "editor-status": {
    path: finalizedPath,
    run: async (page) => {
      await page.getByRole("toolbar", { name: "カルテの操作" }).getByRole("button", { name: /次へ/u }).click();
      await page.getByRole("dialog", { name: "患者ステータス選択" }).waitFor();
      await page.waitForTimeout(800);
    }
  },
  "editor-finalized": { path: finalizedPath },
  // 確定済みは読み取り。［修正する］で理由を入れるダイアログ
  "editor-amend": {
    path: finalizedPath,
    run: async (page) => {
      await page.locator(".chart-readonly-bar").getByRole("button", { name: "修正する" }).click();
      await page.getByRole("dialog", { name: "確定済みのカルテを修正" }).waitFor();
    }
  },
  // 「次へ」の要確認の数字から開く一覧（確定には進まない）
  "editor-warnings-list": {
    path: editorPath,
    run: async (page) => {
      const badge = page.getByRole("toolbar", { name: "カルテの操作" }).locator(".finalize-count");
      if (await badge.count()) {
        await badge.click();
        await page.getByRole("dialog", { name: "確認事項の一覧" }).waitFor();
      }
    }
  },
  "editor-versions": { path: finalizedPath, run: async (page) => { await chartMenuItem(page, /^版履歴/u); await page.getByRole("dialog", { name: "版履歴" }).waitFor(); } },
  // 診療履歴の先頭のカードの［Do］（D キー）。文章と処方・文章だけ・処方だけ
  "editor-do": { path: editorPath, run: async (page) => { await page.locator(".chart-head").click(); await page.keyboard.press("d"); await page.locator(".history-do .more-menu-list").first().waitFor(); } },
  // 再診で写さない欄の「前回」（薄い字＋［前回と同じ］）とカルテ上部の「前回から N件」
  "editor-prev": { path: editorPath, run: async (page) => { const ref = page.locator(".prev-ref").first(); if (await ref.count()) await ref.scrollIntoViewIfNeeded(); await page.waitForTimeout(300); } },
  "editor-shortcuts": { path: editorPath, run: async (page) => { await page.getByRole("button", { name: "ショートカット一覧" }).click(); await page.getByRole("dialog", { name: "ショートカット" }).waitFor(); } },
  // ==== replicate-2 eye: シェーマの道具（四角・斜線の塗りで描いた状態） ====
  "editor-schema-tools": {
    path: editorPath,
    run: async (page) => {
      await page.locator(".sketch-add").click();
      await page.getByRole("dialog").getByRole("button", { name: "右眼角膜" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "四角", exact: true }).click();
      await dialog.getByRole("button", { name: "塗り 斜線" }).click();
      const box = await page.locator(".sketch-editor .sketch-canvas").boundingBox();
      await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.5, { steps: 5 });
      await page.mouse.up();
      await page.waitForTimeout(300);
    }
  },
  "editor-schema-pick": { path: editorPath, run: async (page) => { await page.locator(".sketch-add").click(); await page.getByRole("dialog").first().waitFor(); } },
  "editor-schema": {
    path: editorPath,
    run: async (page) => {
      await page.locator(".sketch-add").click();
      await page.getByRole("dialog").getByRole("button", { name: "右眼眼底" }).click();
      await page.waitForTimeout(600);
    }
  },
  // 眼別の所見（狭い列では右眼・左眼を上下に積む）
  "editor-findings": { path: editorPath, run: async (page) => { if ((await page.locator("#field-eyes").getAttribute("open")) === null) await page.locator("#field-eyes > summary").click(); await page.locator("#field-eyes .findings-grid").scrollIntoViewIfNeeded(); await page.waitForTimeout(300); } },
  // オーダー欄から薬を足した直後（トースト・足した束の強調。中くらいの幅は引き出しを開いたままページを暗くしない）
  "editor-order-add": {
    path: editorPath,
    run: async (page, view) => {
      await openRightPane(page, view);
      await page.locator(".chart-right").getByRole("tab", { name: "投薬", exact: true }).click();
      await page.getByLabel("オーダーを検索").fill("ラタノ");
      await page.locator(".order-item").filter({ hasText: /ラタノ/u }).first().click();
      await page.waitForTimeout(500);
    }
  },
  // 暗室表示のシェーマ（画面では紙を暗くする。保存・印刷は白のまま）
  "editor-schema-dark": {
    path: editorPath,
    run: async (page) => {
      await page.locator(".sketch-add").click();
      await page.getByRole("dialog").getByRole("button", { name: "右眼眼底" }).click();
      await page.waitForTimeout(600);
    }
  },
  "editor-set-create": { path: editorPath, run: async (page) => { await chartMenuItem(page, "セット登録"); await page.getByRole("dialog", { name: /セット登録/u }).waitFor(); } },
  "editor-visit": { path: editorPath, run: async (page) => { await page.getByRole("button", { name: /^診療日・区分を変える/u }).click(); await page.getByRole("dialog").first().waitFor(); } },
  "editor-profile": { path: editorPath, run: async (page) => { await page.getByRole("button", { name: "既往・内服を編集" }).first().click(); await page.getByRole("dialog").first().waitFor(); } },
  "editor-allergy": { path: editorPath, run: async (page) => { await page.getByRole("button", { name: "アレルギー・病名" }).first().click(); await page.waitForTimeout(400); } },
  "editor-print-menu": { path: editorPath, run: async (page) => { await page.locator(".actionbar-print > summary").click(); } },
  // 印刷メニューの「紹介状・診断書などの文書…」は文書の選択を直接開く（下書きがあれば「続きから」が先頭）
  "editor-print-documents": {
    path: editorPath,
    run: async (page) => {
      await page.locator(".actionbar-print > summary").click();
      await page.getByRole("button", { name: "紹介状・診断書などの文書…" }).click();
      await page.getByRole("dialog", { name: "文書を作成" }).waitFor();
      await page.waitForTimeout(300);
    }
  },
  "editor-more": { path: editorPath, run: async (page) => { await page.locator(".actionbar-more > summary").click(); } },
  "editor-booking": { path: editorPath, run: async (page) => { await page.getByRole("button", { name: "予約を取る" }).click(); await page.getByRole("dialog").first().waitFor(); } },
  // 診察の録音: 見出しのマイク（待ち・同意・下書きあり）と右下の録音の窓（録音中・一時停止中・無音の警告・中止の確認・移動の確認・
  // 進み具合・下書き・失敗）。390x844 などの狭い画面では窓が下からの引き出しになる
  "editor-voice-chip": { path: editorPath, run: (page) => voiceMock(page, { status: null }) },
  "editor-voice-consent": {
    path: editorPath,
    run: async (page) => {
      await voiceMock(page, { status: null, consent: false });
      await page.locator(".chart-head").getByRole("button", { name: "診察を録音する" }).click();
      await page.getByRole("alertdialog", { name: "録音の説明をして同意を得ましたか" }).waitFor();
    }
  },
  "editor-voice-recording": { path: editorPath, run: (page) => voiceRecording(page) },
  "editor-voice-paused": {
    path: editorPath,
    run: async (page) => {
      await voiceRecording(page);
      await page.locator("#voice-panel").getByRole("button", { name: "一時停止", exact: true }).click();
      await page.locator(".chart-head .voice-chip.is-paused").waitFor();
    }
  },
  "editor-voice-silence": { path: editorPath, run: (page) => voiceRecording(page, { silent: true }) },
  "editor-voice-collapsed": {
    path: editorPath,
    run: async (page) => {
      await voiceRecording(page);
      await page.keyboard.press("Escape");
      await page.locator("#voice-panel").waitFor({ state: "detached" });
    }
  },
  "editor-voice-cancel": {
    path: editorPath,
    run: async (page) => {
      await voiceRecording(page);
      await page.locator("#voice-panel").getByRole("button", { name: "中止", exact: true }).click();
      await page.getByRole("alertdialog", { name: "録音を中止して破棄しますか" }).waitFor();
    }
  },
  "editor-voice-leave": {
    path: editorPath,
    run: async (page, view) => {
      await voiceRecording(page);
      if (view.width < 768) await page.locator(".eh-menu-button").click();
      await page.getByRole("link", { name: /患者リスト/u }).first().click();
      await page.getByRole("alertdialog", { name: "録音中です。録音を止めて移動しますか？" }).waitFor();
    }
  },
  "editor-voice-working": { path: editorPath, run: (page) => voiceMock(page, { status: "transcribing" }) },
  "editor-voice-steps": { path: editorPath, run: (page) => voiceMock(page, { status: "drafting", open: true }) },
  "editor-voice-ready": { path: editorPath, run: (page) => voiceMock(page, { status: "ready" }) },
  "editor-voice-draft": { path: editorPath, run: (page) => voiceMock(page, { status: "ready", open: true }) },
  "editor-voice-draft-transcript": {
    path: editorPath,
    run: async (page) => {
      await voiceMock(page, { status: "ready", open: true });
      await page.locator("#voice-panel .voice-transcript > summary").click();
    }
  },
  "editor-voice-draft-dark": { path: editorPath, run: (page) => voiceMock(page, { status: "ready", open: true }) },
  // 欄を直した（方針）→ 新しい下書きが来た → 「新しい内容があります［反映］」。直した文は上書きしない
  "editor-voice-draft-edited": {
    path: editorPath,
    run: async (page) => {
      await voiceMock(page, { status: "ready", open: true, refreshOnPatch: true });
      const plan = page.locator("#voice-panel #voice-edit-plan");
      await plan.fill("点眼1日4回継続（右眼のみ）");
      await page.locator("#voice-panel .voice-fresh").waitFor({ timeout: 5000 });
      await page.locator("#voice-panel .voice-fresh").scrollIntoViewIfNeeded();
    }
  },
  "editor-voice-failed": { path: editorPath, run: (page) => voiceMock(page, { status: "failed", open: true }) },
  "editor-bottom": { path: editorPath, run: async (page) => { await page.evaluate(() => { for (const el of document.querySelectorAll(".chart-center, .chart-columns, main, body, html")) el.scrollTop = el.scrollHeight; window.scrollTo(0, document.documentElement.scrollHeight); }); await page.waitForTimeout(300); } },

  // 検査入力（大タブ 11・テンキー・データ表示）
  exam: { path: "exam" },
  "exam-dark": { path: "exam" },
  "exam-iop": examTab("眼圧"),
  "exam-refraction": examTab("屈折"),
  "exam-kerato": examTab("角膜曲率"),
  "exam-gaze": examTab("眼位"),
  "exam-worth": examTab("両眼視"),
  "exam-color": examTab("色覚"),
  "exam-stereo": examTab("立体視"),
  "exam-accommodation": examTab("調節"),
  "exam-anterior": examTab("前眼部"),
  "exam-other": examTab("その他"),
  "exam-keypad": {
    path: "exam",
    run: async (page) => {
      const padButton = page.getByRole("button", { name: "テンキー", exact: true });
      if (await padButton.isEnabled()) await padButton.click();
      await page.getByLabel("遠見 右眼 球面").first().click();
      await page.waitForTimeout(500);
    }
  },
  "exam-data": { path: "exam", run: async (page) => { await page.getByRole("button", { name: "データ表示" }).click(); await page.getByRole("dialog").first().waitFor(); } },
  // ==== replicate-2 eye: データ表示（レポート）の前回・機器データ取込 ====
  "exam-data-previous": { path: "exam", run: async (page) => { await page.getByRole("button", { name: "データ表示" }).click(); const dialog = page.getByRole("dialog").first(); await dialog.waitFor(); const previous = dialog.getByRole("button", { name: "前回" }); if (await previous.count()) await previous.click(); await page.waitForTimeout(300); } },
  "exam-import": { path: "exam", run: async (page) => { await page.getByRole("button", { name: "機器データ取込" }).click(); await page.getByLabel("機器データ（貼り付け）").fill("<R>\nS-1.25 C-0.50 A180\nS-1.50 C-0.50 A178\n<L>\nS-2.00 C-0.75 A90\nPD 63"); await page.locator(".rd-import-lines").waitFor(); } },
  "exam-checklist": { path: "exam", run: async (page) => { await page.getByRole("button", { name: "検査を追加", exact: true }).click(); await page.waitForTimeout(400); } },
  "exam-bottom": { path: "exam", run: async (page) => { await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); await page.waitForTimeout(300); } },
  // ==== ux2 exam: 赤い欄（行の下に 1 行）・視力「03」の読み替え・眼圧の ↑・離れるときの画面内の確認 ====
  "exam-errors": {
    path: "exam",
    run: async (page) => {
      await page.getByLabel("遠見 右眼 裸眼視力").fill("25");
      await page.getByLabel("遠見 右眼 軸").fill("200");
      await page.getByLabel("遠見 左眼 矯正視力").fill("03");
      await page.waitForTimeout(300);
    }
  },
  "exam-iop-high": { path: "exam", run: async (page) => { await page.getByRole("tab", { name: "眼圧", exact: true }).click(); await page.getByLabel("右眼 眼圧 1回目").fill("24"); await page.getByLabel("右眼 眼圧 2回目").fill("25"); await page.getByLabel("右眼 眼圧 2回目").press("Enter"); await page.waitForTimeout(300); } },
  "exam-leave-confirm": { path: "exam", run: async (page) => { await page.getByLabel("遠見 右眼 裸眼視力").fill("0.5"); await page.getByRole("link", { name: "過去履歴" }).click(); await page.getByRole("alertdialog").waitFor(); } },

  // 患者ページ・画像の比較
  patient: { path: "patient" },
  "patient-dark": { path: "patient" },
  "patient-vaiop": { path: "patient", run: async (page) => { await page.getByRole("tab", { name: "視力眼圧" }).click(); await page.waitForTimeout(500); } },
  "patient-upload": { path: "patient", run: async (page) => { await page.getByRole("button", { name: "取込", exact: true }).first().click(); await page.getByRole("dialog").first().waitFor(); } },
  "patient-more": { path: "patient", run: async (page) => { await page.locator('summary[aria-label="その他の操作"]').first().click(); } },
  "patient-file": { path: "patient", run: async (page) => { await page.locator("button.thumb, button:has(> .side-row-title)").first().click(); await page.waitForTimeout(600); } },
  images: { path: "images" },
  "images-ou": { path: "images", run: async (page) => { await page.getByRole("button", { name: "OU", exact: true }).click(); await page.waitForTimeout(500); } },
  // ==== replicate-2 eye: IOL 管理・術前検査・顔写真の拡大・経過（Follow-up）・従来の比較 ====
  "patient-iol": { path: "patient", run: async (page) => { await page.getByRole("tab", { name: "IOL", exact: true }).click(); await page.locator(".iol-eye").first().waitFor(); await page.waitForTimeout(300); } },
  "patient-preop": { path: "patient", run: async (page) => { await page.getByRole("tab", { name: "術前検査", exact: true }).click(); await page.locator(".preop-eye").first().waitFor(); await page.waitForTimeout(300); } },
  "patient-photo": { path: "patient", run: async (page) => { await page.locator(".patient-banner .pt-photo").first().click(); await page.getByRole("dialog", { name: "顔写真" }).waitFor(); await page.waitForTimeout(400); } },
  "images-followup": { path: "images", run: async (page) => { await page.getByRole("button", { name: "経過", exact: true }).click(); await page.locator(".cmp-followup-row").first().waitFor(); await page.waitForTimeout(500); } },
  "images-compare": { path: "images", run: async (page) => { await page.getByRole("button", { name: "比較", exact: true }).click(); await page.waitForTimeout(500); } },
  "images-series": { path: "images", run: async (page) => { await page.getByRole("button", { name: "時系列", exact: true }).click(); await page.waitForTimeout(500); } },

  // 会計連携
  billing: { path: "billing" },
  "billing-dark": { path: "billing" },
  "billing-diff": {
    path: "billing",
    run: async (page) => {
      await page.locator('.bill-row-wrap[data-state="changed"] .flow-row-open').first().click();
      await page.locator('.bill-row-wrap[data-state="pending"] .flow-row-open').first().click();
      await page.waitForTimeout(300);
    }
  },
  "billing-send": { path: "billing", run: async (page) => { await page.locator('.bill-row-wrap[data-state="pending"] .bill-actions .btn-primary').first().click(); await page.waitForTimeout(300); } },
  "billing-more": { path: "billing", run: async (page) => { await page.locator("summary[aria-label='会計連携のその他の操作']").click(); } },
  "billing-help": { path: "billing", run: async (page) => { await page.locator("summary[aria-label='この画面について']").click(); } },
  "billing-rowmenu": { path: "billing", run: async (page) => { await page.locator(".bill-row-wrap summary[aria-label$='のその他の操作']").first().click(); } },
  // 2026-11-21: まとめて連携の確認、連携の取り消しの確認、連携できない行の明細、絞り込みを保ったまま前日へ
  "billing-bulk": {
    path: "billing",
    run: async (page) => {
      await page.getByLabel("未連携の全員を選ぶ").check();
      await page.locator(".bill-selbar").getByRole("button", { name: "まとめて連携（CSV）" }).click();
      await page.getByRole("dialog", { name: /まとめてレセコンへ渡しますか/u }).waitFor();
      await page.waitForTimeout(300);
    }
  },
  "billing-cancel": {
    path: "billing",
    run: async (page) => {
      await page.locator(".bill-row-wrap[data-state='handed_off'] summary[aria-label$='のその他の操作']").first().click();
      await page.getByRole("button", { name: "連携を取り消す…" }).first().click();
      await page.getByRole("dialog", { name: /の連携を取り消しますか/u }).waitFor();
      await page.waitForTimeout(300);
    }
  },
  "billing-resend": { path: "billing", run: async (page) => { await page.locator('.bill-row-wrap[data-state="changed"] .bill-actions .btn-primary').first().click(); await page.getByRole("dialog", { name: /もう一度レセコンへ渡しますか/u }).waitFor(); await page.waitForTimeout(300); } },
  "billing-blocked": {
    path: "billing",
    run: async (page) => {
      await page.locator(".bill-row-wrap").filter({ hasText: "注射 数男" }).locator(".flow-row-open").click();
      await page.waitForTimeout(300);
    }
  },
  "billing-filter-prev": {
    path: "billing",
    run: async (page) => {
      await page.getByRole("button", { name: /^未連携/u }).click();
      await page.getByRole("button", { name: "前日" }).click();
      await page.getByText(/この日の未連携は0件です/u).waitFor();
    }
  },
  "billing-print": {
    path: "billing",
    run: async (page) => {
      // 印刷ダイアログは開かず、印刷する連絡票の写しを残してから印刷の表示で撮る
      await page.evaluate(() => {
        window.print = () => {
          const copy = document.querySelector(".bill-slips")?.cloneNode(true);
          if (copy) document.body.appendChild(copy);
        };
      });
      await page.locator("summary[aria-label='会計連携のその他の操作']").click();
      await page.getByRole("button", { name: "この日の全員の連絡票を印刷" }).click();
      await page.getByRole("dialog", { name: "会計連絡票" }).getByRole("button", { name: "印刷", exact: true }).click();
      await page.waitForTimeout(800);
      await page.emulateMedia({ media: "print" });
    }
  },

  // 文書・印刷
  document: { path: "document" },
  "document-dark": { path: "document" },
  "document-insert": { path: "document", run: async (page) => { await page.getByRole("button", { name: "カルテから挿入", exact: true }).first().click(); await page.waitForTimeout(600); } },
  "document-more": { path: "document", run: async (page) => { await page.locator('summary[aria-label="文書のその他の操作"]').click(); } },
  "document-confirm": { path: "document", run: async (page) => { await page.getByRole("button", { name: "確定する" }).first().click(); await page.getByRole("dialog").first().waitFor(); } },
  "document-print": { path: "documentPrint" },
  "document-print-dark": { path: "documentPrint" },
  "document-print-media": printMedia("documentPrint"),
  "encounter-print": { path: "encounterPrint" },
  "encounter-print-media": printMedia("encounterPrint"),
  optical: { path: "optical" },
  "optical-dark": { path: "optical" },
  "optical-media": printMedia("optical"),

  // 設定（各項目と編集ダイアログ）
  settings: { path: "settings" },
  "settings-dark": { path: "settings" },
  "settings-facility-edit": { path: "settings", run: async (page) => { await page.getByRole("button", { name: "編集", exact: true }).click(); await page.waitForTimeout(400); } },
  // 表示の設定（利用者メニュー）と、文字の大きさ「大」での主な画面（はみ出さないか）
  "display-settings": { path: "reception", run: async (page, view) => { await openDisplaySettings(page, view); } },
  "reception-large": { path: "reception", run: async (page, view) => setLargeText(page, view) },
  "editor-large": { path: editorPath, run: async (page, view) => setLargeText(page, view) },
  "exam-large": { path: "exam", run: async (page, view) => setLargeText(page, view) },
  "settings-large": { path: "settings", run: async (page, view) => setLargeText(page, view) },
  "settings-users": { path: "settingsUsers" },
  "settings-users-edit": { path: "settingsUsers", run: async (page) => { await page.locator(".users-table").getByRole("button", { name: /を編集$/u }).first().click(); await page.waitForTimeout(400); } },
  "settings-sets": { path: "settingsSets", run: async (page) => { await page.locator(".set-tree-item", { hasText: "点眼" }).first().click(); await page.waitForTimeout(300); } },
  "settings-sets-edit": settingsRow("settingsSets"),
  "settings-sets-new": settingsButton("settingsSets", "セットを追加"),
  "settings-sets-folder": settingsButton("settingsSets", "フォルダ"),
  "settings-phrases": { path: "settingsPhrases" },
  "settings-phrases-edit": settingsButton("settingsPhrases", "定型文を追加"),
  "settings-chart-templates": { path: "settingsChartTemplates" },
  "settings-chart-templates-edit": { path: "settingsChartTemplates", run: async (page) => { await page.getByRole("button", { name: /の記載の型を編集$/u }).first().click(); await page.getByRole("button", { name: "眼科の経過観察", exact: true }).click(); await page.waitForTimeout(400); } },
  "settings-drugs": { path: "settingsDrugs" },
  "settings-panel": settingsRow("settingsDrugs", 1),
  "settings-panel-dark": settingsRow("settingsDrugs", 1),
  "settings-drugs-new": settingsButton("settingsDrugs", "薬剤を追加"),
  "settings-export": { path: "settingsExport" },
  "settings-audit": { path: "settingsAudit" },

  // ---- replicate-2 chart-main（docs/eye-ux/rep2-chart-main-20261111.md）: 中央・右のオーダー・右下の操作帯・カルテのダイアログ ----
  // 13: 検査の帯を畳んで 主訴・所見｜処置・行為 を広く使う
  "editor-exam-collapsed": { path: editorPath, run: async (page) => { await page.getByRole("button", { name: "検査の欄を畳む" }).click(); await page.waitForTimeout(200); } },
  // 35: 右下の大きいボタンの操作帯（確定済みのカルテでは［送信］が塗りのボタン）
  "editor-actionbar-finalized": { path: finalizedPath, run: async (page) => { await page.getByRole("toolbar", { name: "カルテの操作" }).scrollIntoViewIfNeeded(); } },
  // 35: 検査依頼
  "editor-exam-request": {
    path: editorPath,
    run: async (page) => {
      await page.getByRole("toolbar", { name: "カルテの操作" }).getByRole("button", { name: "検査依頼" }).click();
      const dialog = page.getByRole("dialog", { name: "検査依頼" });
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "視・圧", exact: true }).click();
      await page.waitForTimeout(300);
    }
  },
  // ux2 #87: 眼鏡処方の 7 列の表は幅の広い窓で開く
  "editor-optical-dialog": {
    path: editorPath,
    run: async (page, view) => {
      await openRightPane(page, view);
      await page.locator(".chart-right").getByRole("tab", { name: "眼鏡・CL", exact: true }).click();
      await page.locator(".chart-right").getByRole("button", { name: /眼鏡処方箋/u }).click();
      await page.getByRole("dialog", { name: /処方$/u }).waitFor();
      await page.waitForTimeout(300);
    }
  },
  // ux2 M09: 検索で 0 件（まずそう言い、自由記載は別の操作）
  "editor-order-nohit": rightCategory("検査", "zzzz"),
  // 49: カルテの［¥ 送信］から送る中身を確認
  "editor-send": {
    path: finalizedPath,
    run: async (page) => {
      await page.getByRole("toolbar", { name: "カルテの操作" }).getByRole("button", { name: "送信" }).click();
      await page.getByRole("dialog", { name: /会計情報をレセコンへ送りますか/u }).waitFor();
      await page.waitForTimeout(800);
    }
  },
  // 30: Rp のコメント追加ダイアログ（記載先・キーワード）
  "editor-rp-comment": {
    path: editorPath,
    run: async (page) => {
      const rp = firstRp(page);
      await rp.scrollIntoViewIfNeeded();
      await rp.locator("summary.rp-badge").first().click();
      await page.getByRole("button", { name: /コメントを追加（探す/u }).first().click();
      await page.getByRole("dialog", { name: "コメント追加" }).waitFor();
    }
  },
  // 36: 警告一覧で 1 行を無効化した状態
  "editor-next-dismissed": {
    path: editorPath,
    run: async (page) => {
      await page.getByRole("toolbar", { name: "カルテの操作" }).getByRole("button", { name: /次へ/u }).click();
      const dialog = page.getByRole("dialog", { name: /警告一覧|カルテを確定します/u });
      await dialog.waitFor();
      const dismiss = dialog.getByRole("button", { name: /を無効化$/u }).first();
      if (await dismiss.count()) await dismiss.click();
      await page.waitForTimeout(200);
    }
  },
  // 29: 用法が未入力の Rp（赤いボタン）。新しい Rp に薬を入れた直後
  "editor-rp-usage-missing": {
    path: editorPath,
    run: async (page, view) => {
      await openRightPane(page, view);
      await page.locator(".chart-right").getByRole("tab", { name: "投薬", exact: true }).click();
      // よく使う薬剤は既定の用法を持つので、薬剤名をそのまま入れる（用法なし）
      await page.getByLabel("オーダーを検索").fill("監査用の点眼");
      await page.waitForTimeout(900);
      await page.locator(".chart-right .order-item.is-free").click();
      if (view.width < 1280) await page.locator(".chart-right").getByRole("button", { name: "閉じる" }).click();
      const missing = page.locator(".usage-pill.is-missing").first();
      await missing.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
    }
  },
  // 25: 定期登録のダイアログ
  "editor-regular-create": {
    path: editorPath,
    run: async (page) => {
      await chartMenuItem(page, "定期登録");
      await page.getByRole("dialog", { name: "定期登録" }).waitFor();
    }
  },
  // 25: 右下の「定期」を開いた状態（その場で 1 件登録してから開く）
  "editor-order-regular": {
    path: editorPath,
    run: async (page, view) => {
      await chartMenuItem(page, "定期登録");
      const dialog = page.getByRole("dialog", { name: "定期登録" });
      await dialog.getByLabel("定期の名前").fill(`監査 定期 ${view.width}`);
      await dialog.getByRole("radio", { name: /毎回/u }).check();
      await dialog.getByRole("button", { name: "登録" }).click();
      await dialog.waitFor({ state: "detached" });
      await openRightPane(page, view);
      const head = page.locator(".order-regular > summary");
      if (!(await page.locator(".order-regular[open]").count())) await head.click();
      await page.waitForTimeout(300);
    }
  }
};

// ==== replicate-2 chart-left: カルテ左ペイン（デジカルの 2 段タブ・各タブ・ダイアログ） ====
// 比較表（compare/15〜24 と「ハルナスに対応する画面がない」の 問診・バイタル・サマリー）に対応する撮影の状態。
const leftDialog = (label, open) => ({
  path: editorPath,
  run: async (page, view) => {
    await leftTab(label).run(page, view);
    await open(page);
    await page.getByRole("dialog").first().waitFor();
    await page.waitForTimeout(500);
  }
});
Object.assign(STATES, {
  // 16: 診療履歴の「一覧」= 日付 × 区分の表（行を押した 1 件だけ下に出す）
  "editor-tab-historylist": {
    path: editorPath,
    run: async (page, view) => {
      await leftTab("診療履歴").run(page, view);
      await page.locator(".history-tab .pane-tools").getByRole("button", { name: "一覧", exact: true }).click();
      await page.getByRole("table", { name: "診療履歴の一覧" }).waitFor();
    }
  },
  "editor-tab-history": leftTab("診療履歴"),
  // 20: ファイル = 文書と取り込みファイルの 1 つの表（読み込みを待って撮る）
  "editor-tab-files": {
    path: editorPath,
    run: async (page, view) => {
      await leftTab("ファイル").run(page, view);
      await page.locator(".cl-files-list, .cl-files .empty").first().waitFor();
    }
  },
  "editor-tab-interview": leftTab("問診"),
  "editor-tab-allergy": leftTab("副作用等"),
  "editor-tab-vitals": leftTab("バイタル"),
  "editor-tab-summary": leftTab("サマリー"),
  "editor-allergy-edit": leftDialog("副作用等", (page) => page.locator(".cl-section").first().getByRole("button", { name: /を編集$/u }).first().click()),
  "editor-regular-add": leftDialog("副作用等", async (page) => {
    await page.getByRole("button", { name: "常用薬を追加" }).click();
    await page.getByRole("dialog").getByLabel("医薬品を検索").fill("チモロール");
    await page.waitForTimeout(900);
  }),
  "editor-vitals-add": leftDialog("バイタル", (page) => page.getByRole("button", { name: "バイタルを追加" }).click()),
  "editor-interview-add": leftDialog("問診", (page) => page.getByRole("button", { name: "問診を追加" }).click()),
  "editor-summary-edit": leftDialog("サマリー", (page) => page.getByRole("button", { name: "サマリーを編集" }).click()),
  "editor-info-edit": leftDialog("患者情報", async (page) => {
    await page.getByRole("button", { name: "患者情報を編集" }).click();
  }),
  // 文書作成 ▾ → 紹介状: 準備で作った紹介状の下書きがあるので、すぐには作らず「続きから」を出す
  "editor-files-continue": {
    path: editorPath,
    run: async (page, view) => {
      await leftTab("ファイル").run(page, view);
      await page.locator(".cl-files-tools .cl-menu > summary").filter({ hasText: "文書作成" }).click();
      await page.getByRole("button", { name: "紹介状を作成" }).click();
      await page.getByRole("dialog", { name: "紹介状を作成" }).waitFor();
      await page.waitForTimeout(300);
    }
  },
  "editor-files-menu": {
    path: editorPath,
    run: async (page, view) => {
      await leftTab("ファイル").run(page, view);
      await page.locator(".cl-files-tools .cl-menu > summary").filter({ hasText: "文書作成" }).click();
      await page.waitForTimeout(300);
    }
  },
  "editor-dx-send": {
    path: editorPath,
    run: async (page, view) => {
      await leftTab("病名").run(page, view);
      await page.getByRole("button", { name: "レセコン送信" }).click();
      await page.waitForTimeout(300);
    }
  }
});
for (const name of ["editor-tab-history", "editor-tab-interview", "editor-tab-allergy", "editor-tab-vitals", "editor-tab-summary", "editor-allergy-edit", "editor-regular-add", "editor-vitals-add", "editor-interview-add", "editor-summary-edit", "editor-info-edit", "editor-files-menu", "editor-files-continue", "editor-dx-send"]) {
  const original = STATES[name].run;
  STATES[name].run = async (page, view) => {
    if (view.width >= 768 && view.height <= 500) await page.locator(".encounter-actions").getByRole("button", { name: "患者の情報", exact: true }).click();
    await original(page, view);
  };
}

// ---- (B) カルテ編集: 高さ 500px 以下（スマホ横）は幅があっても左が引き出しになる ----
// 上の openLeftPane は幅だけで判断するため、左のタブを開く状態は、高さ 500px 以下ではまず引き出しを開いてから元の操作をする。
for (const name of ["editor-tab-info", "editor-tab-exam", "editor-tab-historylist", "editor-tab-drugs", "editor-tab-files", "editor-history", "editor-dx-add", "editor-dx-edit"]) {
  const original = STATES[name].run;
  STATES[name].run = async (page, view) => {
    if (view.width >= 768 && view.height <= 500) await page.locator(".encounter-actions").getByRole("button", { name: "患者の情報", exact: true }).click();
    await original(page, view);
  };
}

// ---- replicate-2（admin）: 施設管理の追加の項目・利用者の新規登録・経営データ集計・ヘッダーのツールチップ・
// 会計連絡票の印刷プレビュー・文書の項目ごとの入力と雛形。比較の PNG との対応は docs/eye-ux/rep2-admin-20261111.md ----
const adminApi = (page, method, path, body) => page.evaluate(async ({ method, path, body }) => {
  const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
  const response = await fetch(`/api/eye${path}`, { method, credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}, { method, path, body });
const AUDIT_TEMPLATE = { templateId: "", name: "白内障手術のご紹介", type: "referral", title: "診療情報提供書", body: "{{患者氏名}} 様（{{年齢}}・{{性別}}）について、手術のご検討をお願いいたします。\n\n【傷病名】\n{{傷病名}}\n\n【紹介目的】\n白内障手術のご検討をお願いいたします。\n\n【検査所見】\n{{視力}}\n{{眼圧}}\n\n【現在の処方】\n{{処方}}" };
// 撮影用の雛形（並列の撮影で重なっても、409 は無視する）
async function ensureTemplate(page) {
  const current = await adminApi(page, "GET", "/v1/eye/clinic-config/docTemplates");
  if ((current.body.value?.templates || []).length) return;
  await adminApi(page, "PUT", "/v1/eye/clinic-config/docTemplates", { expectedRevision: current.body.revision || 0, value: { templates: [AUDIT_TEMPLATE] } });
}
Object.assign(STATES, {
  "settings-users-new": settingsButton("settingsUsers", "新規登録"),
  "settings-hours": { path: "settingsHours" },
  "settings-hours-edit": settingsButton("settingsHours", "編集"),
  "settings-labels": { path: "settingsLabels" },
  "settings-labels-edit": settingsButton("settingsLabels", "ラベルを追加"),
  // ---- replicate-2 の統合（rep2-reconcile）: 施設管理の受付ラベル・患者マークは受付の設定を読み書きする。診療時間を予約状況・予約登録に使う ----
  "settings-labels-mark-edit": settingsButton("settingsLabels", "マークを追加"),
  "reception-schedule-hours": { path: "schedule", run: async (page) => { await withAuditClinicHours(page); } },
  // ---- 受付の改善（2026-11-21）: 予約のある枠の一覧・当日受付で今日の予約・効いている絞り込み ----
  "reception-schedule-slot-list": {
    path: "schedule",
    run: async (page) => {
      await page.locator("button.bk-slot.has-count:not(.is-past)").first().click();
      await page.locator(".bk-slot-dialog").waitFor();
    }
  },
  "reception-walkin-booked": {
    path: "reception",
    run: async (page) => {
      const booked = page.locator(".rc-row").filter({ has: page.locator("button.rc-status.is-booked") }).first();
      const name = (await booked.locator(".rc-name strong").innerText()).trim();
      await page.getByRole("button", { name: "当日受付", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "当日受付" });
      await dialog.getByLabel("患者を検索").fill(name.split(" ")[0]);
      await dialog.getByRole("button", { name: new RegExp(name, "u") }).first().click();
      await dialog.locator(".ap-day-booking").waitFor();
    }
  },
  "reception-filter-chips": {
    path: "reception",
    run: async (page) => {
      await page.getByRole("button", { name: "絞り込み", exact: true }).click();
      await page.getByRole("dialog", { name: "絞り込み" }).getByRole("checkbox", { name: /予約済/u }).uncheck();
      await page.keyboard.press("Escape");
      await page.locator(".rc-filter-chips").waitFor();
    }
  },
  "reception-schedule-hours-booking": {
    path: "schedule",
    run: async (page) => {
      await withAuditClinicHours(page);
      await page.locator("button.bk-slot:not(.is-past)").filter({ hasNot: page.locator(".bk-count") }).first().click();
      const dialog = page.getByRole("dialog", { name: "予約登録" });
      // 時刻は枠から選ぶ。休診の枠を選ぶと注意が出る
      await dialog.locator(".ap-slot.is-closed").first().click();
      await page.waitForTimeout(200);
    }
  },
  "settings-lab": { path: "settingsLab" },
  "settings-lab-edit": settingsButton("settingsLab", "院内検査項目を追加"),
  "settings-templates": { path: "settingsTemplates" },
  "settings-templates-edit": settingsButton("settingsTemplates", "雛形を追加"),
  "settings-print": { path: "settingsPrint" },
  "settings-print-edit": settingsButton("settingsPrint", "編集"),
  "settings-other": { path: "settingsOther" },
  "settings-report": { path: "settingsReport" },
  "settings-report-result": { path: "settingsReport", run: async (page) => { await page.getByRole("button", { name: "集計する" }).click(); await page.getByRole("region", { name: "集計の結果" }).waitFor(); } },
  // #129: 日別の行 → その日の受付。戻ると期間と結果がそのまま
  "settings-report-day": { path: "settingsReport", run: async (page) => { await runReportAndOpenDay(page); } },
  "settings-report-back": {
    path: "settingsReport",
    run: async (page) => {
      const before = await runReportAndOpenDay(page);
      await page.goBack();
      await page.getByRole("region", { name: "集計の結果" }).waitFor();
      const after = [await page.getByLabel("集計の開始日").inputValue(), await page.getByLabel("集計の終了日").inputValue()];
      if (after.join() !== before.join()) throw new Error(`report period not restored: ${before} → ${after}`);
    }
  },
  // #114: 今日より後の日付を打って欄を離れた（打った文字が残り、欄の下に理由、集計は押せない）
  "settings-report-invalid": { path: "settingsReport", run: async (page) => { const field = page.getByLabel("集計の開始日"); await field.fill("2099/01/01"); await field.press("Tab"); await page.locator(".date-input-error").waitFor(); } },
  // #117: 下までスクロールしてから左のメニュー（狭い幅は上のメニュー）で切り替える → 見出しが上に出てカーソルが乗る
  "settings-nav-switch": {
    path: "settingsAudit",
    run: async (page, view) => {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      if (view.width <= 640) await page.getByLabel("設定の項目を選ぶ").selectOption("report");
      else await page.locator(".settings-nav-item", { hasText: "経営データ集計" }).click();
      await page.waitForFunction(() => document.activeElement?.tagName === "H2");
      await page.waitForTimeout(200);
    }
  },
  "settings-audit-day": { path: "settingsAudit", run: async (page) => { await page.getByLabel("期間").selectOption("day"); await page.waitForTimeout(600); } },
  // #116: 過去の日に残った受付（未会計・未来院）の見え方。デモデータに過去の日が無いので、今日の行の札に過去の日の印を付けて CSS を見る
  "reception-past-open": { path: "reception", run: markPastOpen },
  "reception-past-open-dark": { path: "reception", run: markPastOpen },
  // #115: 会計連携の上の日付の欄（10 文字とカレンダーの印が切れない）
  "billing-date": { path: "billing", run: async (page) => { const field = page.getByLabel("日付", { exact: true }); await field.waitFor(); if (await field.evaluate((element) => element.scrollWidth > element.clientWidth)) throw new Error("the date is cut"); await page.evaluate(() => window.scrollTo(0, 0)); } },
  // #126: 操作検索（⌘K / Ctrl+K）
  "command-palette": { path: "reception", run: async (page) => { await page.keyboard.press("Control+k"); await page.getByRole("dialog", { name: "操作を探す" }).getByRole("combobox").fill("受付"); } },
  "command-palette-editor": { path: editorPath, run: async (page) => { await page.keyboard.press("Control+k"); await page.getByRole("dialog", { name: "操作を探す" }).getByRole("combobox").fill("眼圧"); } },
  "header-tooltip": { path: "reception", run: async (page, view) => { if (view.width >= 768) { await page.locator(".eh-tool-schedule").hover(); await page.waitForTimeout(300); } } },
  "billing-preview": { path: "billing", run: async (page) => { await page.locator("summary[aria-label='会計連携のその他の操作']").click(); await page.getByRole("button", { name: "この日の全員の連絡票を印刷" }).click(); await page.getByRole("dialog", { name: "会計連絡票" }).waitFor(); } },
  "document-fields": { path: "document", run: async (page) => { await page.getByRole("button", { name: "項目ごと", exact: true }).click(); await page.waitForTimeout(300); } },
  "document-template": {
    path: "document",
    run: async (page) => {
      await ensureTemplate(page);
      await page.reload({ waitUntil: "networkidle" });
      await page.getByLabel("文書雛形").selectOption({ label: AUDIT_TEMPLATE.name });
      await page.waitForTimeout(200);
    }
  }
});

// ---- replicate-2（approval）: カルテの承認（指導医）と基準値の設定 ----
// account: "doctor" の状態は、承認が必要な医師（書いた人）のログインで撮る。ほかは院長（承認者）。
const ACCOUNT_STATES = {};
Object.assign(STATES, {
  // 書いた人（医師）: 承認待ちのバー・見出しの札・ガイドの「承認」
  "approval-pending": { path: "approvalPending", account: "doctor" },
  // 承認者（院長）: ［承認］［差し戻し…］
  "approval-approver": { path: "approvalPending" },
  "approval-approver-dark": { path: "approvalPending" },
  "approval-return-dialog": { path: "approvalPending", run: async (page) => { await page.locator("[data-approval-action='return']").click(); await page.getByRole("dialog", { name: /を差し戻す$/u }).waitFor(); } },
  // 書いた人: 差し戻し（理由つき）
  "approval-returned": { path: "approvalReturned", account: "doctor" },
  // 版履歴の承認の記録（承認待ちにした・差し戻し）
  "approval-versions": { path: "approvalReturned", run: async (page) => { await chartMenuItem(page, /^版履歴/u); await page.getByRole("dialog", { name: "版履歴" }).waitFor(); } },
  // 診察の「承認待ち」タブ（承認者）
  "approval-home": { path: "home", run: async (page) => { await page.getByRole("tab", { name: /^承認待ち/u }).click(); await page.waitForTimeout(400); } },
  // 患者のカルテ一覧の札・会計の「未承認」・紙の「未承認」
  "approval-patient": { path: "approvalPatient" },
  "billing-approval": { path: "billing", run: async (page) => { await page.locator("[data-approval='unapproved']").first().scrollIntoViewIfNeeded(); } },
  "approval-send": { path: "approvalPending", run: async (page) => { await page.getByRole("toolbar", { name: "カルテの操作" }).getByRole("button", { name: "送信", exact: true }).click(); await page.locator("[data-approval-note='send']").waitFor({ timeout: 15_000 }); } },
  "approval-print": { path: "approvalPrint" },
  "approval-print-paper": printMedia("approvalPrint"),
  // 設定: カルテの承認・基準値（バイタル・検査）
  "settings-approval": { path: "settingsApproval" },
  "settings-ranges": { path: "settingsRanges" },
  "settings-ranges-edit": settingsButton("settingsRanges", "編集"),
  "settings-users-approval": { path: "settingsUsers", run: async (page) => { await page.getByRole("button", { name: /^医師を編集$/u }).click(); await page.waitForTimeout(400); } }
});

const [platformPort, eyePort, webPort] = await Promise.all([findOpenPort(), findOpenPort(), findOpenPort()]);
const stack = await startLocalEyeStack({ platformPort, eyePort, demo: true });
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

const results = {};
try {
  await waitForHttp(baseUrl, 60_000);
  const browser = await launchBrowser();
  try {
    const { storageState, paths } = await prepare(browser);
    const jobs = [];
    for (const [name, state] of Object.entries(STATES)) {
      if (!matchesFilter(name)) continue;
      const viewports = name.endsWith("-dark") && DARK_VIEWPORTS ? DARK_VIEWPORTS : VIEWPORTS;
      for (const [width, height] of viewports) jobs.push({ name, state, width, height });
    }
    // 端末の種類ごとにまとめ、種類ごとに順に走らせる（同じ種類の中だけ並列にする）。
    // ページ全体のスクショは端末の設定を一度外すので、種類の違う画面を同時に開くと (pointer: coarse) の判定が混ざる。
    const groups = new Map();
    for (const job of jobs) {
      const device = deviceOf(job.width, job.height);
      const key = `${device.hasTouch}-${device.isMobile}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(job);
    }
    let done = 0;
    const started = Date.now();
    for (const group of groups.values()) {
      let next = 0;
      const worker = async () => {
        while (next < group.length) {
          const job = group[next];
          next += 1;
          await runJob(browser, storageState, paths, job).catch((error) => {
            results[`${job.name}-${job.width}x${job.height}`] = { setupError: `JOB ${error.message.slice(0, 300)}`, errors: [] };
          });
          done += 1;
          if (done % 20 === 0) console.log(`${done}/${jobs.length} (${Math.round((Date.now() - started) / 1000)}s)`);
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    }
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

writeFileSync(join(outDir, "metrics.json"), JSON.stringify(results, null, 1));
writeResponsive(results);
printSummary(results);
console.log(`\nScreenshots, metrics.json, responsive.json and responsive-summary.txt: ${outDir}`);

// 1 つの状態 × 1 つの画面幅を撮る
async function runJob(browser, storageState, paths, { name, state, width, height }) {
  const device = deviceOf(width, height);
  const context = await browser.newContext({ viewport: { width, height }, ...device, ...(state.noAuth ? {} : { storageState: (state.account && ACCOUNT_STATES[state.account]) || storageState }) });
  try {
    const dark = name.endsWith("-dark");
    await context.addInitScript((value) => { try { window.localStorage.setItem("halunasu-eye-dark", value); } catch {} }, dark ? "1" : "0");
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text().slice(0, 300)); });
    page.on("pageerror", (error) => errors.push(`PAGEERROR ${error.message.slice(0, 200)}`));
    const target = paths[state.path];
    if (!target) throw new Error(`no path for ${state.path}`);
    await page.goto(baseUrl + target, { waitUntil: "networkidle", timeout: 60_000 }).catch(() => null);
    await page.waitForTimeout(state.noAuth ? 1500 : 2500);
    await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
    let setupError = "";
    if (state.run) {
      try {
        await state.run(page, { width, height, touch: device.hasTouch });
      } catch (error) {
        setupError = error.message.split("\n")[0].slice(0, 240);
      }
    }
    await page.waitForTimeout(300);
    const tag = `${name}-${width}x${height}`;
    // 先に測る（ページ全体のスクショは端末の設定を一度外すので、そのあとはタッチの判定が外れる）
    const metrics = await page.evaluate(metricsScript);
    await page.screenshot({ path: join(outDir, `${tag}.png`) });
    if (FULL) await page.screenshot({ path: join(outDir, `${tag}-full.png`), fullPage: true });
    metrics.errors = errors;
    metrics.setupError = setupError;
    metrics.device = device;
    results[tag] = metrics;
  } finally {
    await context.close();
  }
}

// 主訴・所見の「＋欄を追加」のメニューから欄を開く
async function addChartField(page, name) {
  await page.locator(".add-field-menu > summary").click();
  await page.locator(".add-field-menu").getByRole("button", { name, exact: true }).click();
}

async function openDisplaySettings(page, view) {
  await openUserMenu(page, view);
  await page.getByRole("button", { name: "表示の設定" }).click();
  const dialog = page.getByRole("dialog", { name: "表示の設定" });
  await dialog.waitFor();
  return dialog;
}

// 表示の設定で文字を「大」にして保存し、開き直す（最初の描画から大きい文字になる）
async function setLargeText(page, view) {
  const dialog = await openDisplaySettings(page, view);
  await dialog.getByRole("radio", { name: "大" }).check();
  await dialog.getByRole("button", { name: "保存" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.reload({ waitUntil: "networkidle", timeout: 60_000 }).catch(() => null);
  await page.waitForTimeout(2500);
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
  if (await page.evaluate(() => document.documentElement.dataset.textSize) !== "large") throw new Error("text size is not large after reload");
}

async function openPassword(page, view) {
  await openUserMenu(page, view);
  await page.getByRole("button", { name: "パスワード変更" }).click();
  const dialog = page.getByRole("dialog", { name: "パスワード変更" });
  await dialog.waitFor();
  return dialog;
}

// replicate-2: 行の「…」から項目を開く（その項目がある最初の行）
async function openRowMenuItem(page, label) {
  const rows = page.locator(".rc-row");
  const count = await rows.count();
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    await row.locator("summary").click();
    const item = row.getByRole("menuitem", { name: label, exact: true });
    if (await item.count()) {
      await item.click();
      return;
    }
    await row.locator("summary").click();
  }
  throw new Error(`no row has ${label}`);
}

async function openRowBooking(page) {
  // 今日の予約済の行は［受付］が出て、次回予約は「…」の中
  const row = page.locator(".rc-row", { hasText: "見本 花子" }).first();
  const button = row.getByRole("button", { name: /の次回予約$/u });
  if (await button.count()) await button.click();
  else { await row.locator("summary").click(); await row.getByRole("menuitem", { name: "次回の予約" }).click(); }
  const dialog = page.getByRole("dialog", { name: "予約登録" });
  await dialog.waitFor();
  return dialog;
}

// 指摘を状態ごと・種類ごとにまとめて responsive.json と responsive-summary.txt に書く
function writeResponsive(all) {
  const kinds = ["offViewport", "clipped", "bleed", "unscrollable", "covered", "textOverlap", "ellipsisNoTitle", "tinyText", "tinyTargets"];
  const report = {};
  const lines = [`state${" ".repeat(36)}docX  ${kinds.map((kind) => kind.slice(0, 8).padStart(9)).join("")}  lock  setup`];
  for (const [tag, metrics] of Object.entries(all)) {
    const r = metrics.responsive || {};
    report[tag] = { docOverflowX: r.docOverflowX, docOverflowY: r.docOverflowY, scrollLock: r.scrollLock, setupError: metrics.setupError || "", errors: (metrics.errors || []).slice(0, 5), ...Object.fromEntries(kinds.map((kind) => [kind, r[kind] || []])), coveredByOverlay: r.coveredByOverlay || 0 };
    lines.push(`${tag.padEnd(40)} ${String(r.docOverflowX ?? "-").padStart(5)}  ${kinds.map((kind) => String((r[kind] || []).length).padStart(9)).join("")}  ${r.scrollLock ? "LOCK" : "    "}  ${metrics.setupError ? `ERR ${metrics.setupError.slice(0, 80)}` : ""}`);
  }
  writeFileSync(join(outDir, "responsive.json"), JSON.stringify(report, null, 1));
  writeFileSync(join(outDir, "responsive-summary.txt"), `${lines.join("\n")}\n`);
}

// ログインし、撮影対象のカルテ・患者・文書を用意する（デモの ID は起動ごとに変わる）。
async function prepare(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(baseUrl);
  await page.getByLabel("病院コード").fill(LOCAL_ORGANIZATION_CODE);
  await page.getByLabel("個人ID").fill("director");
  await page.getByLabel("ログイン用パスワード", { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await page.getByLabel("6桁コード").fill(currentLocalTotp());
  await page.getByRole("button", { name: "確認" }).click();
  await page.getByRole("link", { name: "受付画面", exact: true }).click();
  // 過去カルテのあるデモ患者で撮る。未受付なら受付してからカルテを開く。
  const row = page.locator(".rc-row", { hasText: "模擬 和子" });
  await row.waitFor();
  // 予約済ならステータスのメニューで受付中にしてから、氏名を押してカルテを開く（来院済みの行はカルテを作って開く）
  if ((await row.locator("button.rc-status").getAttribute("data-status")) === "booked") {
    await row.locator("button.rc-status").click();
    await row.getByRole("menuitemradio", { name: "受付中", exact: true }).click();
    await row.locator("button.rc-status.is-checked_in").waitFor();
  }
  await row.locator(".rc-name").click();
  await page.waitForURL(/\/encounters\//u);
  const encounterPath = new URL(page.url()).pathname;
  // 検査値は検査ページ（別の画面）で入れるので、撮影用には検査記録を API で入れておく（カルテには読み取りの帯で出る）
  const encounterId = encounterPath.split("/").at(-1);
  await page.getByRole("textbox", { name: "主訴・所見", exact: true }).waitFor();
  await apiCall(page, "GET", `/v1/eye/encounters/${encounterId}`).then((payload) => apiCall(page, "POST", `/v1/eye/encounters/${encounterId}/exam-records`, {
    expectedRevision: payload.encounter.revision,
    values: {
      vision: { far: { od: { uncorrected: "0.9", corrected: "1.2", sphere: -1, cylinder: -0.5, axis: 180 }, os: { uncorrected: "0.3", corrected: "0.6" }, ou: { corrected: "1.2" } } },
      iop: { od: { readings: [14, 15, 14], method: "nct" }, os: { readings: [23, 22, 24], method: "nct" } },
      pupil: { od: { sizeMm: 3, reaction: "brisk" }, os: { sizeMm: 3.5, reaction: "brisk" } },
      binocular: { rapd: "none", alignment: "ortho" }
    }
  }));
  await page.reload();
  await page.getByRole("textbox", { name: "主訴・所見", exact: true }).fill("術後定期検査。右眼のかすみは改善。\n前房清明、IOL 正位。");
  // 病名（病名タブの一覧・編集ダイアログの撮影用）。まだ無ければマスターから主病で 1 件
  await page.getByRole("tab", { name: "病名" }).click();
  if (!(await page.locator(".dx-table").getByRole("button", { name: /を編集$/u }).count())) {
    await page.getByRole("button", { name: "病名を追加" }).click();
    const dxDialog = page.getByRole("dialog", { name: "傷病名新規登録" });
    await dxDialog.getByLabel("傷病名を検索").fill("開放隅角緑内障");
    // 眼は既定なし（選ぶまで登録できない）
    await dxDialog.getByRole("group", { name: /^眼/u }).getByRole("button", { name: "両" }).click();
    await dxDialog.locator(".dx-add-row").filter({ hasText: /^原発開放隅角緑内障/u }).first().getByRole("button", { name: "主病" }).click();
    await dxDialog.getByText(/登録しました/u).waitFor();
    await dxDialog.getByRole("button", { name: "閉じる" }).click();
  }
  await page.getByRole("tab", { name: /^診療履歴/u }).click();
  // 眼別の所見（従来の欄）・説明・同意。撮影で見えるように入れておく
  // 前回から写った所見があれば眼別の所見は畳んだまま出ている（空なら「＋欄を追加」の中）
  if (await page.locator('.add-field-menu [data-open="eyes"]').count()) await addChartField(page, "眼別の所見");
  else await page.locator("#field-eyes > summary").click();
  if (await page.getByRole("button", { name: "C/D 比", exact: true }).count()) await page.getByRole("button", { name: "C/D 比", exact: true }).click();
  await page.getByLabel("右眼 C/D 比").fill("0.6");
  await page.getByLabel("左眼 C/D 比").fill("0.7");
  if (await page.getByRole("button", { name: "その他", exact: true }).count()) await page.getByRole("button", { name: "その他", exact: true }).click();
  await page.getByLabel("右眼 その他", { exact: true }).fill("眼瞼・涙器 異常なし");
  await addChartField(page, "説明・同意");
  await page.getByRole("button", { name: "散瞳後の注意" }).click();
  await page.getByLabel("説明した相手").selectOption("patient");
  await page.getByLabel("同意", { exact: true }).selectOption("not_required");
  // 処方（右のオーダーで探して入れる）と眼鏡処方（詳細つき）。処方箋の紙面の撮影用
  await page.getByRole("tab", { name: "投薬" }).click();
  await page.getByLabel("オーダーを検索").fill("チモロール");
  await page.locator(".order-item").filter({ hasText: /チモロール/u }).first().click();
  await page.getByLabel("オーダーを検索").fill("");
  await page.getByRole("tab", { name: "眼鏡・CL" }).click();
  await page.getByRole("button", { name: /眼鏡処方箋/u }).click();
  await page.getByLabel("用途").selectOption("far");
  await page.getByLabel("右眼 S", { exact: true }).fill("-2");
  await page.getByLabel("右眼 C", { exact: true }).fill("-0.5");
  await page.getByLabel("右眼 Ax", { exact: true }).fill("180");
  await page.getByLabel("左眼 S", { exact: true }).fill("-1.5");
  await page.getByLabel("瞳孔間距離").fill("62");
  await page.getByRole("button", { name: /詳細（素材・コート・カラー・装用方法）/u }).click();
  await page.getByLabel("素材", { exact: true }).selectOption("organic");
  await page.getByLabel("コート", { exact: true }).fill("UVカット");
  await page.getByLabel("カラー", { exact: true }).fill("グレー 15%");
  await page.getByLabel("装用方法", { exact: true }).selectOption("as_needed");
  await page.getByText("今回眼鏡処方箋を発行する").click();
  // 眼鏡処方は幅の広い窓（ux2 #87）。閉じてから続ける
  await page.getByRole("dialog", { name: "眼鏡処方" }).getByRole("button", { name: "閉じる" }).click();
  await page.getByText("保存済み").waitFor({ timeout: 15_000 });
  const patientHref = await page.locator('a[href^="/patients/"]').first().getAttribute("href");
  // 文書は左の「ファイル」タブから作る
  await page.getByRole("tab", { name: "ファイル" }).click();
  await page.locator(".cl-files-tools .cl-menu > summary").filter({ hasText: "文書作成" }).click();
  await page.getByRole("button", { name: "紹介状を作成" }).click();
  await page.waitForURL(/\/documents\//u);
  const documentPath = new URL(page.url()).pathname;
  await page.getByLabel("宛先 医療機関").fill("県立中央病院");
  await page.waitForTimeout(2500);
  // 確定済みのカルテ（版履歴・次へ の受付の状態の撮影用）は会計連携の準備で作る。受付一覧の会計待・会計済の行もここで入る
  const billingIds = wants("billing") || wants("editor") || wants("reception") ? await seedBilling(page) : [];
  if (wants("settings")) await seedSettings(page);
  if (wants("settings-report")) await seedReport(page);
  const receptionIds = wants("reception") ? await seedReceptionRep2(page) : {};
  const approvalIds = wants("approval") || wants("billing") || wants("settings") ? await seedApproval(browser, page) : {};
  if (wants("patient") || wants("images")) await uploadSampleImages(page, patientHref);
  if (wants("patient")) await seedIol(page, patientHref);
  const storageState = await context.storageState();
  await context.close();
  return {
    storageState,
    paths: {
      login: "/",
      home: "/",
      reception: "/reception",
      schedule: "/reception/schedule",
      receptionPrintBooking: receptionIds.booked ? `/reception/print/${receptionIds.booked}?kind=booking&memo=1` : "/reception",
      receptionPrintVisit: receptionIds.visit ? `/reception/print/${receptionIds.visit}?kind=visit` : "/reception",
      receptionDisplay: "/reception/display",
      patient: patientHref,
      images: `${patientHref}/images`,
      editor: encounterPath,
      finalized: billingIds[2] ? `/encounters/${billingIds[2]}` : encounterPath,
      exam: `${encounterPath}/exam`,
      optical: `${encounterPath}/optical`,
      document: documentPath,
      documentPrint: `${documentPath}/print`,
      encounterPrint: `${encounterPath}/print`,
      billing: "/billing",
      settings: "/settings",
      settingsUsers: "/settings#users",
      settingsSets: "/settings#sets",
      settingsPhrases: "/settings#phrases",
      settingsChartTemplates: "/settings#chart-templates",
      settingsDrugs: "/settings#drugs",
      settingsExport: "/settings#export",
      settingsAudit: "/settings#audit",
      settingsHours: "/settings#hours",
      settingsLabels: "/settings#labels",
      settingsLab: "/settings#lab",
      settingsTemplates: "/settings#templates",
      settingsPrint: "/settings#print",
      settingsOther: "/settings#other",
      settingsReport: "/settings#report",
      approvalPending: approvalIds.pending ? `/encounters/${approvalIds.pending}` : encounterPath,
      approvalReturned: approvalIds.returned ? `/encounters/${approvalIds.returned}` : encounterPath,
      approvalPatient: approvalIds.patientId ? `/patients/${approvalIds.patientId}` : patientHref,
      approvalPrint: approvalIds.pending ? `/encounters/${approvalIds.pending}/print` : `${encounterPath}/print`,
      settingsApproval: "/settings#approval",
      settingsRanges: "/settings#ranges"
    }
  };
}

// ---- replicate-2（受付）の撮影用データ: 患者マーク・受付のラベルと場所・診察待の番号。予約票・受付票の受付 ID を返す ----
async function seedReceptionRep2(page) {
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const { appointments } = await apiCall(page, "GET", `/v1/eye/appointments?date=${today}`);
  const booked = appointments.find((item) => item.status === "booked" && item.patientId);
  const arrived = appointments.filter((item) => item.queueNumber && item.patientId && !["cancelled", "done"].includes(item.status));
  const marked = [...new Set(appointments.filter((item) => item.patientId).map((item) => item.patientId))].slice(0, 3);
  const sets = [["wheelchair", "hearing"], ["caution"], ["child", "documents"]];
  for (const [index, patientId] of marked.entries()) {
    await apiCall(page, "PUT", `/v1/eye/patients/${patientId}/marks`, { expectedRevision: 0, marks: sets[index] }).catch(() => null);
  }
  if (booked) await apiCall(page, "PATCH", `/v1/eye/appointments/${booked.appointmentId}/reception`, { expectedRevision: booked.revision, receptionLabels: ["紹介状あり"] }).catch(() => null);
  const visit = arrived[0];
  if (visit) {
    const moved = await apiCall(page, "POST", `/v1/eye/appointments/${visit.appointmentId}/status`, { expectedRevision: visit.revision, status: "checked_in" }).catch(() => null);
    const current = moved?.appointment || visit;
    await apiCall(page, "PATCH", `/v1/eye/appointments/${visit.appointmentId}/reception`, { expectedRevision: current.revision, location: "darkroom", receptionLabels: ["散瞳予定"] }).catch(() => null);
  }
  for (const item of arrived.slice(1, 3)) {
    await apiCall(page, "POST", `/v1/eye/appointments/${item.appointmentId}/status`, { expectedRevision: item.revision, status: "waiting_doctor" }).catch(() => null);
  }
  return { booked: booked?.appointmentId || "", visit: visit?.appointmentId || "" };
}

// 撮影用の診療時間（この画面だけ API の応答を差し替える。ほかの状態の撮影には影響しない）:
// 15 分枠、月火木金 9:00〜12:30・14:30〜18:00、水・土は午前だけ、日曜は休診
function auditClinicHours() {
  return {
  slotMinutes: 15,
  days: {
    mon: [{ from: "09:00", to: "12:30" }, { from: "14:30", to: "18:00" }],
    tue: [{ from: "09:00", to: "12:30" }, { from: "14:30", to: "18:00" }],
    wed: [{ from: "09:00", to: "12:30" }],
    thu: [{ from: "09:00", to: "12:30" }, { from: "14:30", to: "18:00" }],
    fri: [{ from: "09:00", to: "12:30" }, { from: "14:30", to: "18:00" }],
    sat: [{ from: "09:00", to: "12:30" }],
    sun: [],
    holiday: []
  },
  note: "日曜・祝日は休診"
  };
}
async function withAuditClinicHours(page) {
  // 診療時間は /bootstrap の clinicConfig から読む（#102）。本物の応答の診療時間だけを差し替える
  await page.route(/\/v1\/eye\/bootstrap$/u, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, clinicConfig: { ...(body.clinicConfig || {}), clinicHours: auditClinicHours() } } });
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".bk-day-head.is-closed").first().waitFor();
}

// ---- replicate-2（approval）の撮影用データ ----
// 承認を使う設定にし、院長を承認者・医師を「承認が必要」にする。医師のログインで 2 人分のカルテを確定し（承認待ち）、
// 1 件は院長が差し戻す。医師のログイン状態は account: "doctor" の状態で使う。
async function seedApproval(browser, page) {
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const config = await apiCall(page, "GET", "/v1/eye/clinic-config/approval");
  if (!config.value?.enabled) await apiCall(page, "PUT", "/v1/eye/clinic-config/approval", { expectedRevision: config.revision, value: { enabled: true } });
  const { staff } = await apiCall(page, "GET", "/v1/eye/staff-profiles");
  const director = staff.find((item) => item.loginId === "director");
  const doctor = staff.find((item) => item.loginId === "doctor");
  if (!director || !doctor) return {};
  await apiCall(page, "PUT", `/v1/eye/staff-profiles/${director.memberId}`, { approver: true });
  await apiCall(page, "PUT", `/v1/eye/staff-profiles/${doctor.memberId}`, { requiresApproval: true });

  const doctorContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const doctorPage = await doctorContext.newPage();
  await doctorPage.goto(baseUrl);
  await doctorPage.getByLabel("個人ID").waitFor();
  if (await doctorPage.getByLabel("病院コード").count()) await doctorPage.getByLabel("病院コード").fill(LOCAL_ORGANIZATION_CODE);
  await doctorPage.getByLabel("個人ID").fill("doctor");
  await doctorPage.getByLabel("ログイン用パスワード", { exact: true }).fill(LOCAL_PASSWORD);
  await doctorPage.getByRole("button", { name: "ログイン", exact: true }).click();
  await doctorPage.getByLabel("6桁コード").fill(currentLocalTotp());
  await doctorPage.getByRole("button", { name: "確認" }).click();
  await doctorPage.getByRole("heading", { name: "診察", exact: true }).waitFor();
  const make = async (displayName, kana, number, content, iop) => {
    const { patient } = await apiCall(doctorPage, "POST", "/v1/eye/patients", { displayName, displayNameKana: kana, birthDate: "1998-04-12", sex: "female", primaryPatientNumber: number });
    const created = await apiCall(doctorPage, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: today, visitType: "revisit" });
    const encounterId = created.encounter.encounterId;
    let current = await apiCall(doctorPage, "POST", `/v1/eye/encounters/${encounterId}/exam-records`, {
      expectedRevision: created.encounter.revision,
      values: {
        vision: { far: { od: { uncorrected: "0.4", corrected: "1.2" }, os: { uncorrected: "0.5", corrected: "0.8" } } },
        iop: { od: { readings: iop[0], method: "nct" }, os: { readings: iop[1], method: "nct" } }
      }
    });
    current = await apiCall(doctorPage, "PATCH", `/v1/eye/encounters/${encounterId}`, { expectedRevision: current.encounter.revision, sections: content });
    await apiCall(doctorPage, "POST", `/v1/eye/encounters/${encounterId}/finalize`, { expectedRevision: current.encounter.revision });
    return { encounterId, patientId: patient.patientId };
  };
  const pending = await make("研修 春香", "ケンシュウ ハルカ", "AP101", { chiefComplaint: "右眼の充血。昨日から。", plan: "抗菌点眼を開始し 1 週間後に再診" }, [[16, 17, 16], [22, 23, 22]]);
  const returned = await make("研修 夏美", "ケンシュウ ナツミ", "AP102", { chiefComplaint: "視力低下の精査", plan: "OCT 予定" }, [[14, 14, 15], [15, 15, 15]]);
  ACCOUNT_STATES.doctor = await doctorContext.storageState();
  await doctorContext.close();
  const view = await apiCall(page, "GET", `/v1/eye/encounters/${returned.encounterId}`);
  await apiCall(page, "POST", `/v1/eye/encounters/${returned.encounterId}/return`, { expectedRevision: view.encounter.revision, version: view.encounter.versionCount, comment: "視力低下の経過（いつから・片眼か）と眼底所見を追記してください。" });
  return { pending: pending.encounterId, returned: returned.encounterId, patientId: pending.patientId };
}

// 画面の中から eye-api を呼ぶ（ログインの Cookie と CSRF をそのまま使う）。
// 経営データ集計: 期間を月初から 1 日ずらして集計し、日別の最初の行を押して受付へ。押す前の期間（開始日・終了日の欄の値）を返す
async function runReportAndOpenDay(page) {
  const from = page.getByLabel("集計の開始日");
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const start = `${today.slice(0, 8)}01` === today ? today : `${today.slice(0, 8)}02`;
  await from.fill(start.replaceAll("-", "/"));
  await from.press("Tab");
  await page.getByRole("button", { name: "集計する" }).click();
  await page.getByRole("region", { name: "集計の結果" }).waitFor();
  const before = [await from.inputValue(), await page.getByLabel("集計の終了日").inputValue()];
  // 来院のある日の行（来院の列が 0 でない最初の行）
  const row = page.locator(".report-days tbody tr").filter({ has: page.locator("td:nth-child(3)", { hasNotText: /^0$/u }) }).first();
  await row.locator("td").nth(2).click();
  await page.waitForURL(/\/reception\?date=/u);
  await page.waitForTimeout(1200);
  return before;
}

// 経営データ集計の撮影用に、本日の予約を 3 件まで 受付中 → 診察中 にする（待ち時間の中央値が出るように）
async function seedReport(page) {
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const { appointments } = await apiCall(page, "GET", `/v1/eye/appointments?date=${today}`);
  for (const visit of appointments.filter((item) => item.status === "booked" && item.patientId).slice(0, 3)) {
    const arrived = (await apiCall(page, "POST", `/v1/eye/appointments/${visit.appointmentId}/status`, { expectedRevision: visit.revision, status: "checked_in" }).catch(() => null))?.appointment;
    if (arrived) await apiCall(page, "POST", `/v1/eye/appointments/${arrived.appointmentId}/status`, { expectedRevision: arrived.revision, status: "in_consult" }).catch(() => null);
  }
}

async function apiCall(page, method, path, body) {
  return page.evaluate(async ({ method, path, body }) => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
    const response = await fetch(`/api/eye${path}`, { method, credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: body ? JSON.stringify(body) : undefined });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${method} ${path} ${response.status} ${JSON.stringify(payload).slice(0, 200)}`);
    return payload;
  }, { method, path, body });
}

// 会計連携の撮影用に、本日の確定カルテを状態ごとに用意する（未連携 2・連携済み 1・要再連携 1・修正中 1）。
async function seedBilling(page) {
  const result = await page.evaluate(async () => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
    const call = async (method, path, body) => {
      const response = await fetch(`/api/eye${path}`, { method, credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: body ? JSON.stringify(body) : undefined });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`${method} ${path} ${response.status} ${JSON.stringify(payload).slice(0, 200)}`);
      return payload;
    };
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const order = (code, name) => ({ orderId: code, code, name, kind: "exam", eye: "ou", status: "performed" });
    const drop = (name, timesPerDay, quantity = 1) => ({ kind: "eye_drop", name, eye: "ou", timesPerDay, quantity, unit: "本", route: "outside" });
    const people = [
      { displayName: "会計 一郎", displayNameKana: "カイケイ イチロウ", birthDate: "1952-05-01", sex: "male", primaryPatientNumber: "D021",
        content: { diagnoses: [{ name: "原発開放隅角緑内障", eye: "ou" }], orders: [order("va", "視力検査"), order("iop", "眼圧検査"), order("oct_disc", "OCT（視神経乳頭）")], prescriptions: [drop("ラタノプロスト点眼液0.005%", 1, 2), drop("チモロールマレイン酸塩点眼液0.5%", 2)] } },
      { displayName: "連携 花子", displayNameKana: "レンケイ ハナコ", birthDate: "1990-08-12", sex: "female", primaryPatientNumber: "D022",
        content: { diagnoses: [{ name: "アレルギー性結膜炎", eye: "ou" }], orders: [order("va", "視力検査"), order("slit", "細隙灯顕微鏡検査")], prescriptions: [drop("オロパタジン点眼液0.1%", 4)] } },
      { displayName: "済 次郎", displayNameKana: "スミ ジロウ", birthDate: "1968-01-20", sex: "male", primaryPatientNumber: "D023",
        content: { orders: [order("va", "視力検査")], prescriptions: [] } },
      { displayName: "再送 恵子", displayNameKana: "サイソウ ケイコ", birthDate: "1949-11-03", sex: "female", primaryPatientNumber: "D014",
        // 薬の名前は公的マスターと同じ全角（画面では半角で出す）
        content: { diagnoses: [{ name: "原発開放隅角緑内障", eye: "ou" }], orders: [order("iop", "眼圧検査"), order("va", "視力検査")], prescriptions: [drop("ラタノプロスト点眼液０．００５％", 1, 2)] } },
      { displayName: "修正 健", displayNameKana: "シュウセイ ケン", birthDate: "1946-04-10", sex: "male", primaryPatientNumber: "D030",
        content: { orders: [order("iop", "眼圧検査")], prescriptions: [drop("ブリモニジン点眼液0.1%", 2)] } }
    ];
    const ids = [];
    for (const person of people) {
      const { content, ...patientInput } = person;
      const { patient } = await call("POST", "/v1/eye/patients", patientInput);
      const created = await call("POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: today, visitType: "revisit", content });
      const id = created.encounter.encounterId;
      const confirmed = await call("POST", `/v1/eye/encounters/${id}/exam-confirm`, { expectedRevision: created.encounter.revision, eye: "both" });
      const finalized = await call("POST", `/v1/eye/encounters/${id}/finalize`, { expectedRevision: confirmed.encounter.revision });
      ids.push(finalized.encounter);
    }
    // 受付（会計待・会計済）も作って、受付番号と受付状態の列を埋める
    for (const [index, status] of [[0, "checkout"], [1, "checkout"], [2, "done"]]) {
      const { appointment } = await call("POST", "/v1/eye/appointments", { date: today, patientId: ids[index].patientId, walkIn: true });
      const arrived = appointment.status === "booked" ? (await call("POST", `/v1/eye/appointments/${appointment.appointmentId}/status`, { expectedRevision: appointment.revision, status: "checked_in" })).appointment : appointment;
      await call("POST", `/v1/eye/appointments/${arrived.appointmentId}/status`, { expectedRevision: arrived.revision, status });
    }
    const [, , done, resend, amending] = ids;
    await call("POST", "/v1/eye/billing/handoffs", { date: today, encounterIds: [done.encounterId, resend.encounterId, amending.encounterId] });
    const amended = await call("POST", `/v1/eye/encounters/${resend.encounterId}/amend`, { expectedRevision: resend.revision, reason: "点眼薬の変更" });
    // 本数だけ変えた薬（変更）と、足した薬（追加）
    const content = { ...amended.encounter.content, prescriptions: [drop("ラタノプロスト点眼液０．００５％", 1, 3), drop("チモロールマレイン酸塩点眼液0.5%", 2, 2)] };
    const patched = await call("PATCH", `/v1/eye/encounters/${resend.encounterId}`, { expectedRevision: amended.encounter.revision, content });
    await call("POST", `/v1/eye/encounters/${resend.encounterId}/finalize`, { expectedRevision: patched.encounter.revision });
    await call("POST", `/v1/eye/encounters/${amending.encounterId}/amend`, { expectedRevision: amending.revision, reason: "処方日数の訂正" });
    // 2026-11-21: 連携できない行（患者番号なし・注射の数量なし）、同じ日の 2 枚目（再計待の患者）、来院前の予約の下書き
    const extra = async (patientInput, content) => {
      const { patient } = await call("POST", "/v1/eye/patients", patientInput);
      const created = await call("POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: today, visitType: "revisit", content });
      const id = created.encounter.encounterId;
      const confirmed = await call("POST", `/v1/eye/encounters/${id}/exam-confirm`, { expectedRevision: created.encounter.revision, eye: "both" });
      await call("POST", `/v1/eye/encounters/${id}/finalize`, { expectedRevision: confirmed.encounter.revision });
      return patient;
    };
    await extra({ displayName: "番号 無子", displayNameKana: "バンゴウ ナコ", birthDate: "1980-02-02", sex: "female", primaryPatientNumber: "" }, { orders: [order("va", "視力検査")], prescriptions: [] });
    await extra({ displayName: "注射 数男", displayNameKana: "チュウシャ カズオ", birthDate: "1955-07-07", sex: "male", primaryPatientNumber: "D031" }, { orders: [], prescriptions: [{ kind: "injection", name: "トリアムシノロンアセトニド注", eye: "od", unit: "" }] });
    const visit = (await call("POST", "/v1/eye/appointments", { date: today, patientId: resend.patientId, walkIn: true })).appointment;
    const arrivedVisit = visit.status === "booked" ? (await call("POST", `/v1/eye/appointments/${visit.appointmentId}/status`, { expectedRevision: visit.revision, status: "checked_in" })).appointment : visit;
    await call("POST", `/v1/eye/appointments/${arrivedVisit.appointmentId}/status`, { expectedRevision: arrivedVisit.revision, status: "done" });
    await call("POST", "/v1/eye/encounters", { patientId: resend.patientId, encounterDate: today, visitType: "revisit" });
    const { patient: later } = await call("POST", "/v1/eye/patients", { displayName: "来院 前子", displayNameKana: "ライイン マエコ", birthDate: "1975-03-03", sex: "female", primaryPatientNumber: "D032" });
    await call("POST", "/v1/eye/appointments", { date: today, time: "17:30", patientId: later.patientId });
    await call("POST", "/v1/eye/encounters", { patientId: later.patientId, encounterDate: today, visitType: "revisit" });
    return ids.map((item) => item.encounterId);
  });
  if (result.length !== 5) throw new Error("billing seed failed");
  return result;
}

// 設定の撮影用: 医療機関情報、セットのフォルダ（入れ子）とセット。
async function seedSettings(page) {
  await page.evaluate(async () => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
    const call = async (method, path, body) => {
      const response = await fetch(`/api/eye${path}`, { method, credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: body ? JSON.stringify(body) : undefined });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`${method} ${path} ${response.status} ${JSON.stringify(payload).slice(0, 200)}`);
      return payload;
    };
    const current = await call("GET", "/v1/eye/facility-settings");
    await call("PUT", "/v1/eye/facility-settings", { expectedRevision: current.facilitySettings.revision, name: "医療法人 はるなす会 はるなす眼科クリニック", postalCode: "100-0001", address: "東京都千代田区千代田1-1 はるなすビル2階", phone: "03-1234-5678", fax: "03-1234-5679", founder: "医療法人 はるなす会", administrator: "春那 一郎" });
    const glaucoma = (await call("POST", "/v1/eye/set-folders", { name: "緑内障", sortOrder: 0 })).setFolder;
    const drops = (await call("POST", "/v1/eye/set-folders", { name: "点眼", parentId: glaucoma.folderId, sortOrder: 0 })).setFolder;
    await call("POST", "/v1/eye/set-folders", { name: "白内障", sortOrder: 1 });
    const drop = (name, timesPerDay) => ({ kind: "eye_drop", name, eye: "ou", timesPerDay, quantity: 1, unit: "本", route: "outside" });
    await call("POST", "/v1/eye/order-sets", { name: "緑内障 初回", folderId: drops.folderId, sortOrder: 0, diagnoses: [{ name: "原発開放隅角緑内障", eye: "ou" }], prescriptions: [drop("ラタノプロスト点眼液0.005%", 1)], orders: [{ code: "iop", name: "眼圧検査", kind: "exam", eye: "ou" }] });
    await call("POST", "/v1/eye/order-sets", { name: "緑内障 定期 3か月", folderId: drops.folderId, sortOrder: 1, findingsText: "視野 安定", orders: [{ code: "va", name: "視力検査", kind: "exam", eye: "ou" }, { code: "iop", name: "眼圧検査", kind: "exam", eye: "ou" }] });
    await call("POST", "/v1/eye/order-sets", { name: "視野検査", folderId: glaucoma.folderId, orders: [{ code: "va", name: "視力検査", kind: "exam", eye: "ou" }] });
  });
}

// デモ患者にはファイルがないので、画像の比較を撮るために OCT 2 件と眼底写真 1 件を取り込む。
// ==== replicate-2 eye: IOL 管理・術前検査の撮影用に、右眼の挿入済みと左眼の予定を入れる ====
async function seedIol(page, patientHref) {
  const patientId = patientHref.split("/").filter(Boolean).at(-1);
  const current = await apiCall(page, "GET", `/v1/eye/patients/${patientId}/iol`);
  if (current.iol.records.length) return;
  await apiCall(page, "PUT", `/v1/eye/patients/${patientId}/iol`, {
    expectedRevision: current.iol.revision,
    records: [
      { eye: "od", status: "implanted", model: "SN60WF", manufacturer: "Alcon", lensType: "monofocal", power: 21.5, aConstant: 119, targetRefraction: -0.5, axialLength: 23.45, acd: 3.12, formula: "SRK/T", placement: "bag", surgeryDate: "2026-10-01", surgeon: "院長" },
      { eye: "os", status: "planned", model: "ZCB00", manufacturer: "J&J", lensType: "monofocal", power: 22, aConstant: 119.3, targetRefraction: -0.5, axialLength: 23.2, acd: 3.05, formula: "SRK/T", placement: "bag", surgeryDate: "2026-12-03", note: "右眼の結果を見て度数を最終決定" }
    ]
  });
}

async function uploadSampleImages(page, patientHref) {
  const dir = join(outDir, "fixtures");
  mkdirSync(dir, { recursive: true });
  const samples = [
    { name: "oct-old.png", hue: 0, kind: "oct", eye: "od", daysAgo: 120, title: "OCT 黄斑 右" },
    { name: "oct-new.png", hue: 1, kind: "oct", eye: "od", daysAgo: 21, title: "OCT 黄斑 右" },
    { name: "oct-new-l.png", hue: 2, kind: "oct", eye: "os", daysAgo: 21, title: "OCT 黄斑 左" },
    { name: "fundus.png", hue: 2, kind: "fundus_photo", eye: "ou", daysAgo: 21, title: "眼底写真" },
    // replicate-2 eye: 顔写真（帯・カルテ概要に出る）と、経過の基準の段に並ぶ古い眼底写真
    { name: "fundus-old.png", hue: 1, kind: "fundus_photo", eye: "ou", daysAgo: 120, title: "眼底写真" },
    { name: "face.png", hue: 0, kind: "face_photo", eye: "ou", daysAgo: 300, title: "顔写真" }
  ];
  await page.goto(baseUrl + patientHref);
  for (const sample of samples) {
    const path = join(dir, sample.name);
    writeFileSync(path, samplePng(320, 240, sample.hue));
    await page.getByRole("button", { name: "取込", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("ファイル", { exact: true }).setInputFiles(path);
    await dialog.getByLabel("ファイルの種類").selectOption(sample.kind);
    await dialog.getByLabel("ファイルの眼").selectOption(sample.eye);
    await dialog.getByLabel("検査日").fill(new Date(Date.now() + 9 * 3600000 - sample.daysAgo * 86400000).toISOString().slice(0, 10));
    await dialog.getByLabel("ファイルの題名").fill(sample.title);
    await dialog.getByRole("button", { name: "取り込む", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
  }
}

// 撮影用のダミー画像（同心円の縞模様の PNG）を作る。
function samplePng(width, height, variant) {
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x += 1) {
      const distance = Math.hypot(x - width / 2, y - height / 2);
      const ring = Math.round(distance / (12 + variant * 4)) % 2;
      const base = ring ? 60 : 150;
      row[1 + x * 3] = base + variant * 30;
      row[2 + x * 3] = base;
      row[3 + x * 3] = Math.max(0, base - variant * 30);
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function printSummary(all) {
  console.log("page                       width  overflow  height  targets  <44px  contrastNG  <=13px%  errors");
  for (const [tag, metrics] of Object.entries(all)) {
    if (!metrics.innerWidth) { console.log(`${tag.padEnd(26)} ${metrics.setupError || "no metrics"}`); continue; }
    const sizes = Object.entries(metrics.fontSizesByChars || {});
    const total = sizes.reduce((sum, [, chars]) => sum + chars, 0) || 1;
    const small = sizes.filter(([size]) => Number(size) <= 13).reduce((sum, [, chars]) => sum + chars, 0);
    console.log([
      tag.padEnd(26), String(metrics.innerWidth).padStart(5), (metrics.overflowX ? `+${metrics.scrollWidth - metrics.innerWidth}` : "-").padStart(9),
      String(metrics.scrollHeight).padStart(7), String(metrics.interactiveTotal).padStart(8), String(metrics.under44).padStart(6),
      `${metrics.contrastFails}/${metrics.contrastChecked}`.padStart(11), `${Math.round((small / total) * 100)}%`.padStart(8), String(metrics.errors.length).padStart(7)
    ].join(" "));
  }
}

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch {
    return chromium.launch({ channel: "chrome" });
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

function parseArgs(values) {
  const parsed = new Map();
  for (let index = 0; index < values.length; index += 1) {
    if (!values[index].startsWith("--")) continue;
    const next = values[index + 1];
    if (next === undefined || next.startsWith("--")) parsed.set(values[index].slice(2), "true");
    else {
      parsed.set(values[index].slice(2), next);
      index += 1;
    }
  }
  return parsed;
}
