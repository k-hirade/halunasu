"use client";

import { useCallback } from "react";
import { getStoredPlatformAccessToken, usePlatformAuth } from "./platform-auth";
import { describeFieldError } from "../lib/field-errors";
import { createGetCache, sharedTtlFor } from "../lib/get-cache";

export function runtimeConfig() {
  if (typeof window === "undefined") return { eyeBaseUrl: "/api/eye" };
  return window.__HALUNASU_EYE_CONFIG__ || { eyeBaseUrl: "/api/eye" };
}

// 同じ GET の重複をまとめる（ページ全体で 1 つ）。キーはログイン情報ごと
const getCache = createGetCache();

// 画面の外で変わった設定（職員の氏名など）を読み直させる
export function clearEyeGetCache() {
  getCache.clear();
}

// eye-api への呼び出し。更新系は CSRF トークンを付ける。
// GET は同時に出た同じ要求を 1 本にまとめ、初期情報（/bootstrap・/context）は少しのあいだ使い回す。更新のあとは捨てる。
export function useEyeApi() {
  const auth = usePlatformAuth();
  return useCallback(async (path, options = {}) => {
    const token = auth.accessToken || getStoredPlatformAccessToken();
    if (!token) throw new Error("ログイン情報を確認できません。もう一度ログインしてください。");
    const method = options.method || "GET";
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    if (method !== "GET" && auth.csrfToken) headers["x-csrf-token"] = auth.csrfToken;
    const send = () => fetch(`${runtimeConfig().eyeBaseUrl}${path}`, {
      method,
      credentials: "include",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    }).then(async (res) => ({ ok: res.ok, status: res.status, text: await res.text().catch(() => "") }));
    let response;
    if (method === "GET") {
      response = await getCache.get(`${token}\n${path}`, send, { ttl: options.prefetchTtl || sharedTtlFor(path) });
    } else {
      getCache.clear();
      try {
        response = await send();
      } finally {
        getCache.clear();
      }
    }
    const payload = parseJson(response.text);
    if (!response.ok) {
      const error = new Error(userMessage(response.status, payload));
      error.status = response.status;
      // 機械で見分ける理由（音声の録音: voice_consent_required・voice_monthly_cap など）
      error.code = payload.code || payload.error;
      error.field = payload.field;
      // 欄の横に出す短い文（例: 「数量は0〜999で入れてください。」）
      if (response.status === 400 && payload.field) error.fieldMessage = describeFieldError(payload.field, payload.message).inline;
      error.details = payload.details;
      throw error;
    }
    return payload;
  }, [auth.accessToken, auth.csrfToken]);
}

// 画面が後で読む GET を先に読み始める（カルテを開くとき、左のペインの分を本文と並べて取る）
export const PREFETCH_TTL_MS = 5_000;
export function prefetchEye(api, path) {
  api(path, { prefetchTtl: PREFETCH_TTL_MS }).catch(() => {});
}

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function userMessage(status, payload) {
  if (status === 409) return payload.message && /[ぁ-んァ-ン一-龠]/u.test(payload.message) ? payload.message : "ほかの端末で更新されました。画面を読み込み直してください。";
  if (status === 403) return "この操作を行う権限がありません。";
  if (status === 404) return "対象が見つかりません。";
  if (status === 400 && payload.details?.blockers) return `確定できません: ${payload.details.blockers.map((item) => item.message).join(" ")}`;
  // 項目のパスと英語の文は日本語の欄名・指示にする（例: 「処方 2行目の数量: 0〜999で入れてください。」）
  if (status === 400 && payload.field) return describeFieldError(payload.field, payload.message).top;
  return payload.message || `エラーが発生しました（HTTP ${status}）`;
}

// ファイル本体の送受信。相対パス（開発用のメモリ保管）はログイン情報を付けて eye-api に送り、
// 署名付き URL（本番の GCS）はそのまま使う。
export function useEyeFileTransfer() {
  const auth = usePlatformAuth();
  return useCallback(async (target, options = {}) => {
    const absolute = /^https?:\/\//u.test(target);
    const url = absolute ? target : `${runtimeConfig().eyeBaseUrl}/${target.replace(/^\//u, "")}`;
    const headers = { ...(options.headers || {}) };
    if (!absolute) {
      const token = auth.accessToken || getStoredPlatformAccessToken();
      headers.authorization = `Bearer ${token}`;
      if ((options.method || "GET") !== "GET" && auth.csrfToken) headers["x-csrf-token"] = auth.csrfToken;
    }
    const response = await fetch(url, { method: options.method || "GET", headers, body: options.body, credentials: absolute ? "omit" : "include" });
    if (!response.ok) throw new Error(`ファイルの${options.method === "PUT" ? "アップロード" : "取得"}に失敗しました（HTTP ${response.status}）`);
    return response;
  }, [auth.accessToken, auth.csrfToken]);
}
