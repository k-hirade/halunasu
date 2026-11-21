"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { LoadErrorPage } from "./load-error";
import {
  COVER_DIRECTION_LABELS,
  COVER_KIND_LABELS,
  IOL_CL_LABELS,
  NINE_GAZE_DIRECTION_LABELS,
  TEST_DISTANCE_LABELS,
  WORTH_PATTERN_LABELS
} from "@halunasu/eye-contracts";
import { SaveIndicator } from "./encounter-dialogs";
import { DilationFlags, Orders } from "./encounter-sections";
import { ClockField, FieldErrorContext, VaDatalist } from "./exam-inputs";
import { copyDeviceValues, DevicePanels, EXAM_TABS, ExamTabBody, FieldScope, tabHasValues, useScrollEdge, writeValue } from "./exam-regdata";
import { showFlash } from "./flash-toast";
import { ConfirmBox, Modal } from "./modal";
import { PatientBanner } from "./patient-banner";
import { useEncounterDraft } from "./use-encounter-draft";
import { withImportedDevice } from "../lib/device-import";
import { useMeasuredHeight } from "./use-measured-height";
import { useMediaQuery } from "./use-media-query";
import { ensureEncounterFor, nextExamPatient } from "../lib/consult-flow";
import {
  collectDeviceReadings,
  examDayLabel,
  eyeRecordValues,
  eyesWithValues,
  hasAnyValue,
  hasExamValues,
  isoFromClock,
  nowClock,
  plannedExamOrders,
  recordClock,
  recordHasEyeValues,
  recordLabel,
  sameValues,
  sortRecords
} from "../lib/exam-record";
import { EYE_LABELS, EYE_SHORT, formatDate, IOP_METHOD_LABELS, todayIso, VA_CORRECTION_TYPE_LABELS } from "../lib/format";
import { PlusIcon } from "./chart-icons";

const SIDES = ["od", "os"];
const HANDOFF_CHIPS = ["眼鏡持参なし", "CL装用中", "固視不良", "測定困難", "再検希望"];
// 検査員がこの画面から「診察待ち」に進めてよい受付の状態。
const FINISHABLE = new Set(["in_exam", "checked_in"]);
const LEAVE_CONFIRM = "登録していない入力があります。破棄して移動しますか？";
const SWITCH_CONFIRM = "登録していない入力があります。破棄して切り替えますか？";
const FIX_FIRST = "赤い欄を直してから登録してください。";

// 文書の順（画面の上から）に並べる
const byDocumentOrder = (left, right) => (left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);

// 開いている大タブ・小タブ（URL の ?tab=&sub=）。ブラウザの「戻る」で同じタブに戻れるようにする。
function tabFromUrl() {
  if (typeof window === "undefined") return { tab: "", sub: "" };
  const params = new URLSearchParams(window.location.search);
  return { tab: params.get("tab") || "", sub: params.get("sub") || "" };
}

