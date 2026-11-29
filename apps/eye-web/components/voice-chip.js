"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useEyeApi, useEyeFileTransfer } from "./eye-api";
import { MicIcon } from "./chart-icons";
import { ConfirmBox, Modal } from "./modal";
import { formatDate } from "../lib/format";
import { createVoiceRecorder, describeStartError, formatElapsed, isConsentRequired } from "../lib/voice-recorder";
import { allImported, draftText, isStaleSession, evidenceLines, importableFields, mergeImported, nextVisitPlan, speakerLabel, speakersOf, SPEAKER_ROLES, VOICE_DRAFT_FIELDS } from "../lib/voice-draft";
import { FLAG_LABELS, flagSegments } from "../lib/voice-flags";
import { guardedLinkTarget, setNavigationGuard } from "../lib/voice-guard";

// 診察の録音 → 文字起こし → AIの下書き（2026-11）。カルテの見出しの小さなボタン 1 つと、下書きのダイアログ 1 つだけ（画面の形は変えない）。
// - 医師（canFinalize）の編集できるカルテだけに出す（出し分けは呼ぶ側）。
// - 初めての患者は「録音の説明をして同意を得ましたか」を確かめ、同意を記録してから録る。
// - 録音中は「● 03:12 停止」、止めたら「文字起こし中…」、できたら「AIの下書き」でダイアログを開く。
// - 録音中に画面を離れようとしたら止めるか聞く。録音は始めたカルテに結び付く（離れても同じセッションで文字起こしまで進める）。
// - 取り込みは医師が押した欄だけ。取り込んだら取り込み済みにする（音声はサーバーで消す）。
const LEAVE_TEXT = "録音中です。録音を止めて移動しますか？";
const POLL_MS = 4000;
const WORKING = new Set(["transcribing", "drafting"]);

