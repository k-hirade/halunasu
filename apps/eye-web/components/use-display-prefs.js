"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { defaultDisplayPrefs, DISPLAY_PREFS_EVENT, displayPrefsKey, normalizeDisplayPrefs, readDisplayPrefs, writeDisplayPrefs } from "../lib/display-prefs";

// 表示の設定（lib/display-prefs.js）を読む。ヘッダーで変えたら、同じ画面のカルテにも合図ですぐ反映する。
// context は /v1/eye/context の中身（orgId・memberId で利用者ごとに分ける）。読み込む前は既定のまま（ready: false）。
// 保存した設定が無い人は、職種（eyeRoles）の既定になる（defaults は「既定に戻す」にも使う）。
export function useDisplayPrefs(context) {
  const key = displayPrefsKey(context?.orgId, context?.memberId);
  const roleKey = (context?.eyeRoles || []).join(",");
  const [state, setState] = useState(() => ({ key: "", prefs: normalizeDisplayPrefs(null) }));

  useEffect(() => {
    if (!key) return undefined;
    const roles = roleKey ? roleKey.split(",") : [];
    setState({ key, prefs: readDisplayPrefs(key, undefined, roles) });
    const reload = (event) => {
      if (event.type === "storage" && event.key && event.key !== key) return;
      if (event.type === DISPLAY_PREFS_EVENT && event.detail?.key !== key) return;
      setState({ key, prefs: readDisplayPrefs(key, undefined, roles) });
    };
    window.addEventListener(DISPLAY_PREFS_EVENT, reload);
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener(DISPLAY_PREFS_EVENT, reload);
      window.removeEventListener("storage", reload);
    };
  }, [key, roleKey]);

  const save = useCallback((next) => {
    const prefs = writeDisplayPrefs(key, next);
    setState({ key, prefs });
    window.dispatchEvent(new CustomEvent(DISPLAY_PREFS_EVENT, { detail: { key } }));
    return prefs;
  }, [key]);

  const defaults = useMemo(() => defaultDisplayPrefs(roleKey ? roleKey.split(",") : []), [roleKey]);
  return { prefs: state.prefs, defaults, ready: Boolean(key) && state.key === key, save };
}

// 文字の大きさを <html> に当てる（最初の描画の前は <head> のスクリプトが端末の値で当てている）
export function applyTextSize(textSize) {
  if (typeof document === "undefined") return;
  if (textSize === "large") document.documentElement.dataset.textSize = "large";
  else delete document.documentElement.dataset.textSize;
}