// 検査入力（トプコン IMAGEnet eカルテの検査入力 RegData に倣う）。
// 上から 患者 / 検査日・時刻・検者・[登録]（記録の切り替え）/ 大タブ / 小タブ / 本文。下に「確定系 … キャンセル … 保存して戻る … 保存して次へ」。
// 値は「時刻つきの検査記録」1 件ごとに登録する（1 日に何回でも）。カルテの検査値（最新値）は記録から自動で作られる。
export function ExamWorkbench({ encounterId }) {
  const router = useRouter();
  const {
    api, detail, setDetail, context, bootstrap, content, meta, encounter, editable, saveState, error, conflict,
    load, save, update, confirmExam, revisionRef, applyServerEncounter
  } = useEncounterDraft(encounterId);
  const coarse = useMediaQuery("(pointer: coarse)", false);
  // 下の固定バーの高さ（段数で変わる）を本文の下の余白に使う
  const examBarRef = useMeasuredHeight("--exam-bar-h");
  // スマホでは大タブが 1 行の横スクロールになる。続きがあることを右端の影で知らせる
  const tabsRef = useScrollEdge();
  const [now, setNow] = useState(Date.now());
  const [matches, setMatches] = useState(null);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState(null);
  const [tab, setTab] = useState("vision");
  const [subtabs, setSubtabs] = useState({});
  // 選んでいる記録（"" は新しい記録、undefined はまだ決めていない）と、入力中の内容・登録済みの内容
  const [selectedId, setSelectedId] = useState(undefined);
  const [form, setForm] = useState(null);
  const [baseline, setBaseline] = useState(null);
  const [showData, setShowData] = useState(false);
  // 画面内の確認の窓: { kind: "leave", href } | { kind: "switch", recordId } | { kind: "finish", names }
  const [dialog, setDialog] = useState(null);
  // 赤い（読めない・範囲外の）欄。ある間は登録・確認を止め、最初の欄へカーソルを移す
  const invalidRef = useRef(new Map());
  const [invalidCount, setInvalidCount] = useState(0);
  const fieldErrors = useMemo(() => ({
    inline: false,
    report(node, entry) {
      if (entry?.kind === "error") invalidRef.current.set(node, entry);
      else invalidRef.current.delete(node);
      setInvalidCount(invalidRef.current.size);
    }
  }), []);
  // 赤い欄を直したら「赤い欄を直してから…」は消す
  useEffect(() => {
    if (!invalidCount) setMessage((current) => (current?.text === FIX_FIRST ? null : current));
  }, [invalidCount]);

  useEffect(() => {
    const handle = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(handle);
  }, []);

  const patientId = encounter?.patientId;
  const encounterDate = meta.encounterDate;
  const canReceive = Boolean(context?.canReceive);
  const records = useMemo(() => sortRecords(content?.examRecords || []), [content?.examRecords]);
  const serverRecord = selectedId ? records.find((record) => record.recordId === selectedId) || null : null;
  const dirty = Boolean(form && baseline && !sameForm(form, baseline));
  // 過去の日のカルテでは「本日」と出さず「11/20 の記録」のように日付で呼ぶ
  const dayLabel = examDayLabel(encounterDate, todayIso());
  const dayPrefix = dayLabel === "本日" ? "本日" : `${dayLabel} `;

  // 成功は数秒で消える緑の通知にする（画面に古い文を残さない）
  const notify = useCallback((text) => {
    setMessage(null);
    showFlash(text);
  }, []);

  // 赤い欄があれば、最初の欄へカーソルを移して true を返す（登録・確認・タブの切り替えの前に呼ぶ）
  const stopForErrors = useCallback(() => {
    const nodes = [...invalidRef.current.keys()].filter((node) => node.isConnected).sort(byDocumentOrder);
    if (!nodes.length) return false;
    nodes[0].focus();
    nodes[0].select?.();
    setMessage({ kind: "danger", text: FIX_FIRST });
    return true;
  }, []);

  const newForm = useCallback(() => ({ values: {}, clock: nowClock(), examinerName: context?.displayName || "", note: "" }), [context?.displayName]);

  // 最初に開いたときは最後の記録を選ぶ（なければ新しい記録）
  useEffect(() => {
    if (!content || !context || selectedId !== undefined) return;
    const last = records.at(-1);
    const next = last ? formFromRecord(last) : newForm();
    setSelectedId(last ? last.recordId : "");
    setForm(next);
    setBaseline(next);
  }, [content, context, newForm, records, selectedId]);

  // 開いたとき・戻ってきたときは URL のタブを開く
  useEffect(() => {
    const { tab: fromUrl, sub } = tabFromUrl();
    const known = EXAM_TABS.find((item) => item.key === fromUrl);
    if (!known) return;
    setTab(known.key);
    if (sub && known.subtabs?.some(([key]) => key === sub)) setSubtabs((current) => ({ ...current, [known.key]: sub }));
  }, []);

  function chooseTab(key, sub = "") {
    // 赤い欄を残したままタブを移ると、その入力が見えないまま消えるので先に直してもらう
    if (stopForErrors()) return;
    setTab(key);
    if (sub) setSubtabs((current) => ({ ...current, [key]: sub }));
    const params = new URLSearchParams(window.location.search);
    params.set("tab", key);
    if (sub) params.set("sub", sub);
    else params.delete("sub");
    router.replace(`${window.location.pathname}?${params.toString()}`, { scroll: false });
  }

  // ほかの端末で同じ記録が変わったら、入力中でなければ取り込む
  useEffect(() => {
    if (!serverRecord || dirty) return;
    const next = formFromRecord(serverRecord);
    if (!baseline || !sameForm(next, baseline)) {
      setForm(next);
      setBaseline(next);
    }
  }, [serverRecord]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!dirty) return undefined;
    const onBeforeUnload = (event) => { event.preventDefault(); event.returnValue = ""; };
    // 画面の中のリンク（過去履歴・カルテ全体・ナビなど）で離れる前にも確かめる。
    // Next の Link より先に（capture で）受け、やめたときは移動を止める。
    const onClick = (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest?.("a[href]");
      if (!link || link.target === "_blank" || link.hasAttribute("download")) return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname) return;
      // 画面内の窓で確かめ、「破棄して移動」のときだけ移る
      event.preventDefault();
      event.stopPropagation();
      setDialog({ kind: "leave", href: `${url.pathname}${url.search}${url.hash}` });
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty]);

  // 同じ日・同じ患者で「受付中」「検査中」の受付を探す。ちょうど 1 件のときだけ状態を進める（誤った受付を動かさない）。
  const findMatches = useCallback(async () => {
    const payload = await api(`/v1/eye/appointments?date=${encounterDate}`);
    return (payload.appointments || []).filter((item) => item.patientId === patientId && FINISHABLE.has(item.status));
  }, [api, encounterDate, patientId]);

  useEffect(() => {
    if (!patientId || !encounterDate || !canReceive || encounter?.status !== "draft") return;
    let cancelled = false;
    findMatches().then((list) => { if (!cancelled) setMatches(list); }).catch(() => { if (!cancelled) setMatches([]); });
    return () => { cancelled = true; };
  }, [canReceive, encounter?.status, encounterDate, findMatches, patientId]);

  if (error && !detail) return <LoadErrorPage message={error} />;
  if (!detail || !content || !form) return <main className="eye-page"><p className="loading">読み込み中…</p></main>;

  const previous = detail.previous;
  const confirmations = encounter.examConfirmations || { od: null, os: null };
  const flags = content.flags || {};
  // 値のある眼: カルテの検査値・登録済みの記録・入力中（登録前）の記録のどれかに値がある眼
  const savedSides = eyesWithValues(content);
  const draftChanged = (side) => dirty && recordHasEyeValues(form.values, side)
    && !sameValues(eyeRecordValues(form.values, side), eyeRecordValues(baseline.values, side));
  const valueSides = SIDES.filter((side) => savedSides.includes(side) || (dirty && recordHasEyeValues(form.values, side)));
  const missing = SIDES.filter((side) => !valueSides.includes(side));
  const willMove = canReceive && matches?.length === 1;
  const dilationMinutes = flags.dilationStartedAt ? Math.max(0, Math.floor((now - Date.parse(flags.dilationStartedAt)) / 60000)) : null;
  const touch = coarse;
  const activeTab = EXAM_TABS.find((item) => item.key === tab) || EXAM_TABS[0];
  const activeSubtab = activeTab.subtabs ? subtabs[activeTab.key] || activeTab.subtabs[0][0] : "";
  const canRegister = editable && dirty && (selectedId || hasAnyValue(form.values));
  // 赤い欄がある間は、登録・確認・保存のボタンを押せない見た目にする（押すと最初の赤い欄へ移る）
  const blocked = invalidCount > 0;
  // 検査値が 1 件もない（記録も入力もない）ときは「保存済み」を出さない。何も入れていなければ「保存して次へ」は「次へ」
  const anyValues = records.length > 0 || hasAnyValue(form.values) || SIDES.some((side) => hasExamValues(content.exam?.[side]));
  const nothingToSave = !dirty && saveState !== "dirty" && saveState !== "error";
  const oldExamOnly = !records.length && SIDES.some((side) => hasExamValues(content.exam[side]));

  const set = (path, value) => setForm((current) => ({ ...current, values: path.length ? writeValue(current.values, path, value) : value || {} }));

  // 入力中の記録を登録する（新しい記録は追加、選んだ記録は変更）。変更がなければ何もしない。
  // 戻り値: 失敗は false。登録したときはサーバーの最新のカルテ、何もしなかったときは true。
  async function register() {
    if (stopForErrors()) return false;
    if (!editable || !dirty) return true;
    if (!selectedId && !hasAnyValue(form.values)) return true;
    const at = isoFromClock(encounterDate, form.clock);
    if (!at) {
      setMessage({ kind: "danger", text: "検査時刻を「時:分」で入れてください。" });
      return false;
    }
    setBusy("register");
    try {
      // 先にカルテの未保存分（足したばかりの検査のオーダーなど）を保存する。値に合う予定のオーダーをサーバーで実施にするため
      if (!(await save())) return false;
      const self = form.examinerName && form.examinerName === context?.displayName;
      const body = {
        expectedRevision: revisionRef.current,
        at,
        examinerName: form.examinerName,
        ...(self ? { examinerMemberId: context.memberId } : {}),
        note: form.note,
        values: form.values
      };
      const payload = selectedId
        ? await api(`/v1/eye/encounters/${encounterId}/exam-records/${selectedId}`, { method: "PATCH", body })
        : await api(`/v1/eye/encounters/${encounterId}/exam-records`, { method: "POST", body });
      // 値の入った検査の「予定」のオーダーは、サーバーで「実施」になる（その名前を添えて知らせる）
      const plannedBefore = new Set(plannedExamOrders(content.orders || []).map((order) => order.orderId));
      const performed = (payload.encounter.content?.orders || []).filter((order) => plannedBefore.has(order.orderId) && order.status === "performed");
      applyServerEncounter(payload.encounter);
      const saved = formFromRecord(payload.record);
      setSelectedId(payload.record.recordId);
      setForm(saved);
      setBaseline(saved);
      notify(`${recordLabel(payload.record)} の検査記録を登録しました。${performed.length ? `${performed.map((order) => order.name || order.code).join("・")}を実施にしました。` : ""}`);
      return payload.encounter;
    } catch (nextError) {
      setMessage({
        kind: "danger",
        text: nextError.status === 409 ? "ほかの端末で検査値が更新されました。「最新を読み込む」で読み直してから、もう一度入力してください。" : nextError.message,
        reload: nextError.status === 409
      });
      return false;
    } finally {
      setBusy("");
    }
  }

  function chooseRecord(recordId, { discard = false } = {}) {
    if (recordId === selectedId) return;
    if (dirty && !discard) {
      setDialog({ kind: "switch", recordId });
      return;
    }
    const record = records.find((item) => item.recordId === recordId);
    const next = record ? formFromRecord(record) : newForm();
    setSelectedId(record ? record.recordId : "");
    setForm(next);
    setBaseline(next);
    setMessage(null);
  }

  function cancelEdit() {
    if (!dirty) return;
    setForm(baseline);
    notify("入力を登録前の内容に戻しました。");
  }

  // 記録とカルテの未保存分（本日の検査・散瞳・申し送り）をまとめて保存する
  // 戻り値: 失敗は null、成功は最新のカルテ（記録を登録しなかったときは今のカルテ）
  async function saveAll() {
    const registered = await register();
    if (!registered) return null;
    if (!(await save())) return null;
    return registered === true ? encounter : registered;
  }

  // skipPlanned: 未実施の検査が残っている確認で「検査終了にする」を選んだあと
  async function finish({ skipPlanned = false } = {}) {
    if (stopForErrors()) return;
    setBusy("finish");
    setMessage(null);
    try {
      const latest = await saveAll();
      if (!latest) return;
      // 登録したばかりの値で判断する（画面の content はまだ前の値のことがある）
      const latestConfirmations = latest.examConfirmations || { od: null, os: null };
      const sides = eyesWithValues(latest.content);
      // 値のある眼がなければ、何も確認せず受付も動かさない
      if (!sides.length) {
        setMessage({ kind: "warn", text: "検査値が未入力のため、確認していません。受付の状態も変えていません。" });
        return;
      }
      // 検査終了（診察待ちへ）の前に、予定のままの検査が残っていれば一言確かめる
      // 記録を登録しなかったとき latest は画面のカルテ（直前に足したオーダーは画面の content にある）
      const remaining = plannedExamOrders((latest === encounter ? content.orders : latest.content?.orders) || []);
      if (willMove && remaining.length && !skipPlanned) {
        setDialog({ kind: "finish", names: remaining.map((order) => order.name || order.code) });
        return;
      }
      const done = sides.length === 2 ? "検査値" : `${EYE_LABELS[sides[0]]}の検査値`;
      const pending = sides.filter((side) => !latestConfirmations[side]);
      if (pending.length === 2) {
        if (!(await confirmExam("both", true))) return;
      } else {
        for (const side of pending) {
          if (!(await confirmExam(side, true))) return;
        }
      }
      if (!canReceive) {
        notify(`${done}を確認済みにしました。`);
        return;
      }
      let list;
      try {
        list = await findMatches();
      } catch (nextError) {
        setMessage({ kind: "warn", text: `${done}を確認済みにしました。受付の状態は変えていません（${nextError.message}）。` });
        return;
      }
      setMatches(list);
      if (!list.length) {
        notify(`${done}を確認済みにしました。`);
        return;
      }
      if (list.length > 1) {
        setMessage({ kind: "warn", text: `${done}を確認済みにしました。この患者の受付が2件あるため、診察待ちへは受付画面で進めてください。` });
        return;
      }
      await api(`/v1/eye/appointments/${list[0].appointmentId}/status`, {
        method: "POST",
        body: { expectedRevision: list[0].revision, status: "waiting_doctor" }
      });
      const name = encounter.patientSnapshot?.displayName || "";
      showFlash(name ? `${name}さんを診察待ちにしました` : "診察待ちにしました");
      router.push("/reception");
    } catch (nextError) {
      setMessage({ kind: "danger", text: nextError.message });
    } finally {
      setBusy("");
    }
  }

  async function saveAndBack() {
    if (stopForErrors()) return;
    setBusy("back");
    try {
      if (!(await saveAll())) return;
      if (window.history.length > 1) router.back();
      else router.push("/");
    } finally {
      setBusy("");
    }
  }

  // 保存して、次に検査する患者（受付中・検査中で早い順）の検査入力へ
  async function saveAndNext() {
    if (stopForErrors()) return;
    setBusy("next");
    try {
      if (!(await saveAll())) return;
      const payload = await api(`/v1/eye/appointments?date=${encounterDate}`);
      const next = nextExamPatient(payload.appointments || [], patientId);
      if (!next) {
        notify(nothingToSave ? "次に検査する患者はいません。" : "保存しました。次に検査する患者はいません。");
        return;
      }
      const nextEncounterId = await ensureEncounterFor(api, next, payload.encountersByPatient || {});
      router.push(`/encounters/${nextEncounterId}/exam`);
    } catch (nextError) {
      setMessage({ kind: "danger", text: nextError.message });
    } finally {
      setBusy("");
    }
  }

  function appendHandoff(text) {
    const current = content.staffNote || "";
    update(["staffNote"], current ? `${current}${current.endsWith("\n") ? "" : "\n"}${text}` : text);
  }

  const closeMenu = (event) => { event.currentTarget.closest("details")?.removeAttribute("open"); };
  const phrases = (bootstrap.phrases || []).filter((item) => item.active !== false && item.target === "staffNote");
  // 入力中（登録前）の値も「未確認」に数える（登録すると、値の変わった眼の確認は外れる）
  const eyeState = (side) => (confirmations[side] && !draftChanged(side) ? "確認済" : valueSides.includes(side) ? "未確認" : "未入力");
  const finishEye = valueSides.length === 1 ? EYE_LABELS[valueSides[0]] : "";
  const finishLabel = willMove ? (finishEye ? `${finishEye}を確認 → 診察待ちへ` : "検査終了 → 診察待ちへ") : (finishEye ? `${finishEye}を確認する` : "検査値を確認する");
  const finishTitle = !valueSides.length
    ? "検査値が未入力のため確認できません"
    : `登録・保存して${finishEye || "値のある眼"}を確認済みにします${willMove ? "。受付を「診察待ち」にします" : "（受付の状態は変えません）"}`;
  // 機器の値は、登録済みの記録に「入力中の記録」を重ねて出す（取り込んだばかりの値をすぐ見せる）
  const draftRecord = { recordId: selectedId || "draft", at: isoFromClock(encounterDate, form.clock), values: form.values };
  const readingRecords = selectedId ? records.map((record) => (record.recordId === selectedId ? { ...record, values: form.values } : record)) : [...records, draftRecord];
  const devicePanels = (
    <DevicePanels
      disabled={!editable}
      onCopy={(kind, data) => setForm((current) => ({ ...current, values: copyDeviceValues(current.values, kind, data) }))}
      onImport={editable ? (kind, data) => setForm((current) => ({ ...current, values: withImportedDevice(current.values, kind, data) })) : null}
      readings={collectDeviceReadings(readingRecords)}
    />
  );

  return (
    <main className="eye-page exam-workbench exam-page rd-page">
      <VaDatalist />
      <div className="encounter-bar is-static exam-banner">
        <PatientBanner
          actions={<Link className="btn btn-ghost btn-sm" href={`/encounters/${encounterId}`}>カルテ全体</Link>}
          compact
          context={context}
          onProfileSaved={(saved) => setDetail((current) => ({ ...current, profile: saved }))}
          patient={detail.patientNumber ? { ...encounter.patientSnapshot, primaryPatientNumber: detail.patientNumber } : encounter.patientSnapshot}
          profile={detail.profile}
        />
      </div>
      {error ? (
        <p className="alert alert-danger" role="alert">
          {error}
          {conflict ? <> <button className="btn btn-chip" onClick={() => load({ force: true })} type="button">最新の内容を読み込む</button></> : null}
        </p>
      ) : null}
      {encounter.status !== "draft" ? <p className="alert alert-info">このカルテは確定済みのため、検査値は変更できません。</p> : null}

      <h1 className="sr-only">検査入力</h1>
      <FieldErrorContext.Provider value={fieldErrors}>
      <fieldset className="rd-record-row" disabled={!editable}>
        <legend className="sr-only">検査日・時刻・検者</legend>
        <span className="rd-record-field">
          <span className="rd-record-label">検査日</span>
          <strong className="mono">{formatDate(encounterDate)}</strong>
        </span>
        <label className="rd-record-field">
          <span className="rd-record-label">検査時刻</span>
          <ClockField aria-label="検査時刻" onChange={(value) => setForm({ ...form, clock: value })} value={form.clock} />
        </label>
        <label className="rd-record-field">
          <span className="rd-record-label">検者</span>
          <input aria-label="検者" className="input rd-examiner" maxLength={100} onChange={(event) => setForm({ ...form, examinerName: event.target.value })} title={form.examinerName || undefined} value={form.examinerName} />
        </label>
        <button aria-disabled={blocked || undefined} className="btn btn-primary rd-register" disabled={!canRegister || busy !== ""} onClick={() => register()} title={blocked ? FIX_FIRST : selectedId ? "選んでいる記録を更新します" : "この時刻の記録を1件追加します"} type="button">
          {busy === "register" ? "登録中…" : "登録"}
        </button>
        {dirty ? <span className="rd-dirty" role="status">登録していない入力があります</span> : null}
      </fieldset>
      <div className="rd-records" role="group" aria-label={`${dayPrefix}の検査記録`}>
        <span className="rd-records-label">{dayPrefix}の記録 {records.length}件</span>
        {records.map((record) => (
          <button aria-pressed={record.recordId === selectedId} className="btn btn-chip btn-sm rd-record-chip" key={record.recordId} onClick={() => chooseRecord(record.recordId)} type="button">
            {recordLabel(record) || "時刻なし"}
          </button>
        ))}
        {editable ? (
          <button aria-pressed={selectedId === ""} className="btn btn-chip btn-sm rd-record-chip is-new" onClick={() => chooseRecord("")} type="button"><PlusIcon />新しい記録</button>
        ) : null}
        <span className="rd-records-spacer" />
        <button className="btn btn-ghost btn-sm" disabled={!records.length} onClick={() => setShowData(true)} type="button">データ表示</button>
        <Link className="btn btn-ghost btn-sm" href={`/patients/${patientId}?tab=va-iop`}>過去履歴</Link>
      </div>
      {oldExamOnly ? <p className="rd-notice">カルテ画面で入力された検査値があります。最初に登録するとき、その値は別の記録として残ります。</p> : null}
      {message ? (
        <p className={`exam-bar-message rd-message is-${message.kind}`} role="status">
          {message.text}
          {message.reload ? <> <button className="btn btn-chip btn-sm" onClick={() => load({ force: true }).then(() => { setSelectedId(undefined); setForm(null); setBaseline(null); setMessage(null); })} type="button">最新を読み込む</button></> : null}
        </p>
      ) : null}

      <div className="rd-layout">
        <section className="rd-main" aria-label="検査">
          <div className="rd-tabs-frame">
            <div aria-label="検査の種類" className="rd-tabs" ref={tabsRef} role="tablist">
              {EXAM_TABS.map((item) => (
                <button
                  aria-controls="rd-panel"
                  aria-selected={item.key === activeTab.key}
                  className={`rd-tab${tabHasValues(item.key, form.values) ? " has-values" : ""}`}
                  id={`rd-tab-${item.key}`}
                  key={item.key}
                  onClick={(event) => { chooseTab(item.key); event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" }); }}
                  role="tab"
                  type="button"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
          {activeTab.subtabs ? (
            <div aria-label={`${activeTab.label}の検査`} className="rd-subtabs" role="tablist">
              {activeTab.subtabs.map(([key, label]) => (
                <button aria-selected={key === activeSubtab} className="rd-subtab" key={key} onClick={() => chooseTab(activeTab.key, key)} role="tab" type="button">{label}</button>
              ))}
            </div>
          ) : null}
          <fieldset aria-labelledby={`rd-tab-${activeTab.key}`} className="rd-panel" disabled={!editable} id="rd-panel" role="tabpanel">
            <h2 className="rd-panel-title">
              {activeTab.subtabs ? activeTab.subtabs.find(([key]) => key === activeSubtab)?.[1] : activeTab.label}
            </h2>
            <ExamTabBody
              devicePanels={devicePanels}
              previous={previous?.content?.exam}
              set={set}
              subtab={activeSubtab}
              tab={activeTab.key}
              touch={touch}
              values={form.values}
            />
            <label className="rd-wide-field rd-record-note">
              <span>記録のメモ<FieldScope text="今回の検査記録全体" /></span>
              <input aria-label="記録のメモ" className="input" maxLength={200} onChange={(event) => setForm({ ...form, note: event.target.value })} placeholder="例: 散瞳後、CL装用のまま" value={form.note} />
            </label>
          </fieldset>
        </section>
        <fieldset className="rd-side" disabled={!editable}>
          <section className="exam-block" id="sec-orders">
            <Orders catalog={bootstrap.orderCatalog} content={content} editable={editable} update={update} variant="checklist" />
          </section>
          <section className="exam-block" id="sec-dilation">
            <DilationFlags content={content} editable={editable} now={now} update={update} variant="panel" />
          </section>
          <section className="exam-block" id="sec-staff-note">
            <div className="mini-head"><h2>医師への申し送り</h2><FieldScope text="診察画面に共有" /></div>
            <textarea aria-label="スタッフメモ" className="input" onChange={(event) => update(["staffNote"], event.target.value)} rows={3} value={content.staffNote} />
            {editable ? (
              <div className="handoff-chips">
                {HANDOFF_CHIPS.map((text) => (
                  <button className="btn btn-chip" key={text} onClick={() => appendHandoff(text)} title="末尾に追記します" type="button">{text}</button>
                ))}
                {phrases.map((item) => (
                  <button className="btn btn-chip" key={item.phraseId} onClick={() => appendHandoff(item.text)} title={item.text} type="button">{item.label || item.text.slice(0, 12)}</button>
                ))}
              </div>
            ) : null}
          </section>
        </fieldset>
      </div>

      <div aria-label="検査の操作" className="exam-bar rd-bar" data-fixed-bar="bottom" ref={examBarRef} role="region">
        <div className="exam-bar-row">
          {/* 状態は 1 つだけ: 登録していない入力があるときは記録の行の「登録していない入力があります」（と［登録］）だけにする */}
          {editable && (!dirty || saveState === "saving" || saveState === "error") && (anyValues || saveState !== "saved") ? <SaveIndicator onRetry={save} state={saveState} /> : null}
          <span className="exam-bar-eyes">
            {SIDES.map((side) => (
              <span className={`exam-bar-eye is-${eyeState(side) === "確認済" ? "done" : eyeState(side) === "未確認" ? "pending" : "empty"}`} key={side}>
                <span className={`eye-${side}`}>{EYE_SHORT[side]}</span> {eyeState(side)}
              </span>
            ))}
          </span>
          {dilationMinutes !== null ? (
            <span className={`exam-bar-dilation${dilationMinutes >= 20 ? " is-ready" : ""}`}>散瞳 {dilationMinutes}分</span>
          ) : null}
          <span className="exam-bar-spacer" />
          {editable ? (
            <details className="more-menu is-up">
              <summary aria-label="その他の操作" className="btn btn-ghost">…</summary>
              <div className="more-menu-list">
                {SIDES.map((side) => (confirmations[side] ? (
                  <button className="btn btn-ghost" key={side} onClick={(event) => { closeMenu(event); confirmExam(side, false); }} type="button">{EYE_LABELS[side]}の確認を取り消す</button>
                ) : savedSides.includes(side) ? (
                  <button className="btn btn-ghost" key={side} onClick={(event) => { closeMenu(event); if (!stopForErrors()) confirmExam(side, true); }} type="button">{EYE_LABELS[side]}だけ確認する</button>
                ) : null))}
                <button aria-pressed={Boolean(flags.myopiaTreatment)} className="btn btn-ghost" onClick={(event) => { closeMenu(event); update(["flags"], { ...flags, myopiaTreatment: !flags.myopiaTreatment }); }} type="button">
                  近視治療中{flags.myopiaTreatment ? " ✓" : ""}
                </button>
              </div>
            </details>
          ) : null}
        </div>
        {editable ? (
          <div className="rd-bar-buttons">
            {missing.length && !dirty ? <span className="exam-bar-hint">{missing.length === 2 ? "検査値が未入力です" : `${EYE_LABELS[missing[0]]}は未入力です`}</span> : null}
            <button aria-disabled={blocked || undefined} className="btn btn-primary rd-finish" disabled={busy !== "" || !valueSides.length} onClick={() => finish()} title={blocked ? FIX_FIRST : finishTitle} type="button">
              {busy === "finish" ? "処理中…" : finishLabel}
            </button>
            <span className="rd-bar-gap" />
            <button className="btn btn-ghost" disabled={!dirty || busy !== ""} onClick={cancelEdit} type="button">キャンセル</button>
            <button aria-disabled={blocked || undefined} className="btn btn-ghost" disabled={busy !== ""} onClick={saveAndBack} title={blocked ? FIX_FIRST : undefined} type="button">{busy === "back" ? "保存中…" : "保存して戻る"}</button>
            <button aria-disabled={blocked || undefined} className="btn btn-ghost rd-next" disabled={busy !== ""} onClick={saveAndNext} title={blocked ? FIX_FIRST : nothingToSave ? "次に検査する患者（受付中・検査中で早い順）を開きます" : "保存して、次に検査する患者（受付中・検査中で早い順）を開きます"} type="button">{busy === "next" ? "保存中…" : nothingToSave ? "次へ" : "保存して次へ"}</button>
          </div>
        ) : (
          <div className="rd-bar-buttons">
            <Link className="btn btn-ghost" href={`/encounters/${encounterId}`}>カルテ全体を開く</Link>
          </div>
        )}
      </div>
      </FieldErrorContext.Provider>
      {dialog?.kind === "leave" ? (
        <ConfirmBox confirmLabel="破棄して移動" danger onCancel={() => setDialog(null)} onConfirm={() => { setDialog(null); router.push(dialog.href); }} title={LEAVE_CONFIRM} />
      ) : null}
      {dialog?.kind === "switch" ? (
        <ConfirmBox confirmLabel="破棄して切り替える" danger onCancel={() => setDialog(null)} onConfirm={() => { setDialog(null); chooseRecord(dialog.recordId, { discard: true }); }} title={SWITCH_CONFIRM} />
      ) : null}
      {dialog?.kind === "finish" ? (
        <ConfirmBox confirmLabel="検査終了にする" onCancel={() => setDialog(null)} onConfirm={() => { setDialog(null); finish({ skipPlanned: true }); }} title="予定のままの検査があります">
          <p>{dialog.names.join("・")} が「予定」のままです。このまま診察待ちにしますか？</p>
        </ConfirmBox>
      ) : null}
      {showData ? (
        <ExamReport
          encounterDate={encounterDate}
          onClose={() => setShowData(false)}
          patient={encounter.patientSnapshot}
          previous={previous}
          records={records}
        />
      ) : null}
    </main>
  );
}

function formFromRecord(record) {
  return { values: record.values || {}, clock: recordClock(record.at), examinerName: record.examinerName || "", note: record.note || "" };
}

function sameForm(left, right) {
  return left.clock === right.clock && left.examinerName === right.examinerName && left.note === right.note && sameValues(left.values, right.values);
}

// 検査データ表示（トプコンの「データ表示」）。検査ごとに色の帯の見出しと本文の行を並べたレポート。
// 左に検査の目次（押すとその見出しへ）。「前回」で前回受診の検査記録も並べる。印刷できる。読むだけ。
function ExamReport({ records, previous, patient, encounterDate, onClose }) {
  const [withPrevious, setWithPrevious] = useState(false);
  const bodyRef = useRef(null);
  useEffect(() => {
    document.body.classList.add("rd-report-printing");
    return () => { document.body.classList.remove("rd-report-printing"); };
  }, []);
  const previousRecords = useMemo(() => previousExamRecords(previous), [previous]);
  const isToday = examDayLabel(encounterDate, todayIso()) === "本日";
  const visits = [
    { key: "today", label: isToday ? `本日 ${formatDate(encounterDate)}` : formatDate(encounterDate), records },
    ...(withPrevious && previous ? [{ key: "previous", label: `前回 ${formatDate(previous.encounterDate)}`, records: previousRecords }] : [])
  ];
  // 目次: 記録にある検査の見出し（同じ見出しは最初の 1 つへ飛ぶ）
  const headings = [];
  for (const visit of visits) {
    visit.records.forEach((record, recordIndex) => {
      for (const [heading] of recordSummary(record.values)) {
        if (!headings.some((item) => item.heading === heading && item.visit === visit.key)) headings.push({ heading, visit: visit.key, id: `rd-report-${visit.key}-${recordIndex}-${headingKey(heading)}` });
      }
    });
  }
  const jump = (id) => {
    const target = bodyRef.current?.querySelector(`#${CSS.escape(id)}`);
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  return (
    <Modal as="section" backdropClassName="dialog-backdrop rd-report-backdrop" className="dialog rd-report" isolate label={isToday ? "本日の検査記録" : `${formatDate(encounterDate)} の検査記録`} onClose={onClose}>
      <div className="rd-report-head">
        <h2>検査データ表示</h2>
        {patient ? <span className="rd-report-patient">{patient.displayName || ""}</span> : null}
        <span className="rd-report-spacer" />
        {previous ? (
          <button aria-pressed={withPrevious} className="btn btn-chip btn-sm" onClick={() => setWithPrevious(!withPrevious)} title="前回受診の検査記録も並べます" type="button">前回</button>
        ) : null}
        <button className="btn btn-ghost btn-sm rd-report-print" onClick={() => window.print()} type="button">印刷</button>
        <button className="btn btn-ghost btn-sm" onClick={onClose} type="button">閉じる</button>
      </div>
      <div className="rd-report-main">
        <nav aria-label="検査の目次" className="rd-report-index">
          {visits.map((visit) => (
            <div className="rd-report-index-group" key={visit.key}>
              <p className="rd-report-index-visit">{visit.label}</p>
              {headings.filter((item) => item.visit === visit.key).map((item) => (
                <button className="rd-report-index-link" key={item.id} onClick={() => jump(item.id)} type="button">{item.heading}</button>
              ))}
              {!headings.some((item) => item.visit === visit.key) ? <p className="muted small">記録はありません</p> : null}
            </div>
          ))}
        </nav>
        <div className="rd-report-body" ref={bodyRef} tabIndex={-1}>
          {visits.map((visit) => (
            <div className="rd-report-visit" key={visit.key}>
              {visits.length > 1 ? <h3 className="rd-report-visit-title">{visit.label}</h3> : null}
              {!visit.records.length ? <p className="empty">検査記録はありません。</p> : null}
              {visit.records.map((record, recordIndex) => {
                const blocks = recordSummary(record.values);
                return (
                  <article className="rd-report-record" key={record.recordId || recordIndex}>
                    {blocks.map(([heading, lines]) => (
                      <section className="rd-report-block" id={`rd-report-${visit.key}-${recordIndex}-${headingKey(heading)}`} key={heading}>
                        <h4 className="rd-report-band">{heading}</h4>
                        <p className="rd-report-meta">
                          <span><strong>測定</strong> {recordClock(record.at) || "—"}</span>
                          {record.updatedAt ? <span><strong>更新</strong> {stamp(record.updatedAt)}</span> : null}
                          {record.recordedAt || record.createdAt ? <span><strong>登録</strong> {stamp(record.recordedAt || record.createdAt)}</span> : null}
                          <span><strong>検者</strong> {record.examinerName || record.recordedBy?.displayName || "—"}</span>
                          {record.note ? <span className="rd-report-note">{record.note}</span> : null}
                        </p>
                        {lines.map((line, index) => <p className="rd-report-line" key={index}>{line}</p>)}
                      </section>
                    ))}
                    {!blocks.length ? <p className="muted small">{recordLabel(record) || "時刻なし"}: 値はありません</p> : null}
                  </article>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}

const headingKey = (heading) => Array.from(heading).map((char) => char.codePointAt(0).toString(36)).join("");
const stamp = (iso) => {
  const clock = recordClock(iso);
  const time = Date.parse(iso || "");
  if (!Number.isFinite(time)) return clock;
  const day = new Date(time + 9 * 3600000).toISOString().slice(5, 10).replace("-", "/");
  return `${day} ${clock}`;
};

// 前回受診の検査記録。記録が無い古いカルテは、カルテの検査値（視力・眼圧）から 1 件の記録として読む。
function previousExamRecords(previous) {
  const content = previous?.content || {};
  if (content.examRecords?.length) return sortRecords(content.examRecords);
  const exam = content.exam || {};
  const values = {};
  for (const side of SIDES) {
    const eye = exam[side] || {};
    const correction = eye.correction || {};
    const row = {
      uncorrected: eye.vaUncorrected || "",
      corrected: eye.vaCorrected || "",
      sphere: correction.sphere, cylinder: correction.cylinder, axis: correction.axis
    };
    if (hasAnyValue(row)) values.vision = { ...(values.vision || {}), far: { ...(values.vision?.far || {}), [side]: row } };
    if (Number.isFinite(eye.iop)) values.iop = { ...(values.iop || {}), [side]: { readings: [{ value: eye.iop }], average: eye.iop, ...(eye.iopMethod ? { method: eye.iopMethod } : {}) } };
  }
  return hasAnyValue(values) ? [{ recordId: "previous-chart", at: previous.encounterDate ? `${previous.encounterDate}T00:00:00+09:00` : "", examinerName: "", values }] : [];
}

const SIDE_TEXT = { od: "R", os: "L", ou: "B" };

// 記録の値を検査ごとの行にする（データ表示・印刷向けの文）
export function recordSummary(values = {}) {
  const blocks = [];
  const vision = values.vision || {};
  const visionLines = [];
  for (const [distance, label] of [["far", "遠見"], ["near", "近見"]]) {
    for (const side of ["od", "os", "ou"]) {
      const row = vision[distance]?.[side];
      if (!hasAnyValue(row)) continue;
      const lens = [fmt(row.sphere, "S"), fmt(row.cylinder, "C"), Number.isFinite(row.axis) ? `A${row.axis}` : ""].filter(Boolean).join(" ");
      const corrected = row.corrected || lens ? `（${row.corrected || "—"}${lens ? ` × ${lens}` : ""}）` : "";
      const extras = [row.iolCl ? IOL_CL_LABELS[row.iolCl] : "", row.correctionType ? VA_CORRECTION_TYPE_LABELS[row.correctionType] : "", row.rg ? `RG ${row.rg}` : ""].filter(Boolean).join(" ");
      visionLines.push(`<${label}> ${SIDE_TEXT[side]}V=${row.uncorrected || "—"}${corrected}${extras ? ` ${extras}` : ""}`);
    }
  }
  if (vision.condition) visionLines.push(`条件: ${vision.condition}`);
  if (vision.comment) visionLines.push(vision.comment);
  if (Number.isFinite(values.pd?.far) || Number.isFinite(values.pd?.near)) visionLines.push(`PD 遠見 ${values.pd?.far ?? "—"} / 近見 ${values.pd?.near ?? "—"}`);
  if (visionLines.length) blocks.push(["視力", visionLines]);
  const iopLines = ["od", "os"].filter((side) => values.iop?.[side]?.readings?.length).map((side) => {
    const eye = values.iop[side];
    return `<${SIDE_TEXT[side]}> ${eye.readings.map((item) => item.value).join(" ")}  平均 ${eye.average ?? "—"}${eye.method ? ` ${IOP_METHOD_LABELS[eye.method]}` : ""}${eye.at ? ` ${eye.at}` : ""}`;
  });
  if (values.iop?.comment) iopLines.push(values.iop.comment);
  if (iopLines.length) blocks.push(["眼圧", iopLines]);
  const refraction = ["od", "os"].filter((side) => hasAnyValue(values.refraction?.[side])).map((side) => {
    const eye = values.refraction[side];
    return `<${SIDE_TEXT[side]}> ${[fmt(eye.sphere, "S"), fmt(eye.cylinder, "C"), Number.isFinite(eye.axis) ? `A${eye.axis}` : ""].filter(Boolean).join(" ")}`;
  });
  if (refraction.length) blocks.push(["屈折", refraction]);
  const kerato = ["od", "os"].filter((side) => hasAnyValue(values.keratometry?.[side])).map((side) => {
    const eye = values.keratometry[side];
    return `<${SIDE_TEXT[side]}> K1 ${eye.k1 ?? "—"} K2 ${eye.k2 ?? "—"} A ${eye.axis ?? "—"}`;
  });
  if (kerato.length) blocks.push(["角膜曲率", kerato]);
  const tests = values.tests || {};
  const gazeCells = Object.entries(tests.nineGaze?.cells || {}).filter(([, cell]) => hasAnyValue(cell));
  if (gazeCells.length) {
    const abnormal = gazeCells.filter(([, cell]) => cell.od !== "normal" || cell.os !== "normal");
    blocks.push(["9方向眼位", [
      abnormal.length ? abnormal.map(([direction, cell]) => `${NINE_GAZE_DIRECTION_LABELS[direction]} R ${gaze(cell.od)} L ${gaze(cell.os)}`).join(" / ") : `${gazeCells.length}方向 正常`,
      ...(tests.nineGaze.condition ? [`条件: ${tests.nineGaze.condition}`] : [])
    ]]);
  }
  if (hasAnyValue(tests.worth)) {
    blocks.push(["Worth 4灯", [[tests.worth.pattern ? WORTH_PATTERN_LABELS[tests.worth.pattern] : "", tests.worth.distance ? TEST_DISTANCE_LABELS[tests.worth.distance] : "", tests.worth.fixingEye ? `固視 ${EYE_LABELS[tests.worth.fixingEye]}` : ""].filter(Boolean).join(" ")]]);
  }
  const cover = Object.entries(tests.cover || {}).filter(([, row]) => hasAnyValue(row));
  if (cover.length) {
    blocks.push(["遮閉試験", cover.map(([distance, row]) => `${TEST_DISTANCE_LABELS[distance]} ${[row.kind ? COVER_KIND_LABELS[row.kind] : "", row.direction ? COVER_DIRECTION_LABELS[row.direction] : "", row.amount ? `${row.amount}Δ` : "", row.fixingEye ? `固視 ${EYE_LABELS[row.fixingEye]}` : ""].filter(Boolean).join(" ")}`)]);
  }
  for (const [key, label] of [["color", "色覚"], ["stereo", "立体視"], ["accommodation", "調節"], ["anterior", "前眼部"], ["other", "その他"]]) {
    if (hasAnyValue(tests[key])) blocks.push([label, [Object.values(tests[key]).filter(Boolean).join(" / ")]]);
  }
  return blocks;
}

function fmt(value, prefix) {
  if (!Number.isFinite(value)) return "";
  return `${prefix}${value > 0 ? "+" : ""}${value.toFixed(2)}`;
}

function gaze(value) {
  return value === "normal" ? "正常" : value || "—";
}
