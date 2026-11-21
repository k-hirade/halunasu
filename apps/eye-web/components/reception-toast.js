"use client";

import { useCallback, useEffect, useState } from "react";
import { CloseIcon } from "./chart-icons";

// 数秒で消える通知（受付・予約状況・患者検索）。緑の帯を画面に残さない（カルテの通知と同じく下に重ねて出し、レイアウトは動かさない）。
// 成功は緑。失敗は今までどおり画面の上の赤い帯（消えない）で出す。
const TOAST_MS = 4000;

export function useToast() {
  const [toast, setToast] = useState(null);
  const show = useCallback((text) => setToast(text ? { text, id: `${Date.now()}-${Math.random()}` } : null), []);
  useEffect(() => {
    if (!toast) return undefined;
    const handle = setTimeout(() => setToast((current) => (current?.id === toast.id ? null : current)), TOAST_MS);
    return () => clearTimeout(handle);
  }, [toast]);
  return [toast, show];
}

export function ToastSlot({ toast, onClose }) {
  return (
    <div aria-live="polite" className="rc-toast-slot" role="status">
      {toast ? (
        <p className="rc-toast" key={toast.id}>
          <span>{toast.text}</span>
          <button aria-label="このお知らせを消す" className="rc-toast-close" onClick={onClose} type="button"><CloseIcon /></button>
        </p>
      ) : null}
    </div>
  );
}
