"use client";

import { Fragment, useState } from "react";
import { ChevronIcon, MicIcon } from "./chart-icons";
import { ConfirmBox } from "./modal";
import { formatDate } from "../lib/format";
import { formatElapsed, MAX_RECORDING_SEC } from "../lib/voice-recorder";
import { allImported, draftText, evidenceLines, importableFields, isStaleSession, mergeImported, nextVisitPlan, speakerLabel, speakersOf, SPEAKER_ROLES, VOICE_DRAFT_FIELDS, voiceSteps } from "../lib/voice-draft";
import { FLAG_LABELS, flagSegments } from "../lib/voice-flags";

// 録音の窓（2026-12 オーナー承認）。カルテの右下（右のオーダー欄の上・下の操作帯の上）に重ねる、閉じなくても診察を続けられる窓。
// 狭い画面（640px 以下）は下からの引き出し（components/voice-chip.js が body に出し、置き場所は CSS）。
// 中身は状態で変わる: 録音中・一時停止中 → 文字起こし・下書きの進み具合 → AIの下書き（欄ごとの取り込み）／失敗（やり直す）。
// 文字起こしの途中経過は出さない（リアルタイムの文字起こしはしない）。
const WORKING = new Set(["transcribing", "drafting"]);

// 窓の枠。見出しの右の［たたむ］は録音を止めない（Esc も同じ。components/voice-chip.js）
export function VoicePanel({ panelRef, title, tone = "", onCollapse, children }) {
  return (
    <section aria-labelledby="voice-panel-title" className={`voice-panel${tone ? ` is-${tone}` : ""}`} id="voice-panel" ref={panelRef} role="region">
      <header className="voice-panel-head">
        <h2 id="voice-panel-title">{title}</h2>
        <button aria-label="録音の窓をたたむ" className="btn btn-ghost voice-panel-collapse" onClick={onCollapse} title="たたむ（Esc）" type="button">
          <ChevronIcon dir="down" size={18} />
        </button>
      </header>
      {children}
    </section>
  );
}

// 入力の大きさの小さな波形（直近 3 秒。100ms ごとの棒）
export function VoiceWaveform({ levels = [] }) {
  const bars = 30;
  const padded = [...Array(Math.max(0, bars - levels.length)).fill(0), ...levels.slice(-bars)];
  return (
    <svg aria-hidden="true" className="voice-wave" focusable="false" preserveAspectRatio="none" viewBox={`0 0 ${bars * 4} 32`}>
      {padded.map((level, index) => {
        const height = Math.max(2, Math.round(level * 30));
        return <rect height={height} key={index} rx="1" width="2.4" x={index * 4 + 0.8} y={(32 - height) / 2} />;
      })}
    </svg>
  );
}

// 録音中・一時停止中: 経過 / 上限、波形、マイクの名前、保存できた塊、無音の警告、［一時停止｜再開］［中止］［完了］
export function VoiceRecordingView({ rec, onPause, onResume, onCancel, onFinish }) {
  const paused = rec.phase === "paused";
  const cancelling = rec.phase === "cancelling";
  const produced = rec.produced || 0;
  const uploaded = Math.min(rec.uploaded || 0, produced);
  return (
    <>
      <div className="voice-panel-body">
        <p className="voice-rec-time">
          <strong>{formatElapsed(rec.elapsedSec)}</strong>
          <span className="muted"> / {formatElapsed(MAX_RECORDING_SEC)}</span>
        </p>
        <VoiceWaveform levels={paused ? [] : rec.levels} />
        <p className="voice-rec-meta small">
          <span className="voice-rec-mic"><MicIcon size={14} /><span>{rec.micLabel || "マイク"}</span></span>
          <span className={uploaded < produced ? "voice-rec-save is-pending" : "voice-rec-save"}>
            {produced ? `${uploaded < produced ? "保存中" : "✓ 保存済み"} ${uploaded}/${produced}` : "30秒ごとに保存"}
          </span>
        </p>
        {rec.silent && !paused ? <p className="alert alert-warn voice-silence" role="alert">音が入っていません。マイクを確かめてください</p> : null}
      </div>
      <div className="voice-panel-actions">
        {paused ? (
          <button className="btn btn-ghost" disabled={cancelling} onClick={onResume} type="button">再開</button>
        ) : (
          <button className="btn btn-ghost" disabled={cancelling} onClick={onPause} type="button">一時停止</button>
        )}
        <button className="btn btn-ghost danger-text" disabled={cancelling} onClick={onCancel} type="button">中止</button>
        <button className="btn btn-primary" disabled={cancelling} onClick={onFinish} type="button">完了</button>
      </div>
    </>
  );
}

// 完了のあと: ✓録音 → ●文字起こし → ○下書き。閉じても診察を続けられる
export function VoiceStepsView({ phase, status }) {
  const steps = voiceSteps(phase, status);
  return (
    <div className="voice-panel-body">
      <ol aria-label="進み具合" className="voice-steps">
        {steps.map((step) => (
          <li aria-current={step.state === "active" ? "step" : undefined} className={`is-${step.state}`} key={step.key}>
            <span aria-hidden="true" className="voice-step-mark">{step.state === "done" ? "✓" : step.state === "active" ? "●" : "○"}</span>
            {step.label}
            <span className="sr-only">{step.state === "done" ? "（済み）" : step.state === "active" ? "（いま）" : "（まだ）"}</span>
          </li>
        ))}
      </ol>
      <p className="small muted">10〜20秒ほどで下書きができます。このまま診察を続けられます。</p>
    </div>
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

// AIの下書き（窓の中身）。上に患者名と日付（取り違えを防ぐ）、欄ごとに下書きと根拠と［取り込む］、話者、文字起こし、［破棄］［すべて取り込む］。
// 失敗・途中で止まったものは理由と［やり直す］
export function VoiceDraftView({ session, content, encounterId, patientName, encounterDate, onClose, onImport, onPatch, onRetry, setNotice }) {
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
    // 1 欄でも取り込んだら取り込み済み（サーバーは音声を消す。文字起こしと下書きは残り、この窓では続けて取り込める）
    await onPatch({ status: "imported", importedFields: merged });
    if (closeAfter || allImported(draft, merged)) onClose();
  });

  return (
    <>
      <div className="voice-panel-body">
        <p className="voice-patient"><strong>{patientName || "（氏名なし）"}</strong> 様 ・ {formatDate(encounterDate)} のカルテ</p>
        {mismatch ? <p className="alert alert-danger">この下書きは別のカルテの録音です。取り込めません。</p> : null}
        {error ? <p className="alert alert-danger" role="alert">{error}</p> : null}
        {failed ? (
          <div className="alert alert-warn voice-failed">
            <span>{stale ? "文字起こし・下書きが途中で止まっています。" : "文字起こし・下書きを作れませんでした。"}{session.error?.code ? `（${session.error.code}）` : ""}</span>
            <button className="btn btn-chip" disabled={busy} onClick={() => run(onRetry)} type="button">{busy ? "やり直し中…" : "やり直す"}</button>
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
      </div>
      <div className="voice-panel-actions">
        {session.status === "imported" ? <span className="voice-discard" /> : (
          <button className="btn btn-ghost danger-text voice-discard" disabled={busy} onClick={() => setConfirmDiscard(true)} type="button">破棄</button>
        )}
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
    </>
  );
}
