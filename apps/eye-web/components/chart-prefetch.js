"use client";

import { prefetchEye } from "./eye-api";
import { chartPrefetchPaths } from "../lib/chart-prefetch";

// カルテを開くとき、左のペインなどが後で読むもの（学習リスト・定期・画像）を、
// 本文と初期情報を待たずに読み始める（#102）。各画面の要求と同じパスにして、読み込み中・読み終えた応答を受け取らせる。
export function prefetchChartPanes(api, detailPromise) {
  // 学習リストは書ける人だけが読む（/context は画面上部も読むので 1 本にまとまる）
  api("/v1/eye/context")
    .then((payload) => { for (const path of chartPrefetchPaths({}, payload.context)) prefetchEye(api, path); })
    .catch(() => {});
  detailPromise
    .then((detail) => { for (const path of chartPrefetchPaths(detail)) prefetchEye(api, path); })
    .catch(() => {});
}
