import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createGetCache, sharedTtlFor, SHARED_GET_TTL_MS } from "../lib/get-cache.js";
import { chartPrefetchPaths } from "../lib/chart-prefetch.js";

function counter(result = { ok: true, status: 200, text: "{}" }) {
  const fetcher = () => {
    fetcher.calls += 1;
    return new Promise((resolve) => setTimeout(() => resolve(typeof result === "function" ? result() : result), 5));
  };
  fetcher.calls = 0;
  return fetcher;
}

test("同時に出た同じ GET は 1 本にまとまる（ttl なし）", async () => {
  const cache = createGetCache();
  const fetcher = counter();
  const [a, b] = await Promise.all([cache.get("k", fetcher), cache.get("k", fetcher)]);
  assert.equal(fetcher.calls, 1);
  assert.equal(a, b);
  // 読み終えたら覚えない
  await cache.get("k", fetcher);
  assert.equal(fetcher.calls, 2);
  assert.equal(cache.size(), 0);
});

test("ttl のあいだは読み終えた応答を使い回し、過ぎたら読み直す", async () => {
  let clock = 1000;
  const cache = createGetCache({ now: () => clock });
  const fetcher = counter();
  await cache.get("boot", fetcher, { ttl: 100 });
  clock += 50;
  await cache.get("boot", fetcher, { ttl: 100 });
  assert.equal(fetcher.calls, 1);
  clock += 60;
  await cache.get("boot", fetcher, { ttl: 100 });
  assert.equal(fetcher.calls, 2);
});

test("失敗した応答・例外は覚えない", async () => {
  const cache = createGetCache();
  const failing = counter({ ok: false, status: 500, text: "{}" });
  await cache.get("k", failing, { ttl: 1000 });
  await cache.get("k", failing, { ttl: 1000 });
  assert.equal(failing.calls, 2);
  const throwing = () => Promise.reject(new Error("network"));
  await assert.rejects(cache.get("x", throwing, { ttl: 1000 }));
  assert.equal(cache.size(), 0);
});

test("clear() のあとは読み直し、clear 前に出た要求の応答は覚えない", async () => {
  const cache = createGetCache();
  const fetcher = counter();
  const pending = cache.get("boot", fetcher, { ttl: 1000 });
  cache.clear();
  await pending;
  assert.equal(cache.size(), 0);
  await cache.get("boot", fetcher, { ttl: 1000 });
  cache.clear();
  await cache.get("boot", fetcher, { ttl: 1000 });
  assert.equal(fetcher.calls, 3);
});

test("先読みした応答を後から同じキーで受け取る", async () => {
  const cache = createGetCache();
  const fetcher = counter();
  cache.prefetch("files", fetcher, { ttl: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await cache.get("files", fetcher);
  assert.equal(fetcher.calls, 1);
  // 先読みの失敗は投げない
  cache.prefetch("bad", () => Promise.reject(new Error("x")), { ttl: 1000 });
});

test("使い回すのは初期情報と利用者だけ", () => {
  assert.equal(sharedTtlFor("/v1/eye/bootstrap"), SHARED_GET_TTL_MS);
  assert.equal(sharedTtlFor("/v1/eye/context"), SHARED_GET_TTL_MS);
  assert.equal(sharedTtlFor("/v1/eye/appointments?date=2026-11-21"), 0);
  assert.equal(sharedTtlFor("/v1/eye/encounters/eenc_1"), 0);
});

test("カルテの先読みのパスは各画面の要求と同じ形", () => {
  const encounter = { patientId: "pat_1", encounterDate: "2026-11-21" };
  assert.deepEqual(chartPrefetchPaths({ encounter, history: [{ patientId: "pat_1" }] }), [
    "/v1/eye/patients/pat_1/regular-orders?date=2026-11-21",
    "/v1/eye/patients/pat_1/files"
  ]);
  // 履歴がない（初診）ときは画像を読まない。書けない人は学習リストを読まない
  assert.deepEqual(chartPrefetchPaths({ encounter, history: [] }, { canWrite: false }), ["/v1/eye/patients/pat_1/regular-orders?date=2026-11-21"]);
  assert.deepEqual(chartPrefetchPaths({}, { canWrite: true }), ["/v1/eye/learning-list"]);
});
