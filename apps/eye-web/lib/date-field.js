import { formatDate, parseDateInput, todayIso } from "./format.js";

// 日付の欄（components/date-input.js）に打った文字を確かめる。
// 戻り値 { iso, error }: 使える日付なら iso（YYYY-MM-DD）、使えなければ error に欄の下へ出す文を入れる。
// 空欄は required のときだけ誤り（空で良い欄は iso = "" で通す）。
export function checkDateText(text, { min = "", max = "", required = false, today = todayIso() } = {}) {
  if (!String(text ?? "").trim()) return { iso: "", error: required ? "日付を入れてください" : "" };
  const iso = parseDateInput(text, today);
  if (!iso) return { iso: "", error: `日付を読めません（例：${formatDate(today)}）` };
  if (max && iso > max) return { iso: "", error: max === today ? "今日までの日付にしてください" : `${formatDate(max)}までの日付にしてください` };
  if (min && iso < min) return { iso: "", error: `${formatDate(min)}以降の日付にしてください` };
  return { iso, error: "" };
}

// 1 つのフォームにある日付の欄の誤りをまとめる（どれか 1 つでも誤りなら any = true）。
// 欄ごとに onInvalidChange={track("from")} を渡す。
export function dateErrorsReducer(state, [name, error]) {
  if ((state[name] || "") === (error || "")) return state;
  const next = { ...state };
  if (error) next[name] = error;
  else delete next[name];
  return next;
}
