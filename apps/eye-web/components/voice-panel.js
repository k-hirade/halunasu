"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { ChevronIcon, MicIcon } from "./chart-icons";
import { ConfirmBox } from "./modal";
import { formatDate } from "../lib/format";
import { formatElapsed, MAX_RECORDING_SEC } from "../lib/voice-recorder";
import { useFloatingPanel } from "../lib/voice-panel-rect";
import {
  doctorEditBase, doctorEditText, draftField, draftText, effectiveDraft, evidenceLines, hasNewerDraft, isStaleSession, mergeImported, nextVisitPlan, numberWarningLines, speakerLabel, speakerSummary,
  SPEAKER_ROLES, unchangedFields, VOICE_DRAFT_FIELDS, voiceSteps
} from "../lib/voice-draft";
import { checkVoiceNumbers } from "@halunasu/eye-core";
import { FLAG_LABELS, flagSegments } from "../lib/voice-flags";

// 録音の窓（2026-12 オーナー承認）。カルテの右下（右のオーダー欄の上・下の操作帯の上）に重ねる、閉じなくても診察を続けられる窓。
// 狭い画面（640px 以下）は下からの引き出し（components/voice-chip.js が body に出し、置き場所は CSS）。
// 中身は状態で変わる: 録音中・一時停止中 → 文字起こし・下書きの進み具合 → AIの下書き（欄ごとの取り込み）／失敗（やり直す）。
// 文字起こしの途中経過（文）は出さない。録音しながら文字起こしするとき（2026-12）は、できた行の数だけを小さく出す。
const WORKING = new Set(["transcribing", "drafting"]);

// 窓を引っぱって大きさを変える縁と角（右下基準の窓。lib/voice-panel-rect.js）
const RESIZE_EDGES = ["top", "bottom", "left", "right", "top-left", "top-right", "bottom-left", "bottom-right"];

