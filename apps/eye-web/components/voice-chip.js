"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useEyeApi, useEyeFileTransfer } from "./eye-api";
import { MicIcon, PauseIcon } from "./chart-icons";
import { ConfirmBox } from "./modal";
import { useMeasuredHeight } from "./use-measured-height";
import { VoiceDraftView, VoicePanel, VoiceRecordingView, VoiceStepsView } from "./voice-panel";
import { createVoiceRecorder, describeStartError, formatElapsed, isConsentRequired, stripVoiceTitle, voiceTitle } from "../lib/voice-recorder";
import { importableFields, isStaleSession } from "../lib/voice-draft";
import { guardedLinkTarget, setNavigationGuard } from "../lib/voice-guard";
import { buildVoiceContext, examContext } from "../lib/voice-context";

// 診察の録音 → 文字起こし → AIの下書き（2026-11）。カルテの見出しの小さなボタン 1 つと、右下の録音の窓（components/voice-panel.js）。
// - 医師（canFinalize）の編集できるカルテだけに出す（出し分けは呼ぶ側）。
// - 初めての患者は「録音の説明をして同意を得ましたか」を確かめ、同意を記録してから録る。
// - 見出しのボタンは入口と、窓をたたんだときの状態（● 03:12・❚❚ 一時停止中・文字起こし中…・AIの下書き）。押すと窓を開く／たたむ。
// - 窓は閉じなくても診察を続けられる（モーダルにしない）。Esc はたたむだけで録音は止めない。
// - 録音中・一時停止中に画面を離れようとしたら止めるか聞く。録音は始めたカルテに結び付く（離れても同じセッションで文字起こしまで進める）。
// - 取り込みは医師が押した欄だけ。取り込んだら取り込み済みにする（音声はサーバーで消す）。
// - 録音しながら話の区切りごとに文字起こしし、話の間に下書きを読み直す（2026-12。lib/voice-recorder.js）。そのたびにカルテのいまの中身
//   （各欄・前回の同じ欄・薬・病名・今日の検査の値・年代・性別。氏名や番号は入れない。lib/voice-context.js）を添える。
const LEAVE_TEXT = "録音中です。録音を止めて移動しますか？";
const POLL_MS = 4000;
// 完了を押してから下書きができるまで（finish の応答待ち）は、進み具合を少し早めに読み直す
const STEP_POLL_MS = 2000;
const WORKING = new Set(["transcribing", "drafting"]);
const RECORDING_PHASES = new Set(["starting", "recording", "paused"]);

