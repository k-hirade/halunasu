"use client";

import { useCallback, useEffect, useState } from "react";
import { useEyeApi } from "./eye-api";
import { sentLabelOf } from "../lib/billing-diff";

// カルテの「送信」の済み表示。この日の会計連携の一覧から、このカルテの最後の連携を引く。
// 戻り値: [{ state: "pending" | "handed_off" | "changed", at, label }, 読み直す関数]。enabled でないときと読めないときは null。
export function useBillingHandoff(encounterId, date, enabled) {
  const api = useEyeApi();
  const [handoff, setHandoff] = useState(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled || !encounterId || !date) {
      setHandoff(null);
      return undefined;
    }
    let alive = true;
    api(`/v1/eye/billing/day?date=${encodeURIComponent(date)}`)
      .then((payload) => {
        if (!alive) return;
        const item = (payload.encounters || []).find((entry) => entry.encounterId === encounterId);
        setHandoff(item?.handoff ? sentLabelOf(item.handoff) : null);
      })
      .catch(() => { if (alive) setHandoff(null); });
    return () => { alive = false; };
  }, [api, date, enabled, encounterId, tick]);
  const reload = useCallback(() => setTick((value) => value + 1), []);
  return [handoff, reload];
}
