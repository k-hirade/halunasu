// 画面を開く速さの計測（#102）。メモリストアの platform-api / eye-api と Next（本番ビルド）を起動し、
// カルテ・受付・ホームを開いて /api/eye の本数と、使える状態になるまでの時間を測る（3回の中央値）。
// eye-api の前に遅延をはさみ、Firestore と通信の待ちを再現する（--latency ミリ秒。既定 80）。
// 使い方: npx next build && node scripts/perf-measure.mjs [--latency 80] [--runs 3] [--dev]
import { spawn } from "node:child_process";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = resolve(root, "../..");
const { LOCAL_ORGANIZATION_CODE, LOCAL_PASSWORD, currentLocalTotp, startLocalEyeStack } = await import(resolve(repositoryRoot, "scripts/dev_eye_stack.mjs"));

const argValue = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const latency = Number(argValue("--latency", "80"));
const runs = Number(argValue("--runs", "3"));
const dev = process.argv.includes("--dev");

const [platformPort, eyePort, delayPort, webPort] = await Promise.all([findOpenPort(), findOpenPort(), findOpenPort(), findOpenPort()]);
const stack = await startLocalEyeStack({ platformPort, eyePort, demo: true });
const delayProxy = startDelayProxy(delayPort, eyePort, latency);
const baseUrl = `http://127.0.0.1:${webPort}`;
const server = spawn("npx", ["next", dev ? "dev" : "start", "--hostname", "127.0.0.1", "--port", String(webPort)], {
  cwd: root,
  env: {
    ...process.env,
    HALUNASU_ENV: "local",
    PLATFORM_PROXY_TARGET: `http://127.0.0.1:${platformPort}`,
    EYE_PROXY_TARGET: `http://127.0.0.1:${delayPort}`,
    NEXT_PUBLIC_PLATFORM_BASE_URL: "/api/platform",
    NEXT_PUBLIC_EYE_BASE_URL: "/api/eye",
    NEXT_TELEMETRY_DISABLED: "1"
  },
  stdio: ["ignore", "pipe", "pipe"]
});
let serverOutput = "";
server.stdout.on("data", (chunk) => { serverOutput += chunk.toString(); });
server.stderr.on("data", (chunk) => { serverOutput += chunk.toString(); });

try {
  await waitForHttp(baseUrl, 60_000);
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();
    await login(page, "director");
    await page.locator(".eh-user-button").waitFor();
    const encounterId = await createDraft(page, pickPatient(stack));
    const targets = [
      { name: "chart", path: `/encounters/${encounterId}`, ready: () => page.getByRole("textbox", { name: "主訴・所見", exact: true }).waitFor() },
      { name: "reception", path: "/reception", ready: () => page.locator(".eh-user-button").waitFor() },
      { name: "home", path: "/", ready: () => page.locator(".eh-user-button").waitFor() }
    ];
    // 1回目は JS の読み込み・コンパイルを含むので捨てる
    for (const target of targets) await measure(page, target);
    const results = {};
    for (let run = 0; run < runs; run += 1) {
      for (const target of targets) (results[target.name] ||= []).push(await measure(page, target));
    }
    const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    console.log(`latency=${latency}ms runs=${runs} mode=${dev ? "dev" : "prod"}`);
    console.log("page\teye_requests\tplatform\tready_ms\tsettled_ms\tbootstrap\tcontext\tpaths");
    for (const [name, list] of Object.entries(results)) {
      const last = list.at(-1);
      console.log([name, median(list.map((item) => item.requests)), median(list.map((item) => item.platform)), median(list.map((item) => item.readyMs)), median(list.map((item) => item.settledMs)),
        median(list.map((item) => item.bootstrap)), median(list.map((item) => item.context)), ].join("\t"));
    }
    if (process.argv.includes("--timeline")) {
      for (const [name, list] of Object.entries(results)) console.log(`\n${name}:\n  ${list.at(-1).paths.join("\n  ")}`);
    }
  } finally {
    await browser.close().catch(() => null);
  }
} catch (error) {
  console.error(serverOutput.slice(-4000));
  throw error;
} finally {
  server.kill("SIGTERM");
  delayProxy.close();
  await stack.close();
}

