"use client";

import { useEffect, useState } from "react";
import { CloseIcon } from "./chart-icons";

// 数秒で消える成功の通知（緑）。画面を移っても消えないよう、レイアウト（app/layout.js）に 1 つだけ置く。
// 例: 検査終了で受付一覧へ移ったあとに「○○さんを診察待ちにしました」と出す。
// showFlash(text) はどの画面からでも呼べる。表示中に次を呼ぶと置き換える。

const DURATION_MS = 4000;
const listeners = new Set();
let pending = null;

export function showFlash(text) {
  const flash = text ? { text: String(text), id: `${Date.now()}-${Math.random()}` } : null;
  if (!listeners.size) {
    // まだ置かれていない（読み込み直後など）。置かれたときに出す
    pending = flash;
    return;
  }
  for (const listener of listeners) listener(flash);
}

export function FlashToast() {
  const [flash, setFlash] = useState(null);
  useEffect(() => {
    listeners.add(setFlash);
    if (pending) {
      setFlash(pending);
      pending = null;
    }
    return () => { listeners.delete(setFlash); };
  }, []);
  useEffect(() => {
    if (!flash) return undefined;
    const handle = setTimeout(() => setFlash((current) => (current?.id === flash.id ? null : current)), DURATION_MS);
    return () => clearTimeout(handle);
  }, [flash]);
  return (
    <div aria-live="polite" className="flash-slot" role="status">
      {flash ? (
        <p className="flash-toast" key={flash.id}>
          <span aria-hidden="true" className="flash-toast-mark">✓</span>
          <span>{flash.text}</span>
          <button aria-label="このお知らせを消す" className="flash-toast-close" onClick={() => setFlash(null)} type="button"><CloseIcon /></button>
        </p>
      ) : null}
    </div>
  );
}
