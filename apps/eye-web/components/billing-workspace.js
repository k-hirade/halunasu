"use client";

import Link from "next/link";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { DateInput } from "./date-input";
import { useEyeApi, useEyeFileTransfer } from "./eye-api";
import { Modal } from "./modal";
import { usePrintSettings } from "./print-settings";
import { UnapprovedTag } from "./chart-approval";
import { PatientRegisterDialog } from "./patient-register-dialog";
import { BILLING_TABS, billingRows, changedFields, countByState, diffChips, diffItems, groupByCategory, isBlocked, itemDisplayName, itemSummary, receptionStatusOf, selectableRows } from "../lib/billing-diff";
import { addDays, ageOn, APPOINTMENT_STATUS_LABELS, DIAGNOSIS_STATUS_LABELS, formatDate, SEX_LABELS, todayIso, VISIT_TYPE_LABELS } from "../lib/format";
import { ChevronIcon, CloseIcon } from "./chart-icons";

const EYE = { od: "右", os: "左", ou: "両" };
const MAX_CHIPS = 3;

// 会計連携（デジカルの ORCA 連動版の会計と同じ流れ）。
// 確定したカルテを 1 人ずつ［連携］→ 確認 → レセコンへ渡す（今はレセコンが取り込む CSV を保存する）→ 受付が会計待なら会計済。
// 連携のあとでカルテを直すと「再計待」になり、前回との差分を見てからもう一度連携する。
// まとめての連携（選んだ人の CSV）・全件 CSV・連携の記録は補助として残す。品目はここでは直さない（カルテで直す）。
export function BillingWorkspace() {
  const api = useEyeApi();
  const transfer = useEyeFileTransfer();
  const [date, setDate] = useState(todayIso());
  const [day, setDay] = useState(null);
  const [appointments, setAppointments] = useState([]);
  const [facilityName, setFacilityName] = useState("");
  const [selected, setSelected] = useState(new Set());
  const [tab, setTab] = useState(null);
  const [open, setOpen] = useState(new Set());
  const [showLog, setShowLog] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [confirmBulk, setConfirmBulk] = useState(false); // まとめて連携の確認
  const [cancelling, setCancelling] = useState(null); // 連携を取り消す確認を開いている行
  const [editingPatient, setEditingPatient] = useState(null); // 患者番号を入れるために開いた患者情報
  const [sending, setSending] = useState(null); // 確認ダイアログを開いている行
  const [failures, setFailures] = useState({}); // encounterId → 連携に失敗した理由
  const [error, setError] = useState("");
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [lastRun, setLastRun] = useState(null);
  const [printIds, setPrintIds] = useState(null);
  // 印刷の前に紙面を確かめる（デジカルの帳票が別タブの PDF で開くのと同じく、まず紙面のプレビューを出し、［印刷］で印刷する）
  const [previewIds, setPreviewIds] = useState(null);
  const [printAfterSend, setPrintAfterSend] = useState(false);
  const printSettings = usePrintSettings();
  const requestRef = useRef(0);

  // 選んでいた人のうち、未連携のままの人だけを残す
  const load = useCallback(async () => {
    const ticket = ++requestRef.current;
    const [payload, reception] = await Promise.all([
      api(`/v1/eye/billing/day?date=${date}`),
      // 受付の状態・受付番号は一覧の補助。読めなくても会計連携はできる
      api(`/v1/eye/appointments?date=${date}`).catch(() => ({ appointments: [] }))
    ]);
    if (ticket !== requestRef.current) return;
    setDay(payload);
    setAppointments(reception.appointments || []);
    const pending = new Set(payload.encounters.filter((item) => item.handoff.state === "pending").map((item) => item.encounterId));
    setSelected((current) => new Set([...current].filter((id) => pending.has(id))));
  }, [api, date]);

  useEffect(() => {
    load().catch((nextError) => setError(nextError.message));
  }, [load]);

  // URL の ?date=（経営データ集計の「未送信」から開いたとき）。前の日付の応答は requestRef で捨てる
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("date");
    if (requested && /^\d{4}-\d{2}-\d{2}$/u.test(requested)) setDate(requested);
  }, []);

  // 日付を変えたら、前の日の一覧・通知・エラーは同じ描画で消す（別の日の「連携しました」を残さない）
  function changeDate(next) {
    if (next === date) return;
    setDate(next);
    setDay(null);
    setAppointments([]);
    setError("");
    setNotice(null);
    setLastRun(null);
    setOpen(new Set());
    // 会計の状態の絞り込みは日付を移っても保つ（前の日・次の日の未連携を続けて見る）
    setSelected(new Set());
    setFailures({});
    setSending(null);
  }

  useEffect(() => {
    api("/v1/eye/bootstrap")
      .then((payload) => {
        const facility = (payload.facilities || []).find((item) => item.status === "active") || payload.facilities?.[0];
        setFacilityName(facility?.legalName || facility?.displayName || "");
      })
      .catch(() => {});
  }, [api]);

  // 連絡票の印刷: 対象の人だけを描いてから印刷し、終わったら必ず元に戻す
  useEffect(() => {
    if (!printIds) return undefined;
    const reset = () => setPrintIds(null);
    window.addEventListener("afterprint", reset);
    const timer = setTimeout(() => {
      window.print();
      setTimeout(reset, 500);
    }, 50);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("afterprint", reset);
    };
  }, [printIds]);

  // data は文字列か、サーバーから受けたバイト列。バイト列は先頭の BOM（Excel が UTF-8 と判断する印）を保つためにそのまま使う
  function download(data, name) {
    const url = URL.createObjectURL(new Blob([data], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // 1 人分の連携（主な流れ）。受付が会計待なら API が会計済にする。
  async function send(row) {
    setBusy(true);
    setError("");
    setNotice(null);
    const name = row.patient?.displayName || "";
    const again = row.state === "changed";
    try {
      const payload = await api("/v1/eye/billing/send", {
        method: "POST",
        body: { date, encounterId: row.key, ...(row.appointment?.appointmentId ? { appointmentId: row.appointment.appointmentId } : {}) }
      });
      const file = payload.fileName || `eye-billing-${date}-${payload.handoff.handoffId.slice(-6)}.csv`;
      download(payload.csv, file);
      setLastRun({ csv: payload.csv, name: file });
      const reception = payload.appointmentMoved
        ? "受付を会計済にしました。"
        : payload.appointmentError
          ? `受付の状態は変えていません（${payload.appointmentError.message}）。`
          : "";
      setNotice({
        text: `${name}さんを${again ? "再連携" : "連携"}しました。${reception}${again ? "レセコン側の前回分を取り消してから取り込んでください。" : ""}`,
        file
      });
      setFailures(({ [row.key]: _removed, ...rest }) => rest);
      setSending(null);
      if (printAfterSend) setPreviewIds([row.key]);
      setOpen((current) => {
        const next = new Set(current);
        next.delete(row.key);
        return next;
      });
      await load();
    } catch (nextError) {
      setFailures((current) => ({ ...current, [row.key]: nextError.message }));
      setError(`${name}さんの連携に失敗しました: ${nextError.message}`);
      setSending(null);
    } finally {
      setBusy(false);
    }
  }

  // 選んだ人をまとめて連携（補助）。確認の窓のあとで呼ぶ。受付の状態は 1 人分の連携と同じく、会計待なら会計済にする。
  async function handoffSelected(encounterIds) {
    setBusy(true);
    setError("");
    setNotice(null);
    try {
      const payload = await api("/v1/eye/billing/handoffs", { method: "POST", body: { date, encounterIds } });
      const name = payload.fileName || `eye-billing-${date}-${payload.handoff.handoffId.slice(-6)}.csv`;
      download(payload.csv, name);
      setLastRun({ csv: payload.csv, name });
      const results = payload.appointments || [];
      const moved = results.filter((item) => item.appointmentMoved).length;
      const failed = results.filter((item) => item.appointmentError);
      setNotice({
        text: `${payload.handoff.encounters.length}人をまとめて連携しました。${moved ? `${moved}人の受付を会計済にしました。` : ""}${failed.length ? `${failed.length}人は受付の状態を変えていません（${failed[0].appointmentError.message}）。` : ""}`,
        file: name
      });
      setSelected(new Set());
      setConfirmBulk(false);
      await load();
    } catch (nextError) {
      setError(nextError.message);
      setConfirmBulk(false);
    } finally {
      setBusy(false);
    }
  }

  // 連携を取り消す（その人の最後の連携）。カルテは未連携に戻り、受付が会計済なら会計待に戻る。
  async function cancelHandoff(row) {
    setBusy(true);
    setError("");
    setNotice(null);
    const name = row.patient?.displayName || "";
    try {
      const payload = await api(`/v1/eye/billing/handoffs/${row.item.handoff.handoffId}/cancel`, {
        method: "POST",
        body: { date, encounterId: row.key, ...(row.appointment?.appointmentId ? { appointmentId: row.appointment.appointmentId } : {}) }
      });
      setNotice({ text: `${name}さんの連携を取り消しました。${payload.appointmentMoved ? "受付を会計待に戻しました。" : ""}レセコン側の取り込みも取り消してください。` });
      setLastRun(null);
      setCancelling(null);
      await load();
    } catch (nextError) {
      setError(`${name}さんの連携を取り消せませんでした: ${nextError.message}`);
      setCancelling(null);
    } finally {
      setBusy(false);
    }
  }

  // 患者番号が空で連携できない行: その場で患者情報を開いて番号を入れる
  async function openPatient(row) {
    setError("");
    try {
      const payload = await api(`/v1/eye/patients/${row.patientId}`);
      setEditingPatient(payload.patient);
    } catch (nextError) {
      setError(nextError.message);
    }
  }

  async function downloadAll() {
    setConfirmAll(false);
    setBusy(true);
    setError("");
    try {
      const response = await transfer(`v1/eye/billing/day.csv?date=${date}`);
      download(await response.arrayBuffer(), `eye-billing-${date}-all.csv`);
    } catch (nextError) {
      setError(nextError.message);
    } finally {
      setBusy(false);
    }
  }

  async function downloadRun(run) {
    setError("");
    try {
      const response = await transfer(`v1/eye/billing/handoffs/${run.handoffId}.csv`);
      download(await response.arrayBuffer(), run.fileName || `eye-billing-${run.date}-${run.handoffId.slice(-6)}.csv`);
    } catch (nextError) {
      setError(nextError.message);
    }
  }

  const toggle = (setter) => (id) => setter((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const toggleOpen = toggle(setOpen);
  const toggleSelected = toggle(setSelected);

  // 絞り込みを変えたら、見えなくなった人は選択から外す（見えない人をまとめて連携しない）
  function chooseTab(next) {
    setTab(next);
    const visible = new Set(selectableRows(billingRows(day, appointments), next).map((row) => row.key));
    setSelected((current) => new Set([...current].filter((id) => visible.has(id))));
  }

  const isToday = date === todayIso();
  const rows = billingRows(day, appointments);
  const counts = countByState(rows);
  const shown = tab ? rows.filter((row) => row.state === tab) : rows;
  const encounters = day?.encounters || [];
  const pendingRows = rows.filter((row) => row.state === "pending");
  // まとめて連携で選べるのは、今見えている未連携の行で、患者番号・数量が入っているもの
  const selectable = selectableRows(rows, tab);
  const selectedRows = selectable.filter((row) => selected.has(row.key));
  const allPendingSelected = selectable.length > 0 && selectedRows.length === selectable.length;
  const latestRun = day?.handoffs?.[0];
  const printTargets = printIds ? encounters.filter((item) => printIds.includes(item.encounterId)) : [];
  const previewTargets = previewIds ? encounters.filter((item) => previewIds.includes(item.encounterId)) : [];
  const closeMenu = (event) => event.currentTarget.closest("details")?.removeAttribute("open");

  function renderAction(row) {
    const name = row.patient?.displayName || "";
    if (row.state === "draft") {
      return <Link aria-label={`${name} のカルテを開く`} className="btn btn-ghost btn-sm" href={`/encounters/${row.key}`}>カルテ</Link>;
    }
    // 患者番号・数量が空のときは連携させず、直す場所へ案内する
    if (isBlocked(row) && row.state !== "handed_off") {
      const fix = row.item.blockers[0];
      return fix.fix === "patient"
        ? <button aria-label={`${name} の患者番号を入れる`} className="btn btn-ghost btn-sm" onClick={() => openPatient(row)} type="button">番号を入れる</button>
        : <Link aria-label={`${name} のカルテで数量を直す`} className="btn btn-ghost btn-sm" href={`/encounters/${row.key}`}>カルテで直す</Link>;
    }
    if (failures[row.key]) {
      return <button aria-label={`${name} の連携をやり直す`} className="btn btn-primary btn-sm" disabled={busy} onClick={() => setSending(row)} type="button">再試行</button>;
    }
    if (row.state === "pending") {
      return <button aria-label={`${name} を連携`} className="btn btn-primary btn-sm" disabled={busy} onClick={() => setSending(row)} type="button">連携</button>;
    }
    if (row.state === "changed") {
      return <button aria-label={`${name} を再連携`} className="btn btn-primary btn-sm" disabled={busy} onClick={() => setSending(row)} type="button">再連携</button>;
    }
    const run = day?.handoffs?.find((item) => item.handoffId === row.item.handoff?.handoffId);
    return (
      <details className="more-menu">
        <summary aria-label={`${name} のその他の操作`} className="btn btn-chip">…</summary>
        <div className="more-menu-list">
          <Link className="btn btn-ghost" href={`/encounters/${row.key}`}>カルテを開く</Link>
          <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); setPreviewIds([row.key]); }} type="button">この人の連絡票を印刷</button>
          {run?.hasSnapshot ? <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); downloadRun(run); }} type="button">CSV をもう一度保存</button> : null}
          <button className="btn btn-ghost bill-menu-danger" disabled={busy} onClick={(event) => { closeMenu(event); setCancelling(row); }} type="button">連携を取り消す…</button>
        </div>
      </details>
    );
  }

  function renderState(row) {
    if (failures[row.key]) return <span className="bill-state is-failed" title={failures[row.key]}>失敗</span>;
    if (row.state === "draft") return <span className="bill-state is-draft">{row.item.amending ? "修正中" : "未確定"}</span>;
    if (isBlocked(row) && row.state !== "handed_off") return <span className="bill-state is-failed" title={row.item.blockers.map((item) => item.message).join(" ")}>要修正</span>;
    if (row.state === "handed_off") return <span className="bill-state is-handed_off">連携済<span className="bill-state-time">{formatClock(row.item.handoff.at)}</span></span>;
    if (row.state === "changed") return <span className="bill-state is-changed">再計待</span>;
    return <span className="bill-state is-pending">未連携</span>;
  }

  function renderExtra(row) {
    const { item } = row;
    if (row.state === "draft") {
      return (
        <span className="bill-extra-text">
          {item.amending ? (
            <>
              {item.handoff?.state === "handed_off" ? (
                <span className="muted" title={`${formatClock(item.handoff.at)} 連携済 v${item.handoff.version} のあと修正中`}>{formatClock(item.handoff.at)} 連携済 v{item.handoff.version} のあと修正中</span>
              ) : <span>修正中</span>}
              {item.amendmentReason ? <span className="bill-reason" title={item.amendmentReason}>理由: {item.amendmentReason}</span> : null}
            </>
          ) : <span className="muted">診察中・確定待ち</span>}
        </span>
      );
    }
    if (isBlocked(row) && row.state !== "handed_off") {
      return <span className="bill-blocker" title={item.blockers.map((entry) => entry.message).join(" ")}>{item.blockers.map((entry) => entry.message).join(" ")}</span>;
    }
    if (row.state === "changed") {
      if (!item.handoff.previousItems) return <span className="bill-chip">前回の品目の記録なし</span>;
      const chips = diffChips(diffItems(item.handoff.previousItems, item.items));
      if (!chips.length) return <span className="muted">品目の違いなし</span>;
      return (
        <>
          {chips.slice(0, MAX_CHIPS).map((chip, index) => <span className={`bill-chip is-${chip.kind}`} key={index} title={chip.label}>{chip.label}</span>)}
          {chips.length > MAX_CHIPS ? <span className="bill-chip" title={chips.slice(MAX_CHIPS).map((chip) => chip.label).join(" ")}>ほか{chips.length - MAX_CHIPS}件</span> : null}
        </>
      );
    }
    return <span className={`bill-summary${item.items.length ? "" : " is-empty"}`}>{itemSummary(item.items) || "受診のみ"}</span>;
  }

  function renderRow(row) {
    const { item, patient, appointment } = row;
    const isOpen = open.has(row.key);
    const name = patient?.displayName || "";
    const age = ageOn(patient?.birthDate, item.encounterDate);
    const sex = patient?.sex && patient.sex !== "unknown" ? SEX_LABELS[patient.sex] : "";
    // 「再計待」は再計待のカルテの行にだけ出す（同じ日の 2 枚目には元の状態）
    const receptionStatus = receptionStatusOf(row);
    const reception = receptionStatus ? APPOINTMENT_STATUS_LABELS[receptionStatus] || "" : "";
    return (
      <li className={`bill-row-wrap${isOpen ? " is-open" : ""}`} data-state={failures[row.key] ? "failed" : row.state} key={row.key}>
        <div className={`bill-row is-${row.state}`}>
          {row.state !== "draft" ? (
            <button aria-expanded={isOpen} aria-label={`${name} の品目を${isOpen ? "閉じる" : "開く"}`} className="flow-row-open" onClick={() => toggleOpen(row.key)} type="button" />
          ) : null}
          {/* 行を押すと品目が開くことを示す印 */}
          {row.state !== "draft" ? <ChevronIcon className="bill-caret" dir={isOpen ? "down" : "right"} /> : null}
          <span className="bill-check">
            {row.state === "pending" && !isBlocked(row) && (tab === null || tab === "pending") ? (
              <label className="bill-check-hit">
                <input checked={selected.has(row.key)} onChange={() => toggleSelected(row.key)} type="checkbox" />
                <span className="sr-only">{name} をまとめて連携する対象にする</span>
              </label>
            ) : null}
          </span>
          <span className="bill-queue mono">
            {appointment?.queueNumber ? <strong>{appointment.queueNumber}</strong> : <span className="muted">—</span>}
            {appointment?.checkedInAt ? <span className="bill-queue-time">{formatClock(appointment.checkedInAt)}</span> : null}
          </span>
          <span className="bill-number mono">{patient?.primaryPatientNumber || "—"}</span>
          <span className="bill-name">
            <strong>{name}</strong>
            {patient?.displayNameKana ? <span className="flow-kana" title={patient.displayNameKana}>{patient.displayNameKana}</span> : null}
            {/* 同じ日の同じ患者の 2 枚目以降は、何枚目かとカルテを作った時刻で見分ける */}
            {item.sheet ? <span className="bill-sheet" title={`この日の${item.sheet.total}枚のうち${item.sheet.index}枚目`}>{item.sheet.index}枚目{item.createdAt ? ` ${formatClock(item.createdAt)}` : ""}</span> : null}
          </span>
          <span className="bill-meta" data-number={patient?.primaryPatientNumber ? `患者番号 ${patient.primaryPatientNumber}` : ""}>
            <span className="bill-age">{age !== null ? `${age}${sex}` : sex}</span>
            <span className="bill-visit">{item.visitType === "initial" ? <span className="flow-new">初</span> : null}{VISIT_TYPE_LABELS[item.visitType] || ""}</span>
          </span>
          <span className="bill-reception">{reception ? <span className={`bill-reception-tag status-${receptionStatus}`}>{reception}</span> : <span className="muted">受付なし</span>}</span>
          <span className="bill-final">
            {item.finalizedAt ? <>{formatClock(item.finalizedAt)}<span className="muted" title={item.finalizedBy?.displayName || undefined}> {item.finalizedBy?.displayName || ""}</span></> : <span className="muted">—</span>}
            {row.state === "changed" ? <span className="bill-version mono">v{item.handoff.version}→v{item.version}</span> : null}
            {/* 承認待ち・差し戻しでも送れる（止めない）。未承認であることだけ出す */}
            <UnapprovedTag approval={item.approval} />
          </span>
          <span className="bill-extra">{renderExtra(row)}</span>
          <span className="bill-state-cell">{renderState(row)}</span>
          <span className="bill-actions">{renderAction(row)}</span>
        </div>
        {isOpen && row.state !== "draft" ? renderDetail(row) : null}
      </li>
    );
  }

  function renderDetail(row) {
    const { item } = row;
    const diff = row.state === "changed" && item.handoff.previousItems ? diffItems(item.handoff.previousItems, item.items) : null;
    return (
      <div className="bill-detail">
        {item.diagnoses.length ? (
          <div className="bill-dx">
            <span className="bill-cat">病名</span>
            <span className="bill-dx-list">
              {item.diagnoses.map((dx, index) => <span key={index}>{diagnosisLabel(dx)}</span>)}
              <span className="muted small">（病名は CSV に入りません。レセコンで入力してください）</span>
            </span>
          </div>
        ) : null}
        {row.state === "changed" ? (
          <>
            <div className="bill-diff-head">
              <span>前回 v{item.handoff.version}（{formatDateTime(item.handoff.at)} {item.handoff.by?.displayName || ""} が連携）</span>
              <span>今回 v{item.version}（{item.finalizedAt ? `${formatDateTime(item.finalizedAt)} 確定` : ""}{item.finalizedBy?.displayName ? ` ${item.finalizedBy.displayName}` : ""}）{item.amendmentReason ? <> 修正理由: {item.amendmentReason}</> : null}</span>
            </div>
            {diff ? <DiffTable rows={diff} /> : (
              <>
                <p className="bill-note">前回の品目は記録されていません（この機能の導入前の連携）。今回の品目だけを示します。</p>
                <ItemGroups items={item.items} />
              </>
            )}
            <p className="bill-warning">連携する CSV はこの患者の全品目を含みます。レセコン側で前回分（v{item.handoff.version}）を取り消すか直してから取り込んでください。</p>
          </>
        ) : <ItemGroups items={item.items} />}
        {isBlocked(row) && row.state !== "handed_off" ? <p className="alert alert-warn" role="note">連携できません。{item.blockers.map((entry) => entry.message).join(" ")}</p> : null}
        {failures[row.key] ? <p className="alert alert-danger" role="alert">連携に失敗しました: {failures[row.key]}</p> : null}
        <div className="bill-detail-actions">
          <span className="muted small">カルテ v{item.version}{row.state === "handed_off" && item.handoff.at ? ` ・ ${formatDateTime(item.handoff.at)} ${item.handoff.by?.displayName || ""} が連携` : ""}</span>
          <Link className="btn btn-ghost btn-sm" href={`/encounters/${row.key}`}>カルテを開く</Link>
          <button className="btn btn-ghost btn-sm" onClick={() => setPreviewIds([row.key])} type="button">この人の連絡票を印刷</button>
        </div>
      </div>
    );
  }

  return (
    <main className={`eye-page billing-page${selectedRows.length ? " has-selbar" : ""}`}>
      <div className="no-print">
        <header className="page-head bill-head">
          <div className="bill-title">
            <h1>会計連携</h1>
            <details className="bill-help" data-popover>
              <summary aria-label="この画面について" className="btn btn-chip">?</summary>
              <p data-popover-panel>確定したカルテの「実施した検査・処置」「今回出した処方」「発行した文書」を、1 人ずつレセコンへ渡します（今はレセコンが取り込む CSV を保存します）。受付が会計待なら会計済にします。連携のあとでカルテを直すと「再計待」になるので、差分を見てからもう一度連携してください。点数の計算はレセコンで行います。</p>
            </details>
          </div>
          <div className="head-actions">
            <div className="date-nav">
              <button aria-label="前日" className="btn btn-ghost" onClick={() => changeDate(addDays(date, -1))} type="button">‹</button>
              <DateInput aria-label="日付" className="input input-date" onChange={(event) => changeDate(event.target.value || todayIso())} value={date} />
              <button aria-label="翌日" className="btn btn-ghost" onClick={() => changeDate(addDays(date, 1))} type="button">›</button>
              {!isToday ? <button className="btn btn-ghost" onClick={() => changeDate(todayIso())} type="button">今日</button> : null}
            </div>
            <details className="more-menu">
              <summary aria-label="会計連携のその他の操作" className="btn btn-ghost">…</summary>
              <div className="more-menu-list bill-menu">
                <button className="btn btn-ghost" disabled={!encounters.length} onClick={(event) => { closeMenu(event); setPreviewIds(encounters.map((item) => item.encounterId)); }} type="button">この日の全員の連絡票を印刷</button>
                <button className="btn btn-ghost" disabled={!pendingRows.length} onClick={(event) => { closeMenu(event); setTab("pending"); setSelected(new Set(selectableRows(rows, "pending").map((row) => row.key))); }} type="button">未連携の全員を選んでまとめて連携…</button>
                <button className="btn btn-ghost" disabled={busy || !encounters.length} onClick={(event) => { closeMenu(event); setConfirmAll(true); }} type="button">全件 CSV（確認用）…</button>
                <p className="bill-menu-note">全件 CSV は連携済みも含みます。レセコンへの取込には使わないでください。</p>
              </div>
            </details>
          </div>
        </header>
        {!isToday ? <p className="bill-date-note">{formatDate(date)} を表示しています（今日ではありません）。</p> : null}
        {error ? <p className="alert alert-danger" role="alert">{error}</p> : null}
        {notice ? (
          <p className="alert alert-ok bill-notice" role="status">
            {notice.text}
            {notice.file ? <span className="muted small"> CSV: {notice.file}</span> : null}
            {lastRun ? <button className="btn btn-ghost btn-sm" onClick={() => download(lastRun.csv, lastRun.name)} type="button">もう一度保存</button> : null}
            <button aria-label="通知を閉じる" className="btn btn-ghost btn-sm" onClick={() => setNotice(null)} type="button"><CloseIcon /></button>
          </p>
        ) : null}

        {!day ? <p className="loading">読み込み中…</p> : (
          <>
            <div className="bill-chips-row">
              <div aria-label="会計の状態で絞り込む" className="flow-chips" role="group">
                <button aria-pressed={tab === null} className="flow-chip flow-chip-all" onClick={() => chooseTab(null)} type="button">すべて<strong>{counts.all}</strong></button>
                {BILLING_TABS.map((item) => (
                  <button aria-pressed={tab === item.key} className={`flow-chip bill-tab-${item.key}`} key={item.key} onClick={() => chooseTab(tab === item.key ? null : item.key)} type="button">
                    {item.label}<strong>{counts[item.key]}</strong>
                  </button>
                ))}
              </div>
              <span className="muted small bill-last">
                連携先: レセコン（CSV 取込）{latestRun ? ` ・ 最終連携 ${formatClock(latestRun.createdAt)} ${latestRun.createdBy?.displayName || ""}` : ""}
              </span>
            </div>
            {counts.changed ? <p className="bill-rebill-note" role="note">再計待 {counts.changed}人: 連携のあとでカルテが修正されました。行を開いて差分を確かめ、［再連携］してください。</p> : null}

            {rows.length === 0 && tab ? (
              <p className="empty">この日の{BILLING_TABS.find((item) => item.key === tab)?.label || ""}は0件です。</p>
            ) : rows.length === 0 ? (
              <div className="empty-state">
                <p><strong>この日のカルテはありません。</strong></p>
                <p className="muted small">医師がカルテを確定すると、ここに 1 人ずつ並び、［連携］でレセコンへ渡せます。</p>
              </div>
            ) : (
              <section aria-label="会計連携の一覧" className="panel bill-list">
                <div className="bill-row bill-head-row">
                  <span className="bill-check">
                    {selectable.length ? (
                      <label className="bill-check-hit" title="未連携の全員を選ぶ">
                        <input aria-label="未連携の全員を選ぶ" checked={allPendingSelected} onChange={() => setSelected(new Set(allPendingSelected ? [] : selectable.map((row) => row.key)))} type="checkbox" />
                        {/* スマホでは見出しの列が消えるので、文字で何を選ぶかを示す */}
                        <span aria-hidden="true" className="bill-check-text">未連携をすべて選ぶ</span>
                      </label>
                    ) : null}
                  </span>
                  <span aria-hidden="true" className="bill-queue">受付</span>
                  <span aria-hidden="true" className="bill-number">患者番号</span>
                  <span aria-hidden="true" className="bill-name">氏名</span>
                  <span aria-hidden="true" className="bill-meta">年齢・初再</span>
                  <span aria-hidden="true" className="bill-reception">受付状態</span>
                  <span aria-hidden="true" className="bill-final">確定</span>
                  <span aria-hidden="true" className="bill-extra">品目・変更</span>
                  <span aria-hidden="true" className="bill-state-cell">会計</span>
                  <span aria-hidden="true" className="bill-actions">操作</span>
                </div>
                {shown.length ? <ul className="flow-rows bill-rows">{shown.map(renderRow)}</ul> : <p className="empty">この日の{BILLING_TABS.find((item) => item.key === tab)?.label || ""}は0件です。</p>}
              </section>
            )}

            {day.handoffs.length ? (
              <section className="panel bill-log">
                <h2>
                  <button aria-expanded={showLog} className="flow-group-toggle" onClick={() => setShowLog(!showLog)} type="button"><ChevronIcon dir={showLog ? "down" : "right"} />連携の記録</button>
                  <span className="count">{day.handoffs.length}回</span>
                </h2>
                {showLog ? (
                  <ul className="bill-log-list">
                    {day.handoffs.map((run) => (
                      <li key={run.handoffId}>
                        <span className="mono" title={`CSV の SHA-256: ${run.csvSha256}`}>{formatClock(run.createdAt)}</span>
                        <span>{run.createdBy?.displayName}</span>
                        <span className="bill-log-names">{run.encounters.map((entry) => entry.patient?.displayName || patientNameOf(day, entry.encounterId)).join("、")}（{run.encounters.length}人）</span>
                        {run.hasSnapshot ? <button className="btn btn-ghost btn-sm" onClick={() => downloadRun(run)} type="button">この回の CSV</button> : <span className="muted small">CSV の記録なし</span>}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}
          </>
        )}

        {selectedRows.length ? (
          <div className="bill-selbar" role="region" aria-label="選択した患者の操作">
            <span className="bill-selbar-count"><strong>{selectedRows.length}人</strong>を選択中<span className="muted">（{itemSummary(selectedRows.flatMap((row) => row.item.items)) || "受診のみ"}）</span></span>
            <button className="btn btn-ghost" onClick={() => setSelected(new Set())} type="button">選択を解除</button>
            <button className="btn btn-ghost" onClick={() => setPreviewIds(selectedRows.map((row) => row.key))} type="button">連絡票を印刷</button>
            <button className="btn btn-primary" disabled={busy} onClick={() => setConfirmBulk(true)} type="button">まとめて連携（CSV）</button>
          </div>
        ) : null}
      </div>

      {confirmBulk && selectedRows.length ? (
        <BulkDialog busy={busy} onCancel={() => setConfirmBulk(false)} onConfirm={() => handoffSelected(selectedRows.map((row) => row.key))} rows={selectedRows} />
      ) : null}

      {cancelling ? (
        <Modal backdropClassName="dialog-backdrop no-print" busy={busy} className="dialog" closeOnBackdrop={false} labelledBy="bill-cancel-heading" onClose={() => setCancelling(null)}>
          <h2 id="bill-cancel-heading">{cancelling.patient?.displayName}さんの連携を取り消しますか？</h2>
          <p>{formatClock(cancelling.item.handoff.at)} の連携（カルテ v{cancelling.item.handoff.version}）を取り消し、未連携に戻します。{receptionStatusOf(cancelling) === "done" ? "受付は会計待に戻します。" : ""}</p>
          <p className="bill-warning">レセコンに取り込んだ分は、レセコン側で取り消してください。連携の記録は残ります。</p>
          <div className="dialog-actions">
            <button autoFocus className="btn btn-ghost" disabled={busy} onClick={() => setCancelling(null)} type="button">やめる</button>
            <button className="btn btn-danger" disabled={busy} onClick={() => cancelHandoff(cancelling)} type="button">{busy ? "取り消し中…" : "連携を取り消す"}</button>
          </div>
        </Modal>
      ) : null}

      {editingPatient ? (
        <PatientRegisterDialog
          onCancel={() => setEditingPatient(null)}
          onUpdated={() => { setEditingPatient(null); load().catch((nextError) => setError(nextError.message)); }}
          patient={editingPatient}
        />
      ) : null}

      {sending ? <SendDialog busy={busy} onCancel={() => setSending(null)} onConfirm={() => send(sending)} onPrintChange={setPrintAfterSend} printAfter={printAfterSend} row={sending} /> : null}

      {previewTargets.length ? (
        <SlipPreview
          date={date}
          facilityName={facilityName}
          items={previewTargets}
          onClose={() => setPreviewIds(null)}
          onPrint={() => setPrintIds(previewTargets.map((item) => item.encounterId))}
          settings={printSettings}
        />
      ) : null}

      {confirmAll ? (
        <Modal backdropClassName="dialog-backdrop no-print" className="dialog" labelledBy="bill-all-heading" onClose={() => setConfirmAll(false)}>
          <h2 id="bill-all-heading">全件 CSV を保存しますか</h2>
          <p>{formatDate(date)} の確定済みカルテ {encounters.length}人分を、連携済みも含めて CSV にします。連携の状態は変わりません。</p>
          <p className="bill-warning">確認用です。レセコンへの取込には使わないでください（連携済みの患者が二重に登録されます）。</p>
          <div className="dialog-actions">
            <button autoFocus className="btn btn-ghost" onClick={() => setConfirmAll(false)} type="button">やめる</button>
            <button className="btn btn-primary" disabled={busy} onClick={downloadAll} type="button">確認用に保存する</button>
          </div>
        </Modal>
      ) : null}

      {printTargets.length ? (
        <div className="print-only bill-slips">
          {/* 連絡票は A4 縦。印刷するときだけ用紙と余白を決める（ほかの画面の印刷には効かせない） */}
          <style>{"@page { size: A4 portrait; margin: 12mm 12mm 14mm; }"}</style>
          {printTargets.map((item) => <Slip date={date} facilityName={facilityName} item={item} key={item.encounterId} settings={printSettings} />)}
        </div>
      ) : null}
    </main>
  );
}

// 連携の確認（デジカルの「送信しますか？」にあたる 2 択）。誰の・何を渡すかと、受付がどうなるかを見せる。
function SendDialog({ row, busy, onCancel, onConfirm, printAfter = false, onPrintChange }) {
  const { item, patient, appointment } = row;
  const again = row.state === "changed";
  const chips = again && item.handoff.previousItems ? diffChips(diffItems(item.handoff.previousItems, item.items)) : null;
  const toDone = appointment?.status === "checkout";
  // 受付の状態は変えない。再計待は「会計済で、連携のあとに直した」印なので、再連携すると会計済の表示に戻る
  const keepDone = appointment?.status === "done";
  return (
    <Modal aria-describedby="bill-send-who" backdropClassName="dialog-backdrop no-print" busy={busy} className="dialog bill-send-dialog" closeOnBackdrop={false} labelledBy="bill-send-heading" onClose={onCancel}>
      <h2 id="bill-send-heading">{again ? "会計情報をもう一度レセコンへ渡しますか？" : "会計情報をレセコンへ渡しますか？"}</h2>
      <p className="bill-send-who" id="bill-send-who">
        <strong>{patient?.displayName}</strong>
        <span className="mono">{patient?.primaryPatientNumber || ""}</span>
        <span>{VISIT_TYPE_LABELS[item.visitType] || ""}</span>
        <span className="muted">カルテ v{item.version}</span>
        <UnapprovedTag approval={item.approval} />
      </p>
      {/* デジカルの会計画面の 1 行目（診療日・医師）に合わせる */}
      <p className="bill-send-visit">
        <span>診療日 {formatDateJa(item.encounterDate)}</span>
        {item.finalizedBy?.displayName ? <span>確定 {item.finalizedBy.displayName}</span> : null}
      </p>
      <div className="bill-send-items">
        <ItemGroups items={item.items} />
      </div>
      {again ? (
        <p className="bill-warning">
          前回（v{item.handoff.version}）からの変更: {chips ? (chips.length ? chips.map((chip) => chip.label).join(" ") : "品目の違いなし") : "前回の品目の記録なし"}。
          レセコン側で前回分を取り消してから取り込んでください。
        </p>
      ) : null}
      <p className="muted small">
        レセコンが取り込む CSV を保存します。
        {toDone ? "受付を「会計済」にします。" : keepDone && again ? "受付は「会計済」のままです（「再計待」の印は消えます）。" : appointment ? `受付の状態（${APPOINTMENT_STATUS_LABELS[appointment.status] || ""}）は変えません。` : "この日の受付はありません。"}
      </p>
      {/* デジカルの会計画面の帳票のチェック（領収書・明細書…）にあたる。ハルナスの紙は会計連絡票だけ */}
      {onPrintChange ? (
        <label className="field-check bill-send-print">
          <input checked={printAfter} onChange={(event) => onPrintChange(event.target.checked)} type="checkbox" />
          連携したあとに会計連絡票を印刷する
        </label>
      ) : null}
      <div className="dialog-actions">
        <button className="btn btn-ghost" disabled={busy} onClick={onCancel} type="button">やめる</button>
        <button autoFocus className="btn btn-primary" disabled={busy} onClick={onConfirm} type="button">{busy ? "連携中…" : again ? "再連携する" : "連携する"}</button>
      </div>
    </Modal>
  );
}

// まとめて連携の確認。人数・誰か・品目の数と、受付がどうなるかを見せる（1 人分の連携と同じ扱い）。
function BulkDialog({ rows, busy, onCancel, onConfirm }) {
  const toDone = rows.filter((row) => row.appointment?.status === "checkout").length;
  return (
    <Modal aria-describedby="bill-bulk-summary" backdropClassName="dialog-backdrop no-print" busy={busy} className="dialog bill-send-dialog" closeOnBackdrop={false} labelledBy="bill-bulk-heading" onClose={onCancel}>
      <h2 id="bill-bulk-heading">{rows.length}人分の会計情報をまとめてレセコンへ渡しますか？</h2>
      <p className="muted small" id="bill-bulk-summary">品目 {itemSummary(rows.flatMap((row) => row.item.items)) || "なし（受診のみ）"}</p>
      <ul className="bill-bulk-list">
        {rows.map((row) => (
          <li key={row.key}>
            <span className="mono">{row.appointment?.queueNumber || "—"}</span>
            <strong>{row.patient?.displayName}</strong>
            <span className="mono">{row.patient?.primaryPatientNumber || ""}</span>
            <span className="muted">{itemSummary(row.item.items) || "受診のみ"}</span>
          </li>
        ))}
      </ul>
      <p className="muted small">レセコンが取り込む CSV を 1 つ保存します。{toDone ? `会計待の受付（${toDone}人）は「会計済」にします。` : "受付の状態は変わりません（会計待の受付がありません）。"}</p>
      <div className="dialog-actions">
        <button className="btn btn-ghost" disabled={busy} onClick={onCancel} type="button">やめる</button>
        <button autoFocus className="btn btn-primary" disabled={busy} onClick={onConfirm} type="button">{busy ? "連携中…" : `${rows.length}人を連携する`}</button>
      </div>
    </Modal>
  );
}

function DiffTable({ rows }) {
  return (
    <div className="bill-diff" role="table" aria-label="前回連携との差分">
      <div className="bill-diff-row bill-diff-labels" role="row">
        <span role="columnheader">前回</span><span role="columnheader">今回</span><span role="columnheader">変更</span>
      </div>
      {rows.map((row, index) => (
        <div className={`bill-diff-row is-${row.kind}`} key={index} role="row">
          <span data-label="前回" role="cell">{row.previous ? <ItemLine item={row.previous} marks={row.kind === "changed" ? changedFields(row.previous, row.current) : null} withCategory /> : null}</span>
          <span data-label="今回" role="cell">{row.current ? <ItemLine item={row.current} marks={row.kind === "changed" ? changedFields(row.previous, row.current) : null} withCategory /> : null}</span>
          <span className="bill-diff-kind" role="cell">{{ same: "変更なし", changed: "変更", added: "追加", removed: "削除" }[row.kind]}</span>
        </div>
      ))}
      {rows.length === 0 ? <p className="muted small">前回も今回も品目はありません（受診のみ）。</p> : null}
    </div>
  );
}

// 会計連絡票（1人1枚）
function Slip({ item, date, facilityName, settings = null }) {
  const patient = item.patient || {};
  const age = ageOn(patient.birthDate, item.encounterDate);
  const chips = item.handoff.state === "changed" && item.handoff.previousItems ? diffChips(diffItems(item.handoff.previousItems, item.items)) : null;
  return (
    <article className="bill-slip">
      <header className="bill-slip-head">
        <div>
          <h2>会計連絡票</h2>
          {facilityName ? <p>{facilityName}</p> : null}
        </div>
        <div className="bill-slip-meta">
          <p>{formatDateJa(date)}</p>
          <p>{item.finalizedAt ? `確定 ${formatClock(item.finalizedAt)}` : ""}{item.finalizedBy?.displayName ? ` ${item.finalizedBy.displayName}` : ""}</p>
        </div>
      </header>
      <section className="bill-slip-patient">
        <p><span className="bill-slip-label">患者番号</span> <strong className="mono">{patient.primaryPatientNumber || "—"}</strong> <span>{patient.displayNameKana}</span></p>
        <p><strong className="bill-slip-name">{patient.displayName}</strong> {age !== null ? `${age}歳` : ""} {patient.sex && patient.sex !== "unknown" ? SEX_LABELS[patient.sex] : ""} {VISIT_TYPE_LABELS[item.visitType] || ""} ・ カルテ v{item.version}</p>
      </section>
      <section className="bill-slip-body">
        {settings?.billingSlipDiagnoses === false ? null : <div className="bill-slip-line"><span className="bill-slip-label">病名</span><span>{item.diagnoses.length ? item.diagnoses.map(diagnosisLabel).join("、") : "なし"}</span></div>}
        {item.items.length ? groupByCategory(item.items).map((group) => (
          <div className="bill-slip-line" key={group.category}>
            <span className="bill-slip-label">{group.category}</span>
            <span>{group.items.map((row, index) => <span className="bill-slip-item" key={index}><ItemLine item={row} /></span>)}</span>
          </div>
        )) : <div className="bill-slip-line"><span className="bill-slip-label">品目</span><span>なし（受診のみ）</span></div>}
      </section>
      <footer className="bill-slip-foot">
        {item.handoff.state === "changed" ? (
          <p><strong>前回連携（v{item.handoff.version}）からの変更:</strong> {chips ? (chips.length ? chips.map((chip) => chip.label).join(" ") : "品目の違いなし") : "前回の品目の記録なし"}</p>
        ) : null}
        <p>点数はレセコンで計算します。</p>
        {settings?.footerNote ? <p className="bill-slip-note">{settings.footerNote}</p> : null}
      </footer>
    </article>
  );
}

// 会計連絡票の印刷プレビュー（デジカルの帳票の PDF 表示に合わせる: 上に帳票名・枚数・［印刷］、下に紙面を並べる）
function SlipPreview({ items, date, facilityName, settings, onPrint, onClose }) {
  return (
    <Modal backdropClassName="dialog-backdrop bill-preview-backdrop no-print" className="bill-preview" labelledBy="bill-preview-heading" onClose={onClose}>
      <header className="bill-preview-bar">
        <h2 id="bill-preview-heading">会計連絡票</h2>
        <span className="bill-preview-count">{items.length}枚 ・ A4 縦</span>
        <button autoFocus className="btn btn-primary" onClick={onPrint} type="button">印刷</button>
        <button className="btn btn-ghost bill-preview-close" onClick={onClose} type="button">閉じる</button>
      </header>
      <div className="bill-preview-pages">
        {items.map((item, index) => (
          <div className="bill-preview-sheet" key={item.encounterId}>
            <Slip date={date} facilityName={facilityName} item={item} settings={settings} />
            <span aria-hidden="true" className="bill-preview-page">{index + 1} / {items.length}</span>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function ItemGroups({ items }) {
  if (!items.length) return <p className="bill-note">実施した検査・処置、処方、文書はありません（受診のみ）。</p>;
  return (
    <dl className="bill-items">
      {groupByCategory(items).map((group) => (
        <Fragment key={group.category}>
          <dt className="bill-cat">{group.category}</dt>
          <dd>
            <ul>{group.items.map((row, index) => <li key={index}><ItemLine item={row} /></li>)}</ul>
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

// marks: 差分の「変更」の行で、前回と違う項目（その値だけを強調する）
function ItemLine({ item, withCategory = false, marks = null }) {
  const quantity = item.quantity !== null && item.quantity !== undefined && item.quantity !== "" ? `${item.quantity}${item.unit || ""}` : "";
  const parts = [
    { keys: ["quantity", "unit"], text: quantity },
    { keys: ["days"], text: item.days ? `${item.days}${item.category === "注射" ? "回" : "日"}` : "" },
    { keys: ["route"], text: item.route },
    { keys: ["usage"], text: item.usage },
    { keys: ["note"], text: item.note }
  ].filter((part) => part.text);
  const marked = (part) => Boolean(marks?.some((key) => part.keys.includes(key)));
  // 処方・注射の薬剤名は表示だけ半角にそろえる
  const chars = Array.from(itemDisplayName(item));
  const nameHead = chars.slice(0, -1).join("");
  const nameTail = chars.slice(-1).join("");
  return (
    <span className="bill-item">
      {withCategory ? <span className="bill-item-cat">{item.category}</span> : null}
      <span className="bill-item-name">
        {nameHead}
        {/* 名前の最後の 1 字と眼を改行しない 1 かたまりにする（眼だけが次の行に回らないように） */}
        <span className="bill-item-tail">{nameTail}{EYE[item.eye] ? <span className={`bill-eye eye-${item.eye}`}>{EYE[item.eye]}</span> : null}</span>
      </span>
      {parts.length ? (
        <span className="bill-item-detail">
          {parts.map((part, index) => (
            <Fragment key={index}>
              {index ? " " : null}
              {marked(part) ? <mark className="bill-diff-mark">{part.text}</mark> : part.text}
            </Fragment>
          ))}
        </span>
      ) : null}

    </span>
  );
}

function diagnosisLabel(dx) {
  const status = dx.suspected ? "（疑い）" : DIAGNOSIS_STATUS_LABELS[dx.status] ? `（${DIAGNOSIS_STATUS_LABELS[dx.status]}）` : "";
  return `${EYE[dx.eye] ? `${EYE[dx.eye]} ` : ""}${dx.name}${status}`;
}

function patientNameOf(day, encounterId) {
  const found = day.encounters.find((item) => item.encounterId === encounterId);
  if (found) return found.patient?.displayName || "";
  return day.drafts.find((item) => item.encounterId === encounterId)?.patientSnapshot?.displayName || "—";
}

function formatClock(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Tokyo" });
}

function formatDateTime(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function formatDateJa(iso) {
  const weekday = ["日", "月", "火", "水", "木", "金", "土"][new Date(`${iso}T00:00:00Z`).getUTCDay()];
  return `${formatDate(iso)}（${weekday}）`;
}