// 窓の枠。見出しの右の［たたむ］は録音を止めない（Esc も同じ。components/voice-chip.js）
// 見出しを引っぱると動かせる。縁・角を引っぱると大きさを変えられる（決まった範囲の中）。見出しのダブルクリックで元の位置と大きさに戻す。
export function VoicePanel({ panelRef, title, tone = "", onCollapse, children }) {
  const floating = useFloatingPanel();
  return (
    <section aria-labelledby="voice-panel-title" className={`voice-panel${tone ? ` is-${tone}` : ""}${floating.movable ? " is-movable" : ""}`} id="voice-panel" ref={panelRef} role="region" style={floating.style}>
      {floating.movable ? RESIZE_EDGES.map((edge) => <span aria-hidden="true" className={`voice-resize is-${edge}`} key={edge} onPointerDown={floating.startResize(edge)} />) : null}
      <header className="voice-panel-head" onDoubleClick={floating.reset} onPointerDown={floating.startMove} title={floating.movable ? "引っぱって動かせます（ダブルクリックで元の位置）" : undefined}>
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

// 録音中・一時停止中: 経過 / 上限、波形、マイクの名前、保存できた塊（区切り）、話した内容の行数、無音の警告、［一時停止｜再開］［中止］［完了］
export function VoiceRecordingView({ rec, onPause, onResume, onCancel, onFinish, onDoChart }) {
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
          <span className={uploaded < produced ? "voice-rec-save is-pending" : "voice-rec-save"} title="録音は話の区切り（30〜45秒）ごとにサーバーへ保存し、そのつど裏で文字に起こします">
            {produced ? (uploaded < produced ? `音声を保存中（${uploaded}/${produced}区切り）` : `✓ 音声 ${produced}区切り 保存済み`) : rec.segmented ? "話の区切りで保存" : "30秒ごとに保存"}
          </span>
          {rec.lineCount ? <span className="voice-rec-lines">話した内容（{rec.lineCount}行）</span> : null}
        </p>
        {onDoChart ? (
          <div aria-label="Do カルテ" className="voice-do small" role="radiogroup">
            <span>Do カルテ</span>
            {[[true, "する"], [false, "しない"]].map(([value, label]) => (
              <button
                aria-checked={Boolean(rec.doChart) === value}
                className={`btn btn-chip${Boolean(rec.doChart) === value ? " is-on" : ""}`}
                disabled={cancelling}
                key={label}
                onClick={() => onDoChart(value)}
                role="radio"
                title={value ? "前回の記載を土台にして、変わったこと・新しく言われたことだけを下書きにします" : "会話の内容を下書きにします（いまカルテにある文は繰り返しません）"}
                type="button"
              >{label}</button>
            ))}
          </div>
        ) : null}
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
export function VoiceStepsView({ phase, status, quick = false }) {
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
      <p className="small muted">{quick ? "10秒ほどで下書きができます。" : "10〜20秒ほどで下書きができます。"}このまま診察を続けられます。</p>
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

// 直した文を保存するまでの待ち（打ち終わってから PATCH の edits で送る）
const EDIT_SAVE_MS = 800;

// 欄の文の高さ（行の数。2〜8 行）
function rowsFor(text) {
  const lines = String(text || "").split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 28)), 0);
  return Math.min(8, Math.max(2, lines));
}

// サーバーに残っている医師の直し（窓を開き直したとき）
function initialEdits(session) {
  const edits = {};
  for (const field of VOICE_DRAFT_FIELDS) {
    const text = doctorEditText(session, field.key);
    if (text !== null) edits[field.key] = text;
  }
  return edits;
}

// AIの下書き（窓の中身）。上に患者名と日付（取り違えを防ぐ）、欄ごとに下書き（直せる）・数値の警告・要確認・根拠と［取り込む］、
// 変更なしの欄、話者、文字起こし、［破棄］［すべて取り込む］。失敗・途中で止まったものは理由と［やり直す］。
// - 下書きは欄ごとに「足す文」（いまのカルテに無いことだけ）。医師は窓の中で直してから取り込める（取り込むのは直した文）。
// - 直した欄は新しい下書きが来ても上書きしない。「新しい内容があります［反映］」を出し、押したら新しい文に置き換える。
// - 食い違い（メモは右・会話は左など）は「要確認」の行（取り込まない）。数値は今日の検査の値と照合して警告する（AI ではなく決まった規則）。
// exam は今日の検査の値（lib/voice-context.js の examContext の形）
export function VoiceDraftView({ session, content, exam, encounterId, patientName, encounterDate, onClose, onImport, onPatch, onRetry, setNotice }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [setWeeks, setSetWeeks] = useState(true);
  const draft = session.draft || {};
  // 医師の直し（欄 → 文）と、直し始めたときの AI の文（新しい内容が来たかを見る）
  const [edits, setEdits] = useState(() => initialEdits(session));
  const [bases, setBases] = useState(() => Object.fromEntries(Object.keys(initialEdits(session)).map((key) => [key, doctorEditBase(session, key) ?? draftText(session.draft || {}, key)])));
  const pendingRef = useRef({});
  const timerRef = useRef(null);
  const patchRef = useRef(onPatch);
  patchRef.current = onPatch;
  const imported = session.importedFields || [];
  const flat = effectiveDraft(draft, edits);
  const shownFields = VOICE_DRAFT_FIELDS.filter((field) => {
    const item = draftField(draft, field.key);
    return item.add || item.conflicts.length || field.key in edits;
  });
  const fields = shownFields.filter((field) => String(flat[field.key] || "").trim()).map((field) => field.key);
  const unchanged = unchangedFields(draft).filter((key) => !(key in edits));
  const remaining = fields.filter((key) => !imported.includes(key));
  const stale = isStaleSession(session);
  const failed = session.status === "failed" || stale;
  const working = WORKING.has(session.status) && !stale;
  // 別のカルテの録音は取り込ませない（取り違え防止）
  const mismatch = Boolean(session.encounterId && session.encounterId !== encounterId);
  const roles = session.speakerRoles || {};
  const transcript = session.transcript || [];
  const speakers = speakerSummary(transcript);
  const weeksOffer = String(flat.nextVisit || "").trim() ? nextVisitPlan(flat.nextVisit, content || {}).weeks : null;

  // 直した文を送る（まとめて 1 回の PATCH）。失敗しても取り込みには直した文を使う
  const saveEdits = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    const body = pendingRef.current;
    pendingRef.current = {};
    if (!Object.keys(body).length) return Promise.resolve();
    return Promise.resolve(patchRef.current({ edits: body })).catch(() => setError("直した文を保存できませんでした。取り込みには直した文を使います。"));
  }, []);
  // 窓をたたむ・閉じるときは、まだ送っていない直しを送る
  useEffect(() => () => { saveEdits(); }, [saveEdits]);

  function editField(key, text) {
    setEdits((current) => ({ ...current, [key]: text }));
    setBases((current) => (key in current ? current : { ...current, [key]: draftText(draft, key) }));
    pendingRef.current = { ...pendingRef.current, [key]: text };
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(saveEdits, EDIT_SAVE_MS);
  }

  // ［反映］: 新しい AI の文に置き換える
  function reflect(key) {
    const add = draftText(draft, key);
    setEdits((current) => ({ ...current, [key]: add }));
    setBases((current) => ({ ...current, [key]: add }));
    pendingRef.current = { ...pendingRef.current, [key]: add };
    saveEdits();
  }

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
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    const result = onImport(flat, keys, { setWeeks });
    const merged = mergeImported(imported, result.imported);
    // 直した文も一緒に送る（サーバーは取り込んだ文が直したものかを記録する）
    const body = { ...pendingRef.current };
    for (const key of keys) if (key in edits) body[key] = edits[key];
    pendingRef.current = {};
    // 1 欄でも取り込んだら取り込み済み（サーバーは音声を消す。文字起こしと下書きは残り、この窓では続けて取り込める）
    await onPatch({ status: "imported", importedFields: merged, ...(Object.keys(body).length ? { edits: body } : {}) });
    if (closeAfter || (fields.length > 0 && fields.every((key) => merged.includes(key)))) onClose();
  });

  return (
    <>
      <div className="voice-panel-body">
        <p className="voice-patient"><strong>{patientName || "（氏名なし）"}</strong> 様 ・ {formatDate(encounterDate)} のカルテ</p>
        {typeof session.doChart === "boolean" ? <p className="voice-do-made small muted">{session.doChart ? "Do カルテとして作成（前回からの変化だけ）" : "Do なしで作成"}</p> : null}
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
            <p className="muted small">AIが会話から作った、いまのカルテに足す文です。直してから取り込めます。左右・否定・数値を確かめてください。</p>
            {shownFields.length || unchanged.length ? null : <p className="muted">下書きにできる内容がありませんでした。</p>}
            <div className="voice-fields">
              {shownFields.map((field) => {
                const done = imported.includes(field.key);
                const item = draftField(draft, field.key);
                const touched = field.key in edits;
                const text = flat[field.key] || "";
                const fresh = !done && hasNewerDraft({ touched, base: bases[field.key], add: item.add });
                const edited = touched && text !== item.add;
                const warnings = text.trim() ? numberWarningLines(checkVoiceNumbers(text, exam || {})) : [];
                const lines = evidenceLines(session, field.key);
                const inputId = `voice-edit-${field.key}`;
                return (
                  <section className={`voice-field${done ? " is-imported" : ""}`} key={field.key}>
                    <div className="voice-field-head">
                      <label htmlFor={done || !(item.add || touched) ? undefined : inputId}>
                        <strong>{field.label}</strong>
                        {edited ? <span className="muted small voice-edited">（直しました）</span> : null}
                      </label>
                      {done ? <span className="tag tag-ok">取り込み済み</span> : text.trim() ? (
                        <button aria-label={`${field.label}を取り込む`} className="btn btn-chip" disabled={busy || mismatch} onClick={() => importKeys([field.key], false)} type="button">取り込む</button>
                      ) : null}
                    </div>
                    {fresh ? (
                      <p className="voice-fresh small" role="status">
                        新しい内容があります
                        <button aria-label={`${field.label}に新しい内容を反映`} className="btn btn-chip" disabled={busy} onClick={() => reflect(field.key)} type="button">反映</button>
                      </p>
                    ) : null}
                    {done ? <p className="voice-text"><FlaggedText text={text} /></p> : item.add || touched ? (
                      <textarea
                        className="input voice-edit"
                        disabled={busy || mismatch}
                        id={inputId}
                        onChange={(event) => editField(field.key, event.target.value)}
                        rows={rowsFor(text)}
                        value={text}
                      />
                    ) : null}
                    {warnings.length && !done ? (
                      <ul aria-label={`${field.label}の数値の確認`} className="voice-warnings small">
                        {warnings.map((warning, index) => <li key={index}><span aria-hidden="true">⚠ </span>{warning}</li>)}
                      </ul>
                    ) : null}
                    {item.conflicts.length ? (
                      <ul aria-label={`${field.label}の要確認`} className="voice-conflicts small">
                        {item.conflicts.map((conflict, index) => (
                          <li key={index}>
                            <span className="tag tag-warn">要確認</span>
                            <span>{conflict.text}{conflict.reason ? <span className="muted">（{conflict.reason}）</span> : null}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {field.key === "nextVisit" && weeksOffer !== null && !done ? (
                      <label className="voice-weeks small"><input checked={setWeeks} onChange={(event) => setSetWeeks(event.target.checked)} type="checkbox" /> 次回の週に {weeksOffer}週 を入れる</label>
                    ) : null}
                    {lines.length ? (
                      <ul aria-label={`${field.label}の根拠`} className="voice-evidence muted small">
                        {lines.map((line) => <li key={line.i}><span className="voice-speaker">{speakerLabel(line.speaker, roles)}：</span>{line.text}</li>)}
                      </ul>
                    ) : null}
                  </section>
                );
              })}
            </div>
            {unchanged.length ? (
              <p className="voice-unchanged small muted"><span className="tag">変更なし</span> {VOICE_DRAFT_FIELDS.filter((field) => unchanged.includes(field.key)).map((field) => field.label).join("・")}</p>
            ) : null}
          </>
        ) : null}
        {transcript.length ? (
          <details className="voice-transcript">
            <summary>文字起こし（{transcript.length}行）</summary>
            {speakers.length ? (
              <div aria-label="話した人" className="voice-speakers" role="group">
                <p className="small muted">話した人（AIの見立て）。違うときだけ直してください。</p>
                {speakers.map((item) => (
                  <label className="voice-speaker-row small" key={item.speaker} title={item.first}>
                    <span className="voice-speaker-name">{item.name}</span>
                    <span className="voice-speaker-first muted">「{item.first}」（{item.lines}行）</span>
                    <select aria-label={`${item.name}の役割`} className="input" disabled={busy} onChange={(event) => run(() => onPatch({ speakerRoles: { ...roles, [item.speaker]: event.target.value } }))} value={roles[item.speaker] || ""}>
                      <option value="">未設定</option>
                      {SPEAKER_ROLES.map((role) => <option key={role.value} value={role.value}>{role.label}</option>)}
                    </select>
                  </label>
                ))}
              </div>
            ) : null}
            <ol>
              {transcript.map((line) => <li key={line.i}><span className="voice-speaker">{speakerLabel(line.speaker, roles)}：</span>{line.text}</li>)}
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
          onConfirm={() => { setConfirmDiscard(false); pendingRef.current = {}; run(async () => { await onPatch({ status: "discarded" }); setNotice?.("AIの下書きと録音を破棄しました。"); onClose(); }); }}
          title="AIの下書きと録音を破棄しますか？"
        >
          <p className="small">カルテに取り込んだ文はそのまま残ります。</p>
        </ConfirmBox>
      ) : null}
    </>
  );
}
