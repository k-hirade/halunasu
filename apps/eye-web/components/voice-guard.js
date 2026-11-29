"use client";

import { useMemo } from "react";
import { useRouter } from "next/navigation";
import { interceptNavigation } from "../lib/voice-guard";

// router.push の前に録音中の見張り（lib/voice-guard.js）を通す useRouter。録音中でなければいつもの router と同じ
export function useGuardedRouter() {
  const router = useRouter();
  return useMemo(() => ({
    ...router,
    push: (href, options) => {
      const proceed = () => router.push(href, options);
      if (interceptNavigation(href, proceed)) return;
      proceed();
    }
  }), [router]);
}