export function VoiceChip({ encounterId, patientId, patientName, encounterDate, content, previousContent = null, diagnoses = [], patient = null, onImport, setNotice }) {
  const api = useEyeApi();
  const transfer = useEyeFileTransfer();
  // 「止めて移動」の移動（見張りを通さない）。画面の中の移動なので、止めた録音の残りの送信・文字起こしはそのまま続く
  const router = useRouter();
  // このカルテの最新の録音（サーバー）。null は無し、undefined は読み込み中
  const [latest, setLatest] = useState(undefined);
  // API に音声の受け口が無い（古い eye-api）ときは出さない
  const [available, setAvailable] = useState(true);
  const [rec, setRec] = useState(null);
  const recorderRef = useRef(null);
  const [ask, setAsk] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const noticeRef = useRef(setNotice);
  noticeRef.current = setNotice;
  const chipRef = useRef(null);
  const openRef = useRef(open);
  openRef.current = open;
  // 窓の高さ（狭い画面で、トーストを窓の上に出すため）
  const panelRef = useMeasuredHeight("--voice-panel-h");
  // 頼むたびにいまのカルテの中身を添える（録音の部品は作ったときの props を持たないので、参照で渡す）
  const contextInputRef = useRef(null);
  contextInputRef.current = { content, previous: previousContent, diagnoses, patient: { birthDate: patient?.birthDate, sex: patient?.sex }, encounterDate };
  const getContext = useCallback(() => buildVoiceContext(contextInputRef.current), []);
  // 下書きの数値の照合に使う今日の検査の値
  const exam = useMemo(() => examContext(content?.exam || {}), [content?.exam]);

  const load = useCallback(async () => {
    try {
      const payload = await api(`/v1/eye/encounters/${encounterId}/voice-sessions`);
      const newest = payload.sessions?.[0] || null;
      setLatest(newest);
      setAvailable(true);
      return newest;
    } catch (error) {
      if (error.status === 404 || error.status === 405) setAvailable(false);
      else setLatest(null);
      return null;
    }
  }, [api, encounterId]);

  useEffect(() => { load(); }, [load]);

  // 音声入力が使えない環境（本番は承認まで止めている）は出さない: GET voice-consent の enabled:false
  useEffect(() => {
    let cancelled = false;
    api(`/v1/eye/patients/${patientId}/voice-consent`)
      .then((payload) => { if (!cancelled && payload.enabled === false) setAvailable(false); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [api, patientId]);

  // 文字起こし・下書きの途中（ほかの端末・読み込み直し）は少しずつ読み直す
  const phase = rec?.phase || "idle";
  const localBusy = ["starting", "recording", "paused", "uploading", "transcribing", "cancelling"].includes(phase);
  useEffect(() => {
    if (localBusy || !latest || !WORKING.has(latest.status) || isStaleSession(latest)) return undefined;
    const timer = setTimeout(load, POLL_MS);
    return () => clearTimeout(timer);
  }, [latest, load, localBusy]);

  // 完了のあと finish の応答を待つ間も、サーバーの状態（文字起こし → 下書き）を読んで進み具合に出す
  useEffect(() => {
    if (phase !== "transcribing") return undefined;
    const timer = setInterval(load, STEP_POLL_MS);
    return () => clearInterval(timer);
  }, [phase, load]);

  // 録音中・一時停止中はタブの見出しの頭に印を付ける（ほかのタブにいても分かる）。止めたら・画面を離れたら外す
  useEffect(() => {
    if (phase !== "recording" && phase !== "paused") return undefined;
    document.title = voiceTitle(document.title, phase);
    return () => { document.title = stripVoiceTitle(document.title); };
  }, [phase]);

  // 録音中: 画面の移動（リンク・router.push）とタブを閉じる操作を止めて聞く。送り終えるまではタブを閉じる操作だけ止める
  const recording = RECORDING_PHASES.has(phase);
  const sending = phase === "uploading" || phase === "cancelling";
  useEffect(() => {
    if (!recording && !sending) return undefined;
    const onBeforeUnload = (event) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", onBeforeUnload);
    if (!recording) return () => window.removeEventListener("beforeunload", onBeforeUnload);
    const release = setNavigationGuard((href, proceed) => setAsk({ kind: "leave", href, proceed }));
    const onClick = (event) => {
      const href = guardedLinkTarget(event, window.location);
      if (!href) return;
      event.preventDefault();
      event.stopPropagation();
      setAsk({ kind: "leave", href, proceed: () => router.push(href) });
    };
    document.addEventListener("click", onClick, true);
    return () => {
      release();
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [recording, sending, router]);

  // 画面を離れたら（見張りを通らない移動を含む）録音を止め、同じセッションで文字起こしまで進める
  useEffect(() => () => {
    const recorder = recorderRef.current;
    if (recorder?.isRecording()) recorder.stop().catch(() => {});
  }, []);

  async function begin() {
    const recorder = createVoiceRecorder({ api, transfer, encounterId, onChange: setRec, getContext });
    recorderRef.current = recorder;
    setOpen(true);
    try {
      await recorder.start();
    } catch (error) {
      setOpen(false);
      if (isConsentRequired(error)) setAsk({ kind: "consent" });
      else noticeRef.current?.(describeStartError(error));
      recorderRef.current = null;
      setRec(null);
      return;
    }
  }

  // 止めた録音の結果を受け取る（録音の部品の状態が done / error になったとき）
  useEffect(() => {
    if (phase === "done" && rec?.session) {
      setLatest(rec.session);
      if (rec.autoStopped) noticeRef.current?.("20分になったので録音を止めました。");
      else if (rec.session.status === "ready" && !openRef.current) noticeRef.current?.("AIの下書きができました。見出しの「AIの下書き」で確かめて取り込めます。");
      recorderRef.current = null;
      setRec(null);
    }
    // 中止: 破棄したセッションを最新にして窓を閉じる
    if (phase === "cancelled") {
      if (rec?.session) setLatest(rec.session);
      noticeRef.current?.(rec?.error ? `録音を中止しました。${rec.error}` : "録音を中止して破棄しました。");
      recorderRef.current = null;
      setRec(null);
      setOpen(false);
    }
    // finish の通信が切れても、サーバーでは文字起こしが進んでいることがある。進んでいれば再送の代わりにそちらを出す
    if (phase === "error") {
      const sessionId = rec?.session?.sessionId;
      load().then((newest) => {
        if (newest && newest.sessionId === sessionId && newest.status !== "recording" && recorderRef.current?.snapshot().phase === "error") {
          recorderRef.current = null;
          setRec(null);
        }
      });
    }
  }, [phase, rec, load]);

  async function startClick() {
    if (busy) return;
    setBusy(true);
    try {
      const payload = await api(`/v1/eye/patients/${patientId}/voice-consent`);
      const consent = payload.consent;
      if (payload.enabled === false) setAvailable(false);
      else if (consent && !consent.withdrawnAt) await begin();
      else setAsk({ kind: "consent" });
    } catch (error) {
      noticeRef.current?.(describeStartError(error));
    } finally {
      setBusy(false);
    }
  }

  async function consentAndStart() {
    setAsk(null);
    setBusy(true);
    try {
      await api(`/v1/eye/patients/${patientId}/voice-consent`, { method: "PUT", body: { consented: true } });
      await begin();
    } catch (error) {
      noticeRef.current?.(describeStartError(error));
    } finally {
      setBusy(false);
    }
  }

  function stopClick() {
    recorderRef.current?.stop().catch(() => {});
  }

  function cancelRecording() {
    setAsk(null);
    recorderRef.current?.cancel().catch(() => {});
  }

  async function retrySend() {
    const recorder = recorderRef.current;
    if (!recorder) return;
    await recorder.retryFinish();
  }

  async function patch(body) {
    const payload = await api(`/v1/eye/voice-sessions/${latest.sessionId}`, { method: "PATCH", body });
    setLatest(payload.session);
    return payload.session;
  }

  // Esc で窓をたたむ（録音は止めない）。ダイアログ（同意・中止の確認など）が開いているときはそちらの Esc に任せる
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector("[aria-modal='true']")) return;
      setOpen(false);
      if (document.getElementById("voice-panel")?.contains(document.activeElement)) chipRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  // 窓に出す中身: recording（録音中・一時停止中）・steps（文字起こし・下書きの途中）・send-error（送れなかった）・draft（下書き・失敗）
  const stale = Boolean(latest && isStaleSession(latest));
  const left = latest?.status === "imported" ? importableFields(latest.draft || {}).filter((key) => !(latest.importedFields || []).includes(key)).length : 0;
  let view = null;
  if (phase === "starting" || phase === "recording" || phase === "paused" || phase === "cancelling") view = "recording";
  else if (phase === "error") view = "send-error";
  else if (phase === "uploading" || phase === "transcribing" || (latest && WORKING.has(latest.status) && !stale)) view = "steps";
  else if (latest && (latest.status === "ready" || latest.status === "failed" || stale || left)) view = "draft";
  // 窓を出すのは中身があるときだけ（下書きを取り込み終えた・破棄したら閉じる）
  const panelShown = open && Boolean(view);
  const toggle = () => setOpen((value) => !value);
  const sameSession = latest && rec?.session && latest.sessionId === rec.session.sessionId;
  // 進み具合はサーバーの状態で決める（完了を押した直後で、まだ読めていなければ文字起こし中）
  const stepStatus = latest && (sameSession || phase === "idle") ? latest.status : "transcribing";

  // 読み上げ（aria-live）: 状態が変わったときだけの短い文（経過の秒は読まない）
  const announce = phase === "recording" ? "録音中"
    : phase === "paused" ? "一時停止中"
      : phase === "cancelling" ? "録音を中止しています"
        : phase === "error" ? "音声を送れませんでした"
          : view === "steps" ? (stepStatus === "drafting" ? "下書きを作っています" : "文字起こし中")
            : view === "draft" ? (latest?.status === "failed" || stale ? "AIの下書きを作れませんでした" : "AIの下書きができました")
              : "";

  if (!available) return null;

  const chipProps = { "aria-controls": panelShown ? "voice-panel" : undefined, "aria-expanded": open, onClick: toggle, ref: chipRef, type: "button" };
  let chip;
  if (phase === "starting") {
    chip = <button className="btn btn-chip voice-chip" disabled type="button"><MicIcon /> 準備中…</button>;
  } else if (phase === "recording" || phase === "cancelling") {
    chip = (
      <button {...chipProps} aria-label={`録音中 ${formatElapsed(rec.elapsedSec)}。押すと録音の窓を${open ? "たたむ" : "開く"}`} className="btn btn-chip voice-chip is-recording">
        <span aria-hidden="true" className="voice-dot">●</span>
        <span className="voice-time">{formatElapsed(rec.elapsedSec)}</span>
      </button>
    );
  } else if (phase === "paused") {
    chip = (
      <button {...chipProps} aria-label={`一時停止中 ${formatElapsed(rec.elapsedSec)}。押すと録音の窓を${open ? "たたむ" : "開く"}`} className="btn btn-chip voice-chip is-paused">
        <PauseIcon /> 一時停止中
      </button>
    );
  } else if (view === "send-error") {
    chip = <button {...chipProps} className="btn btn-chip voice-chip is-failed" title={rec?.error}>送れませんでした</button>;
  } else if (view === "steps") {
    chip = <button {...chipProps} className="btn btn-chip voice-chip is-working">文字起こし中…</button>;
  } else if (view === "draft" && left) {
    // 一部の欄だけ取り込んだ下書きは、窓を閉じたあとも残りを開き直せる（取り込んだ時点で音声は消えるが、下書きの文は残る）
    chip = (
      <>
        <button {...chipProps} className="btn btn-chip voice-chip is-ready">AIの下書き（残り{left}）</button>
        <button aria-label="診察を録音する" className="btn btn-chip voice-chip" disabled={busy} onClick={startClick} title="診察を録音して、AIの下書きを作る" type="button">
          <MicIcon /> 録音
        </button>
      </>
    );
  } else if (view === "draft") {
    const failed = latest.status === "failed" || stale;
    chip = (
      <button {...chipProps} className={`btn btn-chip voice-chip ${failed ? "is-failed" : "is-ready"}`}>
        {stale ? "AIの下書き（止まっています）" : failed ? "AIの下書き（失敗）" : "AIの下書き"}
      </button>
    );
  } else {
    chip = (
      <button aria-label="診察を録音する" className="btn btn-chip voice-chip" disabled={busy || latest === undefined} onClick={startClick} title="診察を録音して、AIの下書きを作る" type="button">
        <MicIcon /> 録音
      </button>
    );
  }

  let panel = null;
  if (panelShown && typeof document !== "undefined") {
    const collapse = () => setOpen(false);
    let body;
    let title;
    let tone = "";
    if (view === "recording") {
      const paused = phase === "paused";
      tone = paused ? "paused" : "recording";
      title = phase === "starting" ? "準備中…" : (
        <>
          {paused ? <PauseIcon size={16} /> : <span aria-hidden="true" className="voice-pulse" />}
          {paused ? "一時停止中" : phase === "cancelling" ? "中止しています…" : "録音中"}
        </>
      );
      body = phase === "starting" ? <div className="voice-panel-body"><p className="small muted">マイクを準備しています。</p></div> : (
        <VoiceRecordingView
          onCancel={() => setAsk({ kind: "cancel" })}
          onFinish={stopClick}
          onPause={() => recorderRef.current?.pause()}
          onResume={() => recorderRef.current?.resume()}
          onDoChart={(value) => recorderRef.current?.setDoChart(value)}
          rec={rec}
        />
      );
    } else if (view === "send-error") {
      tone = "failed";
      title = "送れませんでした";
      body = (
        <>
          <div className="voice-panel-body"><p className="alert alert-warn" role="alert">{rec?.error || "音声を送れませんでした。"}</p></div>
          <div className="voice-panel-actions"><button className="btn btn-primary" onClick={retrySend} type="button">再送</button></div>
        </>
      );
    } else if (view === "steps") {
      title = "AIの下書きを作っています";
      body = <VoiceStepsView phase={phase} quick={Boolean(rec?.segmented || latest?.segmented)} status={stepStatus} />;
    } else {
      tone = latest.status === "failed" || stale ? "failed" : "";
      title = "AIの下書き";
      body = (
        <VoiceDraftView
          content={content}
          encounterDate={encounterDate}
          encounterId={encounterId}
          exam={exam}
          key={latest.sessionId}
          onClose={collapse}
          onImport={onImport}
          onPatch={patch}
          onRetry={async () => {
            const payload = await api(`/v1/eye/voice-sessions/${latest.sessionId}/retry`, { method: "POST", body: { context: getContext() } });
            setLatest(payload.session);
            return payload.session;
          }}
          patientName={patientName}
          session={latest}
          setNotice={setNotice}
        />
      );
    }
    panel = createPortal(
      <VoicePanel onCollapse={collapse} panelRef={panelRef} title={title} tone={tone}>{body}</VoicePanel>,
      document.body
    );
  }

  return (
    <>
      {chip}
      <span aria-live="polite" className="sr-only" role="status">{announce}</span>
      {panel}
      {ask?.kind === "consent" ? (
        <ConfirmBox confirmLabel="同意を得た" onCancel={() => setAsk(null)} onConfirm={consentAndStart} title="録音の説明をして同意を得ましたか">
          <p className="small">患者さんに録音すること・使い道（カルテの下書き）を説明し、口頭で同意を得てください。同意はこの患者に記録され、取り消すまで続きます。</p>
        </ConfirmBox>
      ) : null}
      {ask?.kind === "cancel" ? (
        <ConfirmBox cancelLabel="録音を続ける" confirmLabel="中止して破棄" danger onCancel={() => setAsk(null)} onConfirm={cancelRecording} title="録音を中止して破棄しますか">
          <p className="small">録った音声は文字起こしせずに消します。</p>
        </ConfirmBox>
      ) : null}
      {ask?.kind === "leave" ? (
        <ConfirmBox
          confirmLabel="止めて移動"
          onCancel={() => setAsk(null)}
          onConfirm={() => { const go = ask.proceed; setAsk(null); recorderRef.current?.stop().catch(() => {}); go?.(); }}
          title={LEAVE_TEXT}
        >
          <p className="small">止めた録音はこのカルテの下書きになります。</p>
        </ConfirmBox>
      ) : null}
    </>
  );
}
