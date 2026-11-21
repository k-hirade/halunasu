"use client";

import { useEffect, useRef, useState } from "react";
import { formatDate, parseDateInput } from "../lib/format";

// 日付の欄。表示は画面共通の「2026/11/21」にそろえる（ブラウザ標準の日付欄は、英語設定のブラウザで「11/21/2026」になるため）。
// 打ち込み（2026/11/21・20261121・11/21 など。lib/format.js の parseDateInput）と、右のボタンのカレンダーの両方で選べる。
// 使い方は <input type="date"> と同じ: value は YYYY-MM-DD、onChange は { target: { value } } を受け取る。
export function DateInput({ value = "", onChange, min = "", max = "", required = false, disabled = false, id, className = "input", "aria-label": ariaLabel, placeholder = "2026/11/21" }) {
  const [text, setText] = useState(() => formatDate(value));
  const [invalid, setInvalid] = useState(false);
  const focused = useRef(false);
  const pickerRef = useRef(null);

  // 外から値が変わったとき（カレンダー・ほかの操作）は表示を合わせる。打っている途中は触らない
  useEffect(() => {
    if (!focused.current) {
      setText(formatDate(value));
      setInvalid(false);
    }
  }, [value]);

  const inRange = (iso) => (!min || iso >= min) && (!max || iso <= max);
  const emit = (iso) => onChange?.({ target: { value: iso } });

  function change(next) {
    setText(next);
    if (!next.trim()) {
      setInvalid(required);
      if (!required) emit("");
      return;
    }
    const iso = parseDateInput(next);
    const ok = Boolean(iso) && inRange(iso);
    setInvalid(!ok);
    if (ok && iso !== value) emit(iso);
  }

  function blur() {
    focused.current = false;
    // 読めない入力は元の値に戻す（中途半端な日付を残さない）
    setText(formatDate(value));
    setInvalid(false);
  }

  function openPicker() {
    const picker = pickerRef.current;
    if (!picker || disabled) return;
    try {
      picker.showPicker();
    } catch {
      picker.focus();
    }
  }

  return (
    <span className="date-input">
      <input
        aria-invalid={invalid || undefined}
        aria-label={ariaLabel}
        autoComplete="off"
        className={`${className} date-input-text`}
        disabled={disabled}
        id={id}
        inputMode="numeric"
        onBlur={blur}
        onChange={(event) => change(event.target.value)}
        onFocus={() => { focused.current = true; }}
        placeholder={placeholder}
        required={required}
        value={text}
      />
      <button aria-label="カレンダーを開く" className="date-input-button" disabled={disabled} onClick={openPicker} tabIndex={-1} title="カレンダーで選ぶ" type="button">
        <svg aria-hidden="true" fill="none" focusable="false" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="16"><rect height="16" rx="2" width="18" x="3" y="5" /><path d="M3 10h18M8 3v4M16 3v4" /></svg>
      </button>
      {/* カレンダーだけに使う標準の日付欄（見えない・読み上げない） */}
      <input aria-hidden="true" className="date-input-picker" disabled={disabled} max={max || undefined} min={min || undefined} onChange={(event) => { if (event.target.value) emit(event.target.value); }} ref={pickerRef} tabIndex={-1} type="date" value={value || ""} />
    </span>
  );
}
