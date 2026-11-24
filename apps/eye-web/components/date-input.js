"use client";

import { useCallback, useEffect, useId, useReducer, useRef, useState } from "react";
import { formatDate } from "../lib/format";
import { checkDateText, dateErrorsReducer } from "../lib/date-field";

// 日付の欄。表示は画面共通の「2026/11/21」にそろえる（ブラウザ標準の日付欄は、英語設定のブラウザで「11/21/2026」になるため）。
// 打ち込み（2026/11/21・20261121・11/21 など。lib/format.js の parseDateInput）と、右のボタンのカレンダーの両方で選べる。
// 使い方は <input type="date"> と同じ: value は YYYY-MM-DD、onChange は { target: { value } } を受け取る。
// 読めない日付・範囲の外の日付は、打った文字を残して赤枠にし、欄の下に直し方を出す（#114。黙って元に戻さない）。
// 親のフォームは onInvalidChange(誤りの文 or "") で知る。欄にも setCustomValidity を入れるので、form.checkValidity() でも止まる。
export function DateInput({ value = "", onChange, onInvalidChange, min = "", max = "", required = false, disabled = false, id, className = "input", "aria-label": ariaLabel, placeholder = "2026/11/21" }) {
  const [text, setText] = useState(() => formatDate(value));
  const [error, setError] = useState("");
  // 誤りの文は、欄を一度離れてから出す（打っている途中の「2026/1」で赤くしない）。親へはすぐ知らせる
  const [shown, setShown] = useState(false);
  const focused = useRef(false);
  const pickerRef = useRef(null);
  const textRef = useRef(null);
  const errorId = useId();
  const reportRef = useRef(onInvalidChange);
  reportRef.current = onInvalidChange;

  // 外から値が変わったとき（カレンダー・ほかの操作）は表示を合わせる。打っている途中は触らない
  useEffect(() => {
    if (!focused.current) {
      setText(formatDate(value));
      setError("");
      setShown(false);
    }
  }, [value]);

  useEffect(() => {
    textRef.current?.setCustomValidity(error);
    reportRef.current?.(error);
  }, [error]);

  // 欄が消えるときは誤りを取り下げる（親のフォームが止まったままにならないように）
  useEffect(() => () => reportRef.current?.(""), []);

  const emit = (iso) => onChange?.({ target: { value: iso } });

  function change(next) {
    setText(next);
    const checked = checkDateText(next, { min, max, required });
    setError(checked.error);
    if (!checked.error && checked.iso !== value) emit(checked.iso);
  }

  function blur() {
    focused.current = false;
    if (error) {
      // 打った文字は残す（直せるように）
      setShown(true);
      return;
    }
    setText(formatDate(value));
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

  const visible = Boolean(error) && shown;
  return (
    <span className={`date-input${visible ? " is-invalid" : ""}`}>
      <input
        aria-describedby={visible ? errorId : undefined}
        aria-invalid={visible || undefined}
        aria-label={ariaLabel}
        autoComplete="off"
        className={`${className} date-input-text`}
        disabled={disabled}
        id={id}
        inputMode="numeric"
        onBlur={blur}
        onChange={(event) => change(event.target.value)}
        onFocus={() => { focused.current = true; }}
        onInvalid={() => setShown(true)}
        onKeyDown={(event) => { if (event.key === "Enter" && error) setShown(true); }}
        placeholder={placeholder}
        ref={textRef}
        required={required}
        value={text}
      />
      <button aria-label="カレンダーを開く" className="date-input-button" disabled={disabled} onClick={openPicker} tabIndex={-1} title="カレンダーで選ぶ" type="button">
        <svg aria-hidden="true" fill="none" focusable="false" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="16"><rect height="16" rx="2" width="18" x="3" y="5" /><path d="M3 10h18M8 3v4M16 3v4" /></svg>
      </button>
      {/* カレンダーだけに使う標準の日付欄（見えない・読み上げない） */}
      <input aria-hidden="true" className="date-input-picker" disabled={disabled} max={max || undefined} min={min || undefined} onChange={(event) => { if (event.target.value) { focused.current = false; emit(event.target.value); setText(formatDate(event.target.value)); setError(""); setShown(false); } }} ref={pickerRef} tabIndex={-1} type="date" value={value || ""} />
      {visible ? <small className="date-input-error" id={errorId} role="alert">{error}</small> : null}
    </span>
  );
}

// 1 つのフォームにある日付の欄の誤りをまとめるフック。
// const dates = useDateErrors(); … <DateInput onInvalidChange={dates.track("from")} /> … disabled={dates.any}
export function useDateErrors() {
  const [errors, dispatch] = useReducer(dateErrorsReducer, {});
  const handlers = useRef({});
  const track = useCallback((name) => {
    if (!handlers.current[name]) handlers.current[name] = (error) => dispatch([name, error]);
    return handlers.current[name];
  }, []);
  const messages = Object.values(errors);
  return { any: messages.length > 0, first: messages[0] || "", track };
}