export function VoiceChip({ encounterId, patientId, patientName, encounterDate, content, onImport, setNotice }) {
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
  const localBusy = ["starting", "recording", "uploading", "transcribing"].includes(phase);
  useEffect(() => {
    if (localBusy || !latest || !WORKING.has(latest.status) || isStaleSession(latest)) return undefined;
    const timer = setTimeout(load, POLL_MS);
    return () => clearTimeout(timer);
  }, [latest, load, localBusy]);

  // 録音中: 画面の移動（リンク・router.push）とタブを閉じる操作を止めて聞く。送り終えるまではタブを閉じる操作だけ止める
  const recording = phase === "recording" || phase === "starting";
  const sending = phase === "uploading";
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
    const recorder = createVoiceRecorder({ api, transfer, encounterId, onChange: setRec });
    recorderRef.current = recorder;
    try {
      await recorder.start();
    } catch (error) {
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
      else if (rec.session.status === "ready") noticeRef.current?.("AIの下書きができました。見出しの「AIの下書き」で確かめて取り込めます。");
      recorderRef.current = null;
      setRec(null);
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

  if (!available) return null;

  let chip;
  if (phase === "starting") {
    chip = <button className="btn btn-chip voice-chip" disabled type="button"><MicIcon /> 準備中…</button>;
  } else if (phase === "recording") {
    const level = Math.round((rec?.level || 0) * 100);
    chip = (
      <button aria-label={`録音中 ${formatElapsed(rec.elapsedSec)}。押すと停止`} className="btn btn-chip voice-chip is-recording" onClick={stopClick} type="button">
        <span aria-hidden="true" className="voice-dot">●</span>
        <span className="voice-time">{formatElapsed(rec.elapsedSec)}</span>
        <span aria-hidden="true" className="voice-meter"><span style={{ transform: `scaleY(${Math.max(0.08, level / 100)})` }} /></span>
        停止
      </button>
    );
  } else if (phase === "idle" && latest && isStaleSession(latest)) {
    // 文字起こし・下書きが止まったまま（6 分超）。ダイアログの［やり直す］で頼み直す
    chip = <button className="btn btn-chip voice-chip is-failed" onClick={() => setOpen(true)} type="button">AIの下書き（止まっています）</button>;
  } else if (phase === "uploading" || phase === "transcribing" || (latest && WORKING.has(latest.status) && phase !== "error")) {
    chip = <button aria-live="polite" className="btn btn-chip voice-chip is-working" disabled type="button">文字起こし中…</button>;
  } else if (phase === "error") {
    chip = <button className="btn btn-chip voice-chip is-failed" onClick={retrySend} title={rec?.error} type="button">送れませんでした 再送</button>;
  } else if (latest && (latest.status === "ready" || latest.status === "failed")) {
    chip = (
      <button className={`btn btn-chip voice-chip ${latest.status === "failed" ? "is-failed" : "is-ready"}`} onClick={() => setOpen(true)} type="button">
        {latest.status === "failed" ? "AIの下書き（失敗）" : "AIの下書き"}
      </button>
    );
  } else {
    chip = (
      <button aria-label="診察を録音する" className="btn btn-chip voice-chip" disabled={busy || latest === undefined} onClick={startClick} title="診察を録音して、AIの下書きを作る" type="button">
        <MicIcon /> 録音
      </button>
    );
    // 一部の欄だけ取り込んだ下書きは、窓を閉じたあとも残りを開き直せる（取り込んだ時点で音声は消えるが、下書きの文は残る）
    const left = latest?.status === "imported" ? importableFields(latest.draft || {}).filter((key) => !(latest.importedFields || []).includes(key)).length : 0;
    if (left) {
      chip = (
        <>
          <button className="btn btn-chip voice-chip is-ready" onClick={() => setOpen(true)} type="button">AIの下書き（残り{left}）</button>
          {chip}
        </>
      );
    }
  }

  return (
    <>
      {chip}
      {ask?.kind === "consent" ? (
        <ConfirmBox confirmLabel="同意を得た" onCancel={() => setAsk(null)} onConfirm={consentAndStart} title="録音の説明をして同意を得ましたか">
          <p className="small">患者さんに録音すること・使い道（カルテの下書き）を説明し、口頭で同意を得てください。同意はこの患者に記録され、取り消すまで続きます。</p>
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
      {open && latest ? (
        <VoiceDraftDialog
          content={content}
          encounterDate={encounterDate}
          encounterId={encounterId}
          onClose={() => setOpen(false)}
          onImport={onImport}
          onPatch={patch}
          onRetry={async () => {
            const payload = await api(`/v1/eye/voice-sessions/${latest.sessionId}/retry`, { method: "POST", body: {} });
            setLatest(payload.session);
            return payload.session;
          }}
          patientName={patientName}
          session={latest}
          setNotice={setNotice}
        />
      ) : null}
    </>
  );
}

// 文に左右・否定・数値の印を付けて出す
export function FlaggedText({ text }) {
  return flagSegments(text).map((segment, index) => (
    segment.kind
      ? <mark className={`voice-flag is-${segment.kind}`} key={index} title={FLAG_LABELS[segment.kind]}>{segment.text}</mark>
      : <Fragment key={index}>{segment.text}</Fragment>
  ));
}

// AIの下書きのダイアログ。上に患者名と日付（取り違えを防ぐ）、欄ごとに下書きと根拠、［取り込む］［すべて取り込む］、話者、文字起こし、［破棄］
export function VoiceDraftDialog({ session, content, encounterId, patientName, encounterDate, onClose, onImport, onPatch, onRetry, setNotice }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [setWeeks, setSetWeeks] = useState(true);
  const draft = session.draft || {};
  const imported = session.importedFields || [];
  const fields = importableFields(draft);
  const remaining = fields.filter((key) => !imported.includes(key));
  const stale = isStaleSession(session);
  const failed = session.status === "failed" || stale;
  const working = WORKING.has(session.status) && !stale;
  // 別のカルテの録音は取り込ませない（取り違え防止）
  const mismatch = Boolean(session.encounterId && session.encounterId !== encounterId);
  const roles = session.speakerRoles || {};
  const transcript = session.transcript || [];
  const speakers = speakersOf(transcript);
  const weeksOffer = draftText(draft, "nextVisit") ? nextVisitPlan(draft.nextVisit, content || {}).weeks : null;

  async function run(task) {
    setBusy(true);
    setError("");
    try {
      await task();
    } catch (taskError) {
      setError(taskError.message || "うまくいきませんでした。");
    } finally {
      setBusy(false);
    }
  }

  const importKeys = (keys, closeAfter) => run(async () => {
    const result = onImport(draft, keys, { setWeeks });
    const merged = mergeImported(imported, result.imported);
    // 1 欄でも取り込んだら取り込み済み（サーバーは音声を消す。文字起こしと下書きは残り、このダイアログでは続けて取り込める）
    await onPatch({ status: "imported", importedFields: merged });
    if (closeAfter || allImported(draft, merged)) onClose();
  });

  return (
    <Modal busy={busy} className="dialog dialog-wide voice-dialog" labelledBy="voice-heading" onClose={onClose}>
      <h2 id="voice-heading">AIの下書き</h2>
      <p className="voice-patient"><strong>{patientName || "（氏名なし）"}</strong> 様 ・ {formatDate(encounterDate)} のカルテ</p>
      {mismatch ? <p className="alert alert-danger">この下書きは別のカルテの録音です。取り込めません。</p> : null}
      {error ? <p className="alert alert-danger" role="alert">{error}</p> : null}
      {failed ? (
        <div className="alert alert-warn voice-failed">
          <span>{stale ? "文字起こし・下書きが途中で止まっています。" : "文字起こし・下書きを作れませんでした。"}{session.error?.code ? `（${session.error.code}）` : ""}</span>
          <button className="btn btn-chip" disabled={busy} onClick={() => run(onRetry)} type="button">やり直す</button>
        </div>
      ) : null}
      {working ? <p className="alert alert-info">文字起こし中…</p> : null}
      {!failed && !working ? (
        <>
          <p className="muted small">AIが会話から作った下書きです。<mark className="voice-flag is-side">左右</mark>・<mark className="voice-flag is-negation">否定</mark>・<mark className="voice-flag is-number">数値</mark>を確かめてから取り込んでください。</p>
          {fields.length ? null : <p className="muted">下書きにできる内容がありませんでした。</p>}
          <div className="voice-fields">
            {VOICE_DRAFT_FIELDS.filter((field) => fields.includes(field.key)).map((field) => {
              const done = imported.includes(field.key);
              const lines = evidenceLines(session, field.key);
              return (
                <section className={`voice-field${done ? " is-imported" : ""}`} key={field.key}>
                  <div className="voice-field-head">
                    <strong>{field.label}</strong>
                    {done ? <span className="tag tag-ok">取り込み済み</span> : (
                      <button aria-label={`${field.label}を取り込む`} className="btn btn-chip" disabled={busy || mismatch} onClick={() => importKeys([field.key], false)} type="button">取り込む</button>
                    )}
                  </div>
                  <p className="voice-text"><FlaggedText text={draftText(draft, field.key)} /></p>
                  {field.key === "nextVisit" && weeksOffer !== null && !done ? (
                    <label className="voice-weeks small"><input checked={setWeeks} onChange={(event) => setSetWeeks(event.target.checked)} type="checkbox" /> 次回の週に {weeksOffer}週 を入れる</label>
                  ) : null}
                  {lines.length ? (
                    <ul aria-label={`${field.label}の根拠`} className="voice-evidence muted small">
                      {lines.map((line) => <li key={line.i}><span className="voice-speaker">{speakerLabel(line.speaker, roles)}</span>{line.text}</li>)}
                    </ul>
                  ) : null}
                </section>
              );
            })}
          </div>
        </>
      ) : null}
      {speakers.length ? (
        <div className="voice-speakers">
          {speakers.map((speaker) => (
            <label className="small" key={speaker}>
              話者{speaker}
              <select aria-label={`話者${speaker}の役割`} className="input" disabled={busy} onChange={(event) => run(() => onPatch({ speakerRoles: { ...roles, [speaker]: event.target.value } }))} value={roles[speaker] || ""}>
                <option value="">未設定</option>
                {SPEAKER_ROLES.map((role) => <option key={role.value} value={role.value}>{role.label}</option>)}
              </select>
            </label>
          ))}
        </div>
      ) : null}
      {transcript.length ? (
        <details className="voice-transcript">
          <summary>文字起こし（{transcript.length}行）</summary>
          <ol>
            {transcript.map((line) => <li key={line.i}><span className="voice-speaker">{speakerLabel(line.speaker, roles)}</span>{line.text}</li>)}
          </ol>
        </details>
      ) : null}
      <div className="dialog-actions">
        {session.status === "imported" ? <span className="voice-discard" /> : (
          <button className="btn btn-ghost danger-text voice-discard" disabled={busy} onClick={() => setConfirmDiscard(true)} type="button">破棄</button>
        )}
        <button className="btn btn-ghost" onClick={onClose} type="button">閉じる</button>
        {!failed && !working ? (
          <button className="btn btn-primary" disabled={busy || mismatch || !remaining.length} onClick={() => importKeys(remaining, true)} type="button">すべて取り込む</button>
        ) : null}
      </div>
      {confirmDiscard ? (
        <ConfirmBox
          confirmLabel="破棄する"
          danger
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={() => { setConfirmDiscard(false); run(async () => { await onPatch({ status: "discarded" }); setNotice?.("AIの下書きと録音を破棄しました。"); onClose(); }); }}
          title="AIの下書きと録音を破棄しますか？"
        >
          <p className="small">カルテに取り込んだ文はそのまま残ります。</p>
        </ConfirmBox>
      ) : null}
    </Modal>
  );
}
