"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { useGuardedRouter } from "./voice-guard";
import { globalCommands, isPaletteShortcut, matchCommands, mergeCommands, paletteKeyAction, registerCommands, registeredCommands } from "../lib/command-palette";
import { isModalOpen, Modal } from "./modal";
import { openPatientSearch } from "./patient-search";

// 操作検索（#126）。⌘K（Windows は Ctrl+K）で開き、「前回」「眼圧」「検査依頼」「受付」などの名前で操作を探して Enter で実行する。
// 結果にはキーも出す（次からはキーで使えるように）。Esc で閉じて元の欄へ戻る（共通の窓 components/modal.js）。
// 日本語入力の変換中の Enter では実行しない（lib/command-palette.js の paletteKeyAction）。
// どの画面でも画面移動を出し、カルテの画面は usePaletteCommands で自分の操作を足す。
export function CommandPalette({ context }) {
  const router = useGuardedRouter();
  const pathname = usePathname() || "/";
  const [open, setOpen] = useState(false);

  useEffect(() => {
    function onKeyDown(event) {
      if (!isPaletteShortcut(event)) return;
      // ほかの窓が開いているときは、その窓の操作を優先する
      if (isModalOpen() || document.querySelector(".dialog-backdrop")) return;
      event.preventDefault();
      setOpen(true);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!open || typeof document === "undefined") return null;

  // 施設管理の中のページ（#audit など）は、同じ画面にいるときは hash だけ変える（設定画面が hashchange で切り替える）
  const go = (href) => {
    const [path, hash] = href.split("#");
    if (hash && path === pathname) window.location.hash = hash;
    else router.push(href);
  };
  return createPortal(<PaletteDialog context={context} go={go} onClose={() => setOpen(false)} />, document.body);
}

function PaletteDialog({ context, go, onClose }) {
  const [commands] = useState(() => mergeCommands(globalCommands(context, { go, search: () => openPatientSearch() }), registeredCommands()));
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const listRef = useRef(null);
  const results = useMemo(() => matchCommands(commands, query), [commands, query]);
  const current = results[Math.min(active, results.length - 1)] || null;

  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => {
    listRef.current?.querySelector("[aria-selected='true']")?.scrollIntoView({ block: "nearest" });
  }, [active, results]);

  function run(command) {
    if (!command) return;
    onClose();
    // 窓を閉じて元の欄へフォーカスが戻ったあとに実行する（実行した操作がフォーカスを動かせるように）
    setTimeout(() => command.run(), 0);
  }

  function onKeyDown(event) {
    const action = paletteKeyAction(event);
    if (!action) return;
    event.preventDefault();
    if (action === "run") run(current);
    else if (results.length) setActive((index) => (index + (action === "down" ? 1 : -1) + results.length) % results.length);
  }

  const optionId = (index) => `${listId}-${index}`;
  return (
    <Modal className="dialog cmdk" label="操作を探す" onClose={onClose}>
      <input
        aria-activedescendant={current ? optionId(results.indexOf(current)) : undefined}
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded="true"
        aria-label="操作を探す"
        autoComplete="off"
        autoFocus
        className="input cmdk-input"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder="操作を探す（例：前回・眼圧・検査依頼・受付）"
        role="combobox"
        type="text"
        value={query}
      />
      {results.length ? (
        <ul className="cmdk-list" id={listId} ref={listRef} role="listbox">
          {results.map((command, index) => (
            <li
              aria-selected={command === current}
              className="cmdk-item"
              id={optionId(index)}
              key={command.id}
              onClick={() => run(command)}
              onMouseMove={() => { if (active !== index) setActive(index); }}
              role="option"
            >
              <span className="cmdk-label">{command.label}</span>
              <span className="cmdk-group">{command.group}</span>
              {command.keys?.length ? <span className="cmdk-keys">{command.keys.map((key) => <kbd key={key}>{key}</kbd>)}</span> : null}
            </li>
          ))}
        </ul>
      ) : <p className="cmdk-empty muted">「{query}」に合う操作はありません。</p>}
      <p className="cmdk-foot muted small">↑↓ で選んで Enter で実行・Esc で閉じる</p>
    </Modal>
  );
}

// 画面の操作を操作検索に足す。getCommands は開いたときに呼ぶ（いつも最新の画面の状態で動く）。
export function usePaletteCommands(source, getCommands) {
  const ref = useRef(getCommands);
  ref.current = getCommands;
  useEffect(() => registerCommands(source, () => ref.current()), [source]);
}