// 過去のカルテが一番多い患者に本日の下書きを作る（左のペインの取得が一通り走る）
function pickPatient({ eyeStore }) {
  const [, records] = [...eyeStore.encounters.entries()][0];
  const counts = new Map();
  for (const encounter of records.values()) counts.set(encounter.patientId, (counts.get(encounter.patientId) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

async function createDraft(page, patientId) {
  const encounterDate = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  return page.evaluate(async (body) => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )halunasu_csrf=([^;]*)/u) || [])[1] || "");
    const response = await fetch("/api/eye/v1/eye/encounters", { method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) });
    const payload = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(payload));
    return payload.encounter.encounterId;
  }, { patientId, encounterDate });
}

async function measure(page, target) {
  const requests = [];
  const timing = new Map();
  let started = Date.now();
  let inflight = 0;
  let lastChange = Date.now();
  const onRequest = (request) => {
    if (!request.url().includes("/api/eye/") && !request.url().includes("/api/platform/")) return;
    const entry = { path: new URL(request.url()).pathname.replace("/api/eye", ""), start: Date.now() - started, end: null };
    requests.push(entry);
    timing.set(request, entry);
    inflight += 1;
    lastChange = Date.now();
  };
  const onDone = (request) => {
    if (!timing.has(request)) return;
    timing.get(request).end = Date.now() - started;
    inflight -= 1;
    lastChange = Date.now();
  };
  page.on("request", onRequest);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);
  started = Date.now();
  await page.goto(`${baseUrl}${target.path}`);
  await target.ready();
  const readyAt = Date.now();
  // 600ms のあいだ新しい取得がなく、未完了も 0 なら落ち着いたとみなす
  while (inflight > 0 || Date.now() - lastChange < 600) await page.waitForTimeout(50);
  const settledAt = lastChange;
  page.off("request", onRequest);
  page.off("requestfinished", onDone);
  page.off("requestfailed", onDone);
  return {
    requests: requests.filter((item) => !item.path.startsWith("/api/platform")).length,
    platform: requests.filter((item) => item.path.startsWith("/api/platform")).length,
    readyMs: readyAt - started,
    settledMs: Math.max(readyAt, settledAt) - started,
    bootstrap: requests.filter((item) => item.path === "/v1/eye/bootstrap").length,
    context: requests.filter((item) => item.path === "/v1/eye/context").length,
    paths: requests.map((item) => `${item.path.replace(/(?<=\/)[a-z]+_[A-Za-z0-9_-]{12,}/gu, ":id")}@${item.start}-${item.end}`)
  };
}

function startDelayProxy(port, targetPort, delayMs) {
  const proxy = createHttpServer((req, res) => {
    setTimeout(() => {
      const upstream = httpRequest({ host: "127.0.0.1", port: targetPort, path: req.url, method: req.method, headers: req.headers }, (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      upstream.on("error", () => { res.statusCode = 502; res.end(); });
      req.pipe(upstream);
    }, delayMs);
  });
  return proxy.listen(port, "127.0.0.1");
}

async function login(page, loginId) {
  await page.goto(baseUrl);
  await page.getByLabel("個人ID").waitFor();
  if (await page.getByLabel("病院コード").count()) await page.getByLabel("病院コード").fill(LOCAL_ORGANIZATION_CODE);
  await page.getByLabel("個人ID").fill(loginId);
  await page.getByLabel("ログイン用パスワード", { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await page.getByLabel("6桁コード").fill(currentLocalTotp());
  await page.getByRole("button", { name: "確認" }).click();
}

async function waitForHttp(url, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // 起動待ち
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function findOpenPort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}
