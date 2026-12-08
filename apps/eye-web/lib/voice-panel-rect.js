"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// 録音の窓の位置と大きさ（2026-12-08 オーナー要望: 画面の中で動かせる・決まった範囲で縦横の大きさを変えられる）。
// 窓は右下を基準に置く（right・bottom は画面の右端・下端からの距離）。height が null なら中身に合わせる（上限あり）。
// 位置と大きさはこの端末に覚えておく（録音中の窓と下書きの窓で同じものを使う）。
// 640px 以下の画面は下からの引き出しなので、動かさない（CSS が置き場所を決める）。
export const PANEL_LIMITS = Object.freeze({ minWidth: 340, maxWidth: 900, minHeight: 220, margin: 8, defaultWidth: 480 });
const STORAGE_KEY = "halunasu.eye.voicePanelRect";
const NARROW_QUERY = "(max-width: 640px)";

// 画面の中に収まるように直す。view は { width, height, top（上の帯の下端）, bottom（下の操作帯の高さ）}
export function clampPanelRect(rect, view) {
  const { minWidth, maxWidth, minHeight, margin } = PANEL_LIMITS;
  const availWidth = Math.max(minWidth, view.width - margin * 2);
  const availHeight = Math.max(minHeight, view.height - view.top - view.bottom - margin * 2);
  const width = Math.round(Math.min(Math.max(rect.width, minWidth), maxWidth, availWidth));
  const height = rect.height === null || rect.height === undefined ? null : Math.round(Math.min(Math.max(rect.height, minHeight), availHeight));
  const right = Math.round(Math.min(Math.max(rect.right, margin), view.width - width - margin));
  // 下端は下の操作帯より上。上端は上の帯より下（高さが決まっていなければ最小の高さで考える）
  const minBottom = view.bottom + margin;
  const maxBottom = view.height - view.top - (height ?? minHeight) - margin;
  const bottom = Math.round(Math.min(Math.max(rect.bottom, minBottom), Math.max(minBottom, maxBottom)));
  return { right: Math.max(margin, right), bottom, width, height };
}

// 窓の今の上端から下の操作帯までの、中身に合わせるときの高さの上限
export function panelMaxHeight(rect, view) {
  return Math.max(PANEL_LIMITS.minHeight, view.height - view.top - rect.bottom - PANEL_LIMITS.margin);
}

function readView() {
  const style = getComputedStyle(document.documentElement);
  const px = (name, fallback) => {
    const value = parseFloat(style.getPropertyValue(name));
    return Number.isFinite(value) ? value : fallback;
  };
  return { width: window.innerWidth, height: window.innerHeight, top: px("--nav-h", 40), bottom: px("--actionbar-h", 72) };
}

function defaultRect(view) {
  return { right: 16, bottom: view.bottom + 12, width: PANEL_LIMITS.defaultWidth, height: null };
}

function loadRect() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "null");
    if (saved && Number.isFinite(saved.right) && Number.isFinite(saved.bottom) && Number.isFinite(saved.width)) {
      return { right: saved.right, bottom: saved.bottom, width: saved.width, height: Number.isFinite(saved.height) ? saved.height : null };
    }
  } catch {
    // 読めなければ既定の位置
  }
  return null;
}

function saveRect(rect) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(rect));
  } catch {
    // 保存できなくても動かせる
  }
}

// 窓を動かす・大きさを変えるための値と手。style は section に当てる。
// startMove: 見出しの pointerdown。startResize(edge): 縁・角のつまみの pointerdown（edge は left・right・top・bottom と、その組み合わせ "top-left" など）。
// 引っぱった縁だけが動き、反対の縁は動かない。
export function useFloatingPanel() {
  const [rect, setRect] = useState(null);
  const [narrow, setNarrow] = useState(false);
  const dragRef = useRef(null);

  useEffect(() => {
    const query = window.matchMedia(NARROW_QUERY);
    const update = () => {
      setNarrow(query.matches);
      const view = readView();
      setRect((current) => clampPanelRect(current || loadRect() || defaultRect(view), view));
    };
    update();
    query.addEventListener?.("change", update);
    window.addEventListener("resize", update);
    return () => {
      query.removeEventListener?.("change", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  // 下の通知（トースト）を窓に重ねないよう、窓の幅を画面全体に知らせる
  useEffect(() => {
    if (!rect || narrow) return undefined;
    const root = document.documentElement;
    root.style.setProperty("--voice-panel-w", `${rect.width}px`);
    root.style.setProperty("--voice-panel-right", `${rect.right}px`);
    return () => {
      root.style.removeProperty("--voice-panel-w");
      root.style.removeProperty("--voice-panel-right");
    };
  }, [rect, narrow]);

  const begin = useCallback((event, mode) => {
    if (narrow || !rect || event.button !== 0) return;
    // 見出しのボタンを押したときは動かさない
    if (mode === "move" && event.target.closest("button, a, input, select, textarea")) return;
    event.preventDefault();
    const panel = event.currentTarget.closest(".voice-panel");
    const measured = panel?.getBoundingClientRect();
    dragRef.current = { mode, x: event.clientX, y: event.clientY, start: { ...rect, height: rect.height ?? (measured ? measured.height : PANEL_LIMITS.minHeight) }, autoHeight: rect.height === null };
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    const onMove = (moveEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dx = moveEvent.clientX - drag.x;
      const dy = moveEvent.clientY - drag.y;
      const next = { ...drag.start };
      if (drag.mode === "move") {
        next.right = drag.start.right - dx;
        next.bottom = drag.start.bottom - dy;
        if (drag.autoHeight) next.height = null;
      } else {
        const { minWidth, maxWidth, minHeight } = PANEL_LIMITS;
        const fitWidth = (value) => Math.min(Math.max(value, minWidth), maxWidth);
        const fitHeight = (value) => Math.max(value, minHeight);
        if (drag.mode.includes("left")) next.width = fitWidth(drag.start.width - dx);
        if (drag.mode.includes("right")) {
          next.width = fitWidth(drag.start.width + dx);
          next.right = drag.start.right - (next.width - drag.start.width);
        }
        if (drag.mode.includes("top")) next.height = fitHeight(drag.start.height - dy);
        if (drag.mode.includes("bottom")) {
          next.height = fitHeight(drag.start.height + dy);
          next.bottom = drag.start.bottom - (next.height - drag.start.height);
        }
        if (!drag.mode.includes("top") && !drag.mode.includes("bottom") && drag.autoHeight) next.height = null;
      }
      setRect(clampPanelRect(next, readView()));
    };
    const onUp = () => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onUp);
      dragRef.current = null;
      setRect((current) => {
        if (current) saveRect(current);
        return current;
      });
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onUp);
  }, [narrow, rect]);

  // 既定の位置と大きさに戻す（見出しをダブルクリック）
  const reset = useCallback((event) => {
    if (narrow || event?.target?.closest?.("button, a, input, select, textarea")) return;
    const next = clampPanelRect(defaultRect(readView()), readView());
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // 消せなくても戻す
    }
    setRect(next);
  }, [narrow]);

  const style = !rect || narrow ? undefined : {
    right: `${rect.right}px`,
    bottom: `${rect.bottom}px`,
    width: `${rect.width}px`,
    ...(rect.height === null ? { maxHeight: `${panelMaxHeight(rect, readView())}px` } : { height: `${rect.height}px`, maxHeight: "none" })
  };
  return {
    style,
    movable: Boolean(rect) && !narrow,
    startMove: (event) => begin(event, "move"),
    startResize: (edge) => (event) => begin(event, edge),
    reset
  };
}
