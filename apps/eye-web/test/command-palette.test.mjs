import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chartCommands, globalCommands, isPaletteShortcut, matchCommands, mergeCommands, normalizeQuery, OPEN_DO_EVENT, paletteKeyAction, registerCommands, registeredCommands, requestDo } from "../lib/command-palette.js";

// #126: 操作検索（⌘K）
const LEFT_TABS = [{ id: "history", label: "診療履歴", keyLabel: "Shift+7" }, { id: "exam", label: "検査結果", keyLabel: "Shift+6" }];
const CATEGORIES = [{ id: "drug", label: "投薬", key: "3" }, { id: "procedure", label: "処置", key: "5" }];
const noop = () => {};
const run = { save: noop, next: noop, send: noop, examRequest: noop, attach: noop, diagnosis: noop, help: noop, openLeft: noop, openCategory: noop, go: noop, search: noop, do: noop };

function allCommands(context = { canManageSettings: true }) {
  return mergeCommands(globalCommands(context, { go: noop, search: noop }), chartCommands({ leftTabs: LEFT_TABS, categories: CATEGORIES, run, can: { canWriteDocuments: true, canEditDiagnoses: true } }));
}
const ids = (list) => list.map((item) => item.id);

test("Japanese words find the operation, with its key", () => {
  const commands = allCommands();
  const previous = matchCommands(commands, "前回");
  assert.equal(previous[0].id, "chart-do");
  assert.deepEqual(previous[0].keys, ["D"]);
  assert.ok(ids(previous).includes("left-history"));
  const pressure = ids(matchCommands(commands, "眼圧"));
  assert.ok(pressure.includes("left-exam") && pressure.includes("chart-exam-request"));
  assert.equal(matchCommands(commands, "検査依頼")[0].id, "chart-exam-request");
  const reception = matchCommands(commands, "受付");
  assert.equal(reception[0].id, "nav-reception");
  assert.deepEqual(reception[0].keys, ["U"], "on the chart the reception move shows its key U");
  assert.deepEqual(matchCommands(commands, "存在しない操作"), []);
});

test("matching ignores width, case and katakana/hiragana, and needs every word", () => {
  assert.equal(normalizeQuery("ＤＯ"), "do");
  assert.equal(normalizeQuery("カルテ"), "かるて");
  const commands = allCommands();
  assert.equal(matchCommands(commands, "do")[0].id, "chart-do");
  assert.ok(ids(matchCommands(commands, "施設管理 操作記録")).includes("settings-audit"));
  assert.deepEqual(ids(matchCommands(commands, "施設管理 眼圧")), []);
});

test("navigation works on every screen; settings pages follow the permission", () => {
  const admin = ids(globalCommands({ canManageSettings: true }, { go: noop, search: noop }));
  for (const id of ["nav-reception", "nav-list", "nav-schedule", "nav-billing", "patient-search", "settings-facility", "settings-report"]) assert.ok(admin.includes(id), id);
  const setsOnly = ids(globalCommands({ canManageSets: true }, { go: noop, search: noop }));
  assert.deepEqual(setsOnly.filter((id) => id.startsWith("settings-")), ["settings-sets"]);
  assert.equal(ids(globalCommands({}, { go: noop, search: noop })).some((id) => id.startsWith("settings-")), false);
  const hrefs = [];
  globalCommands({ canManageSettings: true }, { go: (href) => hrefs.push(href), search: noop }).find((item) => item.id === "settings-audit").run();
  assert.deepEqual(hrefs, ["/settings#audit"]);
});

test("Enter while the IME is composing does nothing; Enter otherwise runs", () => {
  assert.equal(paletteKeyAction({ key: "Enter", isComposing: true }), null);
  assert.equal(paletteKeyAction({ key: "Enter", keyCode: 229 }), null);
  assert.equal(paletteKeyAction({ key: "Enter", nativeEvent: { isComposing: true } }), null);
  assert.equal(paletteKeyAction({ key: "Enter" }), "run");
  assert.equal(paletteKeyAction({ key: "ArrowDown" }), "down");
  assert.equal(paletteKeyAction({ key: "ArrowUp" }), "up");
  assert.equal(paletteKeyAction({ key: "a" }), null);
});

test("⌘K and Ctrl+K open it; plain K (send on the chart) does not", () => {
  assert.equal(isPaletteShortcut({ key: "k", metaKey: true }), true);
  assert.equal(isPaletteShortcut({ key: "K", ctrlKey: true }), true);
  assert.equal(isPaletteShortcut({ key: "k" }), false);
  assert.equal(isPaletteShortcut({ key: "k", metaKey: true, shiftKey: true }), false);
  assert.equal(isPaletteShortcut({ key: "k", ctrlKey: true, isComposing: true }), false);
});

test("screens register their own commands and remove them when they leave", () => {
  const off = registerCommands("chart-test", () => [{ id: "x", label: "テスト" }]);
  assert.ok(ids(registeredCommands()).includes("x"));
  off();
  assert.equal(ids(registeredCommands()).includes("x"), false);
});

test("Do is a signal another part answers; without an answer it opens the history tab", () => {
  const target = new EventTarget();
  let fallback = 0;
  assert.equal(requestDo(() => { fallback += 1; }, target), false);
  assert.equal(fallback, 1);
  target.addEventListener(OPEN_DO_EVENT, (event) => event.preventDefault());
  assert.equal(requestDo(() => { fallback += 1; }, target), true);
  assert.equal(fallback, 1);
});

// OS の音声入力は音声を海外のクラウドへ送るため、ヘルプで案内しない（#130）
test("help lists ⌘K and no OS dictation line", () => {
  const nav = readFileSync(new URL("../components/site-nav.js", import.meta.url), "utf8");
  const dialogs = readFileSync(new URL("../components/encounter-dialogs.js", import.meta.url), "utf8");
  assert.match(nav, /⌘K \/ Ctrl\+K/u);
  assert.doesNotMatch(nav, /音声入力|voiceNote/u);
  assert.match(dialogs, /"⌘\/Ctrl\+K", "操作を名前で探す"/u);
  assert.doesNotMatch(dialogs, /VOICE_INPUT_NOTE|音声入力/u);
});
