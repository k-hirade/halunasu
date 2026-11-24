"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEyeApi } from "./eye-api";
import { SectionHead } from "./settings-master";
import { formatDate, formatDateTime, todayIso } from "../lib/format";
import {
  billingBacklogView, csvText, dailyReportRows, doctorLabel, doctorReportRows, formatMinutes, formatRate, monthlyReportRows, monthRange, rangeDays,
  reportRangeFromSearch, reportRangeUrl, reportViewState, visitReportRows, REPORT_WEEKDAYS
} from "../lib/admin";
import { DateInput, useDateErrors } from "./date-input";

const MAX_DAYS = 366;
// 最後の集計の結果（受付・会計連携へ移って戻ったときに出し直す）。氏名を含むので端末に保存せず、開いている間のメモリだけに置く。
let lastReport = null;

function downloadCsv(rows, name) {
  const url = URL.createObjectURL(new Blob([csvText(rows)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 経営データ集計（デジカル p.192 の形: 期間 〜 期間 ・ メモを含めるか ・［集計する］→ 下に集計の記録とダウンロード）。
// 金額はレセコンで扱うので、ここは予約・受付の件数（日別・月別）と受診の一覧、運営の数字（待ち時間・医師別・会計連携の残りなど）。
// 日別の行を押すとその日の受付、未送信の件数を押すと会計連携を開く。期間は URL（?from=&to=）に残し、戻ったときに元に戻す。
export function ReportSection() {
  const api = useEyeApi();
  const router = useRouter();
  const today = todayIso();
  const [range, setRange] = useState(() => monthRange(today));
  const [includeMemo, setIncludeMemo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null); // { report, generatedAt, includeMemo }
  const [history, setHistory] = useState(null);
  const [doctors, setDoctors] = useState({});
  const busyRef = useRef(false);
  const dates = useDateErrors();
  const days = rangeDays(range.from, range.to);
  const rangeError = !range.from || !range.to ? "期間を入れてください。" : range.to < range.from ? "終わりの日は始まりの日以降にしてください。" : days > MAX_DAYS ? `期間は${MAX_DAYS}日までです。` : "";

  function loadHistory() {
    api("/v1/eye/audit-logs?category=export&limit=200")
      .then((payload) => setHistory((payload.auditLogs || []).filter((item) => item.eventType === "eye.report_exported").slice(0, 10).map((item) => ({ ...item, by: payload.actors?.[item.actorMemberId]?.displayName || item.actorLoginId }))))
      .catch(() => setHistory([]));
  }

  useEffect(() => {
    loadHistory();
    api("/v1/eye/doctors").then((payload) => setDoctors(Object.fromEntries((payload.doctors || []).map((item) => [item.memberId, item.printName || item.displayName])))).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  // 戻ってきたとき: URL の期間を入れ、同じ期間の結果がメモリにあれば出し直す（もう一度集計はしない）
  useEffect(() => {
    const restored = reportRangeFromSearch(window.location.search);
    if (!restored) return;
    setRange(restored);
    if (lastReport && lastReport.range.from === restored.from && lastReport.range.to === restored.to) {
      setIncludeMemo(lastReport.result.includeMemo);
      setResult(lastReport.result);
    }
  }, []);

  function rememberRange(nextRange) {
    try {
      window.history.replaceState(window.history.state, "", reportRangeUrl(window.location, nextRange));
    } catch {
      // URL に残せなくても集計はできる
    }
  }

  async function run(nextRange = range, memo = includeMemo) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const params = new URLSearchParams({ from: nextRange.from, to: nextRange.to, ...(memo ? { includeMemo: "1" } : {}) });
      const payload = await api(`/v1/eye/reports/visits?${params}`);
      const next = { ...payload, includeMemo: memo };
      setResult(next);
      lastReport = { range: { from: nextRange.from, to: nextRange.to }, result: next };
      rememberRange(nextRange);
      loadHistory();
    } catch (nextError) {
      // 取得できなかったときは前の結果を出したままにしない（別の期間の数字と取り違えないよう）
      setResult(null);
      lastReport = null;
      setError(nextError.status === 404 ? "この環境の API はまだ集計に対応していません。" : `集計を取得できませんでした。${nextError.message || ""}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const report = result?.report;
  const metrics = report?.metrics || null; // 古い API の応答には無い
  const viewState = reportViewState({ result, error, busy: busy && !report });
  const billing = billingBacklogView(report);
  const activeDays = (report?.days || []).filter((day) => day.booked || day.arrived || day.cancelled || day.absent || day.unsent);
  const stamp = report ? `${report.range.from.replaceAll("-", "")}-${report.range.to.replaceAll("-", "")}` : "";

  // 日別の行から、その日の受付へ。戻ったときのために、表示中の結果の期間を URL に残してから移る
  function openDay(date) {
    rememberRange(report.range);
    router.push(`/reception?date=${date}`);
  }
  return (
    <section aria-label="経営データ集計" className="settings-section admin-section">
      <SectionHead title="経営データ集計">期間を決めて、予約・受付の件数と運営の数字（待ち時間・医師別・会計連携の未送信など）を出します。CSV にもできます。点数・金額はレセコンで集計してください。</SectionHead>
      <form className="panel report-form" onSubmit={(event) => { event.preventDefault(); if (!rangeError && !dates.any) run(); }}>
        <span className="report-label">集計の期間</span>
        <span className="report-range">
          <DateInput aria-label="集計の開始日" className="input input-date" max={today} onChange={(event) => setRange({ ...range, from: event.target.value })} onInvalidChange={dates.track("from")} value={range.from} />
          <span aria-hidden="true">〜</span>
          <DateInput aria-label="集計の終了日" className="input input-date" max={today} onChange={(event) => setRange({ ...range, to: event.target.value })} onInvalidChange={dates.track("to")} value={range.to} />
        </span>
        <label className="field-check"><input checked={includeMemo} onChange={(event) => setIncludeMemo(event.target.checked)} type="checkbox" />受付メモを含める</label>
        <button aria-busy={busy} className="btn btn-primary" disabled={busy || Boolean(rangeError) || dates.any} type="submit">{busy ? "集計中…" : "集計する"}</button>
        <small className={rangeError ? "report-hint is-error" : "report-hint muted"}>{rangeError || `最大${MAX_DAYS}日まで（いま ${days}日）。個人情報を含む一覧は院内で決めた場所に保管してください。`}</small>
      </form>
      {error ? <p className="alert alert-danger" role="alert">{error}</p> : null}
      {viewState === "idle" ? <p className="panel report-result report-idle muted" role="status">未集計です。期間を決めて［集計する］を押してください。</p> : null}

      {report ? (
        <div className="panel report-result" role="region" aria-label="集計の結果">
          <div className="report-result-head">
            <h3>{formatDate(report.range.from)} 〜 {formatDate(report.range.to)}<span className="muted small">（{formatDateTime(result.generatedAt)} 集計）</span></h3>
            <div className="report-downloads">
              <button className="btn btn-ghost btn-sm" onClick={() => downloadCsv(dailyReportRows(report), `eye-daily-${stamp}.csv`)} type="button">日別 CSV</button>
              <button className="btn btn-ghost btn-sm" onClick={() => downloadCsv(monthlyReportRows(report), `eye-monthly-${stamp}.csv`)} type="button">月別 CSV</button>
              {metrics ? <button className="btn btn-ghost btn-sm" onClick={() => downloadCsv(doctorReportRows(report, { doctors }), `eye-doctors-${stamp}.csv`)} type="button">医師別 CSV</button> : null}
              <button className="btn btn-primary btn-sm" onClick={() => downloadCsv(visitReportRows(report, { doctors, includeMemo: result.includeMemo }), `eye-visits-${stamp}.csv`)} type="button">受診一覧 CSV（{report.visits.length}件）</button>
            </div>
          </div>
          {viewState === "empty" ? <p className="report-empty" role="status">この期間の予約・受付は0件です。</p> : null}
          <dl className="report-totals">
            {[["来院", report.totals.arrived], ["初診", report.totals.initial], ["再診ほか", report.totals.revisit], ["予約なし来院", report.totals.walkIn], ["予約", report.totals.booked], ["取消", report.totals.cancelled], ["不在", report.totals.absent]].map(([label, value]) => (
              <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
          {metrics ? (
            <>
              <h4 className="report-subhead">運営の数字</h4>
              <dl className="report-totals report-metrics">
                <div><dt>実患者数</dt><dd>{metrics.uniquePatients}<small>人</small></dd><p className="report-note">同じ人の複数回の来院は1人</p></div>
                <div><dt>予約来院率</dt><dd>{formatRate(metrics.bookedArrived, metrics.booked)}</dd><p className="report-note">予約{metrics.booked}件のうち来院{metrics.bookedArrived}件</p></div>
                <div><dt>取消の率</dt><dd>{formatRate(metrics.cancelled, metrics.booked)}</dd><p className="report-note">{metrics.cancelled}件</p></div>
                <div><dt>不在の率</dt><dd>{formatRate(metrics.absent, metrics.booked)}</dd><p className="report-note">{metrics.absent}件</p></div>
                <div><dt>待ち時間（中央値）</dt><dd>{formatMinutes(metrics.wait.medianMinutes)}</dd><p className="report-note">受付→診察開始 {metrics.wait.count}件{metrics.wait.excluded ? `（時刻の記録がない${metrics.wait.excluded}件は除外）` : ""}</p></div>
                <div className={billing.state === "error" ? "is-error" : billing.state === "some" ? "is-warn" : ""}>
                  <dt>会計連携の未送信</dt>
                  <dd>{billing.state === "some" ? <Link href={`/billing?date=${billing.first}`} onClick={() => rememberRange(report.range)}>{billing.text}</Link> : billing.text}</dd>
                  <p className="report-note">{billing.state === "error" ? "会計連携の記録を読めませんでした" : billing.state === "some" ? `うち連携できない${billing.blocked}件・修正後の再連携${billing.changed}件` : "確定済みのカルテはすべて連携済み"}</p>
                </div>
              </dl>
              {billing.state === "some" ? (
                <p className="report-unsent-days">
                  <span className="muted">未送信のある日：</span>
                  {billing.dates.map((row) => (
                    <Link href={`/billing?date=${row.date}`} key={row.date} onClick={() => rememberRange(report.range)}>{formatDate(row.date)}（{row.unsent}件{row.blocked ? `・連携できない${row.blocked}` : ""}）</Link>
                  ))}
                </p>
              ) : null}

              <h4 className="report-subhead">日別<span className="muted small">（行を押すとその日の受付を開きます。予約・受付のない日は省いています）</span></h4>
              {activeDays.length ? (
                <div className="admin-table-wrap">
                  <table className="data-table admin-table report-table report-days">
                    <thead><tr><th scope="col">日付</th><th scope="col">予約</th><th scope="col">来院</th><th scope="col">初診</th><th scope="col">再診ほか</th><th scope="col">予約なし</th><th scope="col">取消</th><th scope="col">不在</th><th scope="col">待ち時間</th><th scope="col">未送信</th></tr></thead>
                    <tbody>
                      {activeDays.map((day) => (
                        <tr className="is-link" key={day.date} onClick={(event) => { if (!event.target.closest("a")) openDay(day.date); }}>
                          <td><Link href={`/reception?date=${day.date}`} onClick={() => rememberRange(report.range)}>{formatDate(day.date)}（{REPORT_WEEKDAYS[day.weekday]}）</Link></td>
                          <td className="num">{day.booked}</td><td className="num">{day.arrived}</td><td className="num">{day.initial}</td><td className="num">{day.revisit}</td><td className="num">{day.walkIn}</td><td className="num">{day.cancelled}</td><td className="num">{day.absent}</td>
                          <td className="num">{formatMinutes(day.waitMedianMinutes)}</td>
                          <td className="num">{day.unsent === null || day.unsent === undefined ? "—" : day.unsent ? <Link href={`/billing?date=${day.date}`} onClick={() => rememberRange(report.range)}>{day.unsent}件</Link> : "0"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <p className="empty master-empty">この期間の予約・受付は0件です。</p>}

              <div className="report-breakdowns">
                <div>
                  <h4 className="report-subhead">曜日別の来院</h4>
                  <div className="admin-table-wrap">
                    <table className="data-table admin-table report-table report-strip">
                      <thead><tr>{metrics.weekdays.map((item) => <th key={item.weekday} scope="col">{item.label}</th>)}</tr></thead>
                      <tbody><tr>{metrics.weekdays.map((item) => <td className="num" key={item.weekday}>{item.arrived}</td>)}</tr></tbody>
                    </table>
                  </div>
                </div>
                <div>
                  <h4 className="report-subhead">時間帯別の来院<span className="muted small">（受付時刻）</span></h4>
                  {metrics.hours.length ? (
                    <div className="admin-table-wrap">
                      <table className="data-table admin-table report-table report-strip">
                        <thead><tr>{metrics.hours.map((item) => <th key={item.hour} scope="col">{item.hour}時</th>)}</tr></thead>
                        <tbody><tr>{metrics.hours.map((item) => <td className="num" key={item.hour}>{item.arrived}</td>)}</tr></tbody>
                      </table>
                    </div>
                  ) : <p className="empty master-empty">受付時刻のある来院は0件です。</p>}
                  {metrics.unknownHour ? <p className="report-note">受付時刻の記録がない{metrics.unknownHour}件は含めていません。</p> : null}
                </div>
              </div>

              <h4 className="report-subhead">医師別の来院<span className="muted small">（受付の担当医）</span></h4>
              {metrics.doctors.length ? (
                <div className="admin-table-wrap">
                  <table className="data-table admin-table report-table">
                    <thead><tr><th scope="col">医師</th><th scope="col">来院</th><th scope="col">初診</th><th scope="col">再診ほか</th><th scope="col">待ち時間（中央値）</th></tr></thead>
                    <tbody>
                      {metrics.doctors.map((row) => (
                        <tr key={row.doctorMemberId || "none"}><td>{doctorLabel(row.doctorMemberId, doctors)}</td><td className="num">{row.arrived}</td><td className="num">{row.initial}</td><td className="num">{row.revisit}</td><td className="num">{formatMinutes(row.waitMedianMinutes)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <p className="empty master-empty">来院は0件です。</p>}
            </>
          ) : null}
          <h4 className="report-subhead">月別受付回数</h4>
          <div className="admin-table-wrap">
            <table className="data-table admin-table report-table">
              <thead><tr><th scope="col">月</th><th scope="col">来院</th><th scope="col">初診</th><th scope="col">再診ほか</th><th scope="col">取消</th><th scope="col">不在</th><th scope="col">来院のあった日</th>{metrics ? <><th scope="col">実患者数</th><th scope="col">予約来院率</th><th scope="col">待ち時間</th></> : null}</tr></thead>
              <tbody>
                {report.months.map((month) => (
                  <tr key={month.month}><td>{month.month.replace("-", "年")}月</td><td className="num">{month.arrived}</td><td className="num">{month.initial}</td><td className="num">{month.revisit}</td><td className="num">{month.cancelled}</td><td className="num">{month.absent}</td><td className="num">{month.openDays}日</td>{metrics ? <><td className="num">{month.uniquePatients}</td><td className="num">{formatRate(month.bookedArrived, month.booked)}</td><td className="num">{formatMinutes(month.waitMedianMinutes)}</td></> : null}</tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      <div className="panel report-history">
        <h3>集計の記録</h3>
        {history === null ? <p className="loading">読み込み中…</p> : history.length ? (
          <div className="admin-table-wrap">
            <table className="data-table admin-table">
              <thead><tr><th scope="col">期間（から）</th><th scope="col">期間（まで）</th><th scope="col">集計した日時</th><th scope="col">担当</th><th scope="col">件数</th><th aria-label="操作" scope="col" /></tr></thead>
              <tbody>
                {history.map((item) => (
                  <tr key={item.auditLogId}>
                    <td>{formatDate(item.safePayload?.from)}</td>
                    <td>{formatDate(item.safePayload?.to)}</td>
                    <td>{formatDateTime(item.createdAt)}</td>
                    <td>{item.by}</td>
                    <td className="num">{item.safePayload?.visitCount ?? ""}{item.safePayload?.includeMemo ? <span className="muted small">（メモあり）</span> : null}</td>
                    <td className="admin-edit">
                      <button className="btn btn-ghost btn-sm" disabled={busy || !item.safePayload?.from} onClick={() => { const next = { from: item.safePayload.from, to: item.safePayload.to }; setRange(next); setIncludeMemo(Boolean(item.safePayload.includeMemo)); run(next, Boolean(item.safePayload.includeMemo)); }} type="button">もう一度集計</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="empty master-empty">まだ集計していません。</p>}
      </div>
    </section>
  );
}
