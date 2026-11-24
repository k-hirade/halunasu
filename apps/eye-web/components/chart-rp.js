"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { calculateEyeDropBottles, groupRps, planItemsFromPreset, setPlanItemsEye, mergePlanItems } from "@halunasu/eye-core";
import { PLAN_ITEM_EYE_LABELS, RP_SHARED_FIELDS } from "@halunasu/eye-contracts";
import { defaultPresets } from "../lib/presets";
import { AdherenceLine, showAdherence } from "./encounter-extras";
import { formatTime, OpticalSection, parseNumber } from "./encounter-sections";
import { NumberField } from "./exam-inputs";
import { closeMenu, COPY_DRAG_TYPE, newRpId, ORDER_BADGES, RX_BADGES, TOPICAL_KINDS } from "./chart-shared";
import { pointsLabel, useMasterLookup } from "./chart-points";
import { RpCommentDialog } from "./encounter-dialogs";
import { Modal } from "./modal";
import { opticalSummaryLines } from "../lib/optical-summary";
import { CarriedMark, ColumnMoreMenu } from "./chart-findings";
import { addDays, COMMON_USAGES, EYE_LABELS, formatShortDate } from "../lib/format";
import { closedDayNotice } from "../lib/booking-hours";
import { useClinicSchedule } from "./use-clinic-hours";
import { displayDrugName } from "../lib/drug-name";
import { rpItemLabels, rpNeedsReview, rpSummary } from "../lib/rp-compact";
import { ChevronIcon, CloseIcon, TrashIcon } from "./chart-icons";

const EYE_CHOICES = [["od", "R"], ["os", "L"], ["ou", "両"]];
const ORDER_STATUS_LABELS = { planned: "予定", performed: "実施済", cancelled: "取消" };
const PLAN_EYES = ["od", "os", "ou", "none"];
// 処方の数値の範囲（API の検証と同じ）。範囲外は保存せず、打った値を欄に残して赤枠で知らせる（NumberField）
const RX_RANGES = { quantity: { min: 0, max: 999, label: "数量" }, days: { min: 0, max: 365, label: "日数" } };
const INJECTION_COUNT_LABEL = "回数";
const INJECTION_COUNT_UNIT = "回";

// 眼鏡・CL 処方: 列には 1 眼 1 行の要約だけを出し、7 列の表は幅の広い窓で開く（狭い列で横スクロールにしない）。
// オーダー欄から眼鏡・CL を入れたときは、その場で窓を開く。
function OpticalSummary({ content, editable, encounterId, update, open, setOpen }) {
  const type = content.optical?.type || "";
  const name = type === "contact" ? "CL 処方" : "眼鏡処方";
  return (
    <>
      <div className="optical-summary">
        <span className="optical-summary-lines mono">{opticalSummaryLines(content.optical).map((line) => <span key={line}>{line}</span>)}</span>
        <button className="btn btn-chip" onClick={() => setOpen(true)} type="button">{editable ? `${name}を開く` : `${name}を見る`}</button>
      </div>
      {/* 列の中（重なりの文脈の中）から開くので body へ描く */}
      {open ? createPortal(
        <Modal className="dialog dialog-wide optical-dialog" labelledBy="optical-heading" onClose={() => setOpen(false)}>
          <h2 id="optical-heading">{type === "contact" ? "コンタクトレンズ" : "眼鏡"}処方</h2>
          <p className="muted small">入れた値はそのままカルテに入ります。</p>
          <fieldset className="plain-fieldset" disabled={!editable}>
            <OpticalSection content={content} editable={editable} encounterId={encounterId} update={update} />
          </fieldset>
          <div className="dialog-actions"><button className="btn btn-primary" onClick={() => setOpen(false)} type="button">閉じる</button></div>
        </Modal>,
        document.body
      ) : null}
    </>
  );
}

// 中央の右の列「処置・行為」。デジカルの区分バッジ付きの束（Rp）を並べる: 処方 → 検査・処置 → 眼鏡・CL → 次回予定。
// 束を押すと「選択中」になり、右のオーダー欄で選んだ薬・行為はその束に入る（選択していなければ新しい束）。
export function ActsColumn({
  content, update, editable, drugPresets, catalog, nextDays, selectedRp, onSelectRp, encounterId, encounterDate,
  suggestion, bookAction, onDropCopy, onClearAll, invalid = null, justAdded = "", opticalRequest = 0, onRowsRemoved = () => {}, onOpticalRemoved = () => {}, planPresets = null
}) {
  const [dropping, setDropping] = useState(false);
  // 眼鏡・CL の窓: オーダー欄の「眼鏡処方箋」「コンタクトレンズ指示書」を押すたびに開く（opticalRequest が増える）
  const opticalType = content.optical?.type || "";
  const [opticalOpen, setOpticalOpen] = useState(false);
  useEffect(() => {
    if (opticalRequest && editable) setOpticalOpen(true);
  }, [opticalRequest, editable]);
  useEffect(() => {
    if (!opticalType) setOpticalOpen(false);
  }, [opticalType]);
  const rxGroups = groupRps(content.prescriptions || []);
  const orderGroups = groupRps(content.orders || []);
  const carried = (content.prescriptions || []).filter((row) => row.carriedOver && row.kind !== "comment").length;
  const empty = !rxGroups.length && !orderGroups.length && !content.optical?.type;
  // 診療行為マスターのコードのある行に点数を出す（デジカルの処置・行為の「75点」）
  const pointsOf = useMasterLookup("procedure", (content.orders || []).map((row) => row.procedureCode).filter(Boolean));

  function onDrop(event) {
    const raw = event.dataTransfer.getData(COPY_DRAG_TYPE);
    setDropping(false);
    if (!raw || !editable) return;
    event.preventDefault();
    try {
      onDropCopy(JSON.parse(raw), "right");
    } catch {
      // 形の違うデータは無視する
    }
  }

  return (
    <section
      aria-labelledby="acts-heading"
      className={`chart-col chart-col-acts${dropping ? " is-drop-target" : ""}`}
      id="sec-acts"
      onDragLeave={() => setDropping(false)}
      onDragOver={(event) => {
        if (!editable || !event.dataTransfer.types.includes(COPY_DRAG_TYPE)) return;
        event.preventDefault();
        setDropping(true);
      }}
      onDrop={onDrop}
    >
      <div className="chart-col-head">
        <h2 id="acts-heading">処置・行為</h2>
        {editable && !empty ? (
          <span className="col-tools">
            <ColumnMoreMenu label="処置・行為のその他の操作">
              <button className="btn btn-ghost danger-text" onClick={(event) => { closeMenu(event); onClearAll(); }} title="処方・検査処置・眼鏡をすべて消す" type="button"><TrashIcon />すべて消す</button>
            </ColumnMoreMenu>
          </span>
        ) : null}
      </div>
      <div className="chart-col-body">
        {carried ? (
          <p className="rx-carried">
            <span>前回からの引き継ぎ <strong>{carried}件</strong>（未確認）</span>
            {editable ? (
              <button className="btn btn-chip" onClick={() => update(["prescriptions"], content.prescriptions.map((row) => ({ ...row, carriedOver: false })))} title="引き継いだ処方を、今回の処方として確認します（次へ・確定のときにも確認できます）" type="button">このまま継続</button>
            ) : null}
          </p>
        ) : null}
        {empty ? <p className="acts-empty">{editable ? "右のオーダー欄から選ぶか、診療履歴の束を押す・ドラッグすると入ります。" : "処置・行為はありません。"}</p> : null}
        {rxGroups.map((group, index) => (
          <RxGroup
            content={content}
            drugPresets={drugPresets}
            editable={editable}
            group={group}
            invalid={invalid}
            justAdded={justAdded === group.rpId}
            key={group.rpId}
            nextDays={nextDays}
            number={index + 1}
            onRemoved={onRowsRemoved}
            onSelect={() => onSelectRp(selectedRp?.field === "prescriptions" && selectedRp.rpId === group.rpId ? null : { field: "prescriptions", rpId: group.rpId })}
            selected={selectedRp?.field === "prescriptions" && selectedRp.rpId === group.rpId}
            update={update}
          />
        ))}
        {showAdherence(content) ? (
          <fieldset className="plain-fieldset" disabled={!editable}><AdherenceLine content={content} editable={editable} update={update} /></fieldset>
        ) : null}
        {orderGroups.map((group) => (
          <OrderGroup
            content={content}
            editable={editable}
            group={group}
            invalid={invalid}
            justAdded={justAdded === group.rpId}
            key={group.rpId}
            onSelect={() => onSelectRp(selectedRp?.field === "orders" && selectedRp.rpId === group.rpId ? null : { field: "orders", rpId: group.rpId })}
            pointsOf={pointsOf}
            selected={selectedRp?.field === "orders" && selectedRp.rpId === group.rpId}
            update={update}
          />
        ))}
        {content.optical?.type ? (
          <div className="rp-group is-optical" id="sec-optical">
            <div className="rp-optical-head">
              <span className="rp-badge is-optical">{content.optical.type === "contact" ? "CL" : "眼鏡"}</span>
              <strong>{content.optical.type === "contact" ? "コンタクトレンズ" : "眼鏡"}処方</strong>
            </div>
            <OpticalSummary content={content} editable={editable} encounterId={encounterId} open={opticalOpen} setOpen={setOpticalOpen} update={update} />
            {editable ? <button className="link-button" onClick={() => { const before = content.optical; update(["optical"], { ...content.optical, type: "", issue: false }); onOpticalRemoved(before); }} type="button">眼鏡・CL の欄を外す</button> : null}
          </div>
        ) : null}
        <NextPlan
          bookAction={bookAction}
          catalog={catalog}
          content={content}
          editable={editable}
          encounterDate={encounterDate}
          presets={planPresets}
          suggestion={suggestion}
          update={update}
        />
      </div>
    </section>
  );
}

function setRows(rows, predicate, patch) {
  return rows.map((row, index) => (predicate(row, index) ? { ...row, ...patch } : row));
}

function RpBadgeMenu({ label, className = "", editable, children, title }) {
  if (!editable) return <span className={`rp-badge ${className}`} title={title}>{label}</span>;
  return (
    <details className={`more-menu rp-badge-menu`} onClick={(event) => event.stopPropagation()}>
      {/* summary は押しやすい大きさ（タッチ端末で 36px）、見た目のバッジは中の span */}
      <summary aria-label={`${label}の操作`} className={`rp-badge rp-badge-summary ${className}`} title={title}><span className={`rp-badge ${className}`}>{label}<ChevronIcon size={12} /></span></summary>
      <div className="more-menu-list">{children}</div>
    </details>
  );
}

function RxGroup({ group, number, content, update, editable, drugPresets, nextDays, selected, onSelect, invalid = null, justAdded = false, onRemoved = () => {} }) {
  const rows = content.prescriptions;
  const head = group.head || {};
  const indexes = new Set(group.rows.map((item) => item.index));
  const presetById = new Map(drugPresets.map((preset) => [preset.presetId, preset]));
  const carried = group.items.some(({ row }) => row.carriedOver);
  const notIssued = group.items.length > 0 && group.items.every(({ row }) => row.issued === false);
  const [commentOpen, setCommentOpen] = useState(false);
  const injection = head.kind === "injection";
  // 確認が済んだ束は 1 行で出す。要確認・追加したばかり・選択中の束は開く。入力中に閉じないよう、開いたら自分で畳むまで開いたまま
  // （引継を確認したとき、束の外で確認したなら畳む）
  const groupRef = useRef(null);
  const invalidHere = Boolean(invalid?.field?.startsWith("prescriptions.") && indexes.has(Number(invalid.field.split(".")[1])));
  const needsReview = rpNeedsReview(group) || invalidHere;
  const [open, setOpen] = useState(() => needsReview || justAdded || selected);
  useEffect(() => { if (needsReview || justAdded || selected) setOpen(true); }, [needsReview, justAdded, selected]);
  const wasCarried = useRef(carried);
  useEffect(() => {
    if (wasCarried.current && !carried && !needsReview && !groupRef.current?.contains(document.activeElement)) setOpen(false);
    wasCarried.current = carried;
  }, [carried, needsReview]);
  const compact = editable && !open && !needsReview && !justAdded && !selected;
  function expand() {
    setOpen(true);
    requestAnimationFrame(() => groupRef.current?.querySelector("input, summary.usage-pill, select")?.focus());
  }
  // 欄の横に出す誤り（保存で API に弾かれた欄）。範囲外の入力は NumberField が欄の下で知らせる
  function problemOf(key, index = null) {
    if (!invalid?.field) return "";
    const [field, at, name] = invalid.field.split(".");
    if (field !== "prescriptions" || name !== key || !indexes.has(Number(at))) return "";
    return index === null || Number(at) === index ? invalid.message || "値を確認してください。" : "";
  }
  // 注射は「回数」の 1 欄だけ（デジカルの注射）。会計の数量にも同じ回数を入れる（単位が空なら「回」）
  function setInjectionCount(value) {
    update(["prescriptions"], rows.map((row, index) => (indexes.has(index) && row.kind !== "comment"
      ? { ...row, days: value, quantity: value, unit: row.unit || INJECTION_COUNT_UNIT, carriedOver: false }
      : row)));
  }

  // Rp の共有項目（院内外・用法・回数・日数・眼）は束の全部の薬剤行にそろえる。
  function setShared(patch) {
    const shared = Object.fromEntries(Object.entries(patch).filter(([key]) => RP_SHARED_FIELDS.includes(key)));
    update(["prescriptions"], setRows(rows, (row, index) => indexes.has(index) && row.kind !== "comment", { ...shared, carriedOver: false }));
  }
  function setRow(index, patch) {
    update(["prescriptions", index], { ...rows[index], carriedOver: false, ...patch });
  }
  // 削除はすぐに行い、「元に戻す」付きの知らせを出す（encounter-editor.js）
  function removeRow(index) {
    const row = rows[index];
    update(["prescriptions"], rows.filter((_, rowIndex) => rowIndex !== index));
    onRemoved("prescriptions", [{ index, row }], row.kind === "comment" ? "コメント" : `「${displayDrugName(row.name) || "薬剤"}」`);
  }
  function removeGroup() {
    update(["prescriptions"], rows.filter((_, rowIndex) => !indexes.has(rowIndex)));
    onRemoved("prescriptions", group.rows.map(({ row, index }) => ({ index, row })), `Rp${number}`);
  }
  // legacy（rpId の無い 1 行）にコメントを付けるときは、先に rpId を振る
  function addComment(scope, text = "") {
    const rpId = group.legacy ? newRpId() : group.rpId;
    const base = group.legacy ? setRows(rows, (_, index) => indexes.has(index), { rpId }) : rows;
    const last = Math.max(...indexes);
    const next = [...base.slice(0, last + 1), { kind: "comment", rpId, text, scope }, ...base.slice(last + 1)];
    update(["prescriptions"], next);
  }
  // 両眼の束を右眼・左眼の 2 つの束に分ける（片眼だけ変更・中止するとき）
  function splitEyes() {
    const leftRp = newRpId();
    const rightRp = group.legacy ? newRpId() : group.rpId;
    const items = group.rows.map(({ row }) => row);
    const right = items.map((row) => (row.kind === "comment" ? { ...row, rpId: rightRp } : { ...row, rpId: rightRp, eye: "od", quantity: null }));
    const left = items.filter((row) => row.kind !== "comment").map((row) => ({ ...row, rpId: leftRp, eye: "os", quantity: null }));
    const first = Math.min(...indexes);
    const kept = rows.filter((_, index) => !indexes.has(index));
    const position = rows.slice(0, first).filter((_, index) => !indexes.has(index)).length;
    update(["prescriptions"], [...kept.slice(0, position), ...right, ...left, ...kept.slice(position)]);
  }
  // 注射の「回数」（days に入れる）はそろえない
  function setAllDays(days) {
    update(["prescriptions"], rows.map((row) => (row.kind !== "comment" && row.kind !== "injection" && row.issued !== false ? { ...row, days } : row)));
  }

  const badge = RX_BADGES[head.kind] || "薬";
  if (compact) {
    const names = rpItemLabels(group);
    const summary = rpSummary(group);
    return (
      <div aria-label={`処方 Rp${number}`} className="rp-group is-rx is-compact" data-rp={group.rpId} ref={groupRef} role="group">
        <button aria-expanded="false" aria-label={`Rp${number}を開く（${names.join("、")} ${summary}）`} className="rp-compact" onClick={expand} title="押すと入力欄を開きます" type="button">
          <span className="rp-badge">{badge}</span>
          <span className="rp-compact-names">{names.join("、")}</span>
          <span className="rp-compact-sum">{summary}</span>
          <ChevronIcon size={14} />
        </button>
        {group.comments.map(({ row, index }) => <p className="rp-compact-comment" key={index}>※ {row.text}</p>)}
      </div>
    );
  }
  return (
    <div
      aria-label={`処方 Rp${number}`}
      className={`rp-group is-rx${selected ? " is-selected" : ""}${carried ? " is-carried" : ""}${notIssued ? " is-not-issued" : ""}${justAdded ? " is-just-added" : ""}`}
      data-rp={group.rpId}
      onClick={(event) => { if (editable && !event.target.closest("input, select, button, summary, textarea, a, details")) onSelect(); }}
      ref={groupRef}
      role="group"
      title={editable ? (selected ? "選択中: 右のオーダーで選んだ薬はこの Rp に入ります（もう一度押すと解除）" : "押して選ぶと、右のオーダーで選んだ薬をこの Rp に入れます") : undefined}
    >
      {/* 緑の枠は「選択中」の印: オーダー欄で選んだ薬がこの Rp（同じ用法・日数の束）に入る */}
      {selected ? <p className="rp-selected-note">選択中: オーダーの薬はこの Rp に入ります</p> : null}
      <ul className="rp-rows">
        {group.rows.map(({ row, index }) => {
          if (row.kind === "comment") {
            return (
              <li className="rp-row is-comment" key={index}>
                <span aria-hidden="true" className="rp-comment-mark">※</span>
                {editable ? (
                  <input aria-label="コメント" className="input rp-comment-input" maxLength={200} onChange={(event) => update(["prescriptions", index, "text"], event.target.value)} placeholder="コメント（例: 後発品変更不可）" value={row.text || ""} />
                ) : <span className="rp-comment-text">{row.text}</span>}
                <span className="rp-comment-scope">{row.scope === "chart" ? "カルテのみ" : "処方箋"}</span>
                {editable ? <button aria-label={`コメント「${row.text}」を削除`} className="rp-x" onClick={() => removeRow(index)} type="button"><CloseIcon size={14} /></button> : null}
              </li>
            );
          }
          const preset = row.presetId ? presetById.get(row.presetId) : null;
          const days = row.days || nextDays;
          const bottles = row.kind === "eye_drop" && row.issued !== false
            ? calculateEyeDropBottles({ timesPerDay: row.timesPerDay, eye: row.eye, days, dropsPerBottle: preset?.dropsPerBottle })
            : null;
          return (
            <li className="rp-row" key={index}>
              <RpBadgeMenu editable={editable} label={RX_BADGES[row.kind] || badge}>
                <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); setCommentOpen(true); }} type="button">コメントを追加（探す・記載先を選ぶ）…</button>
                <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); addComment("free"); }} type="button">コメントを追加（処方箋に載せる）</button>
                <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); addComment("chart"); }} type="button">コメントを追加（カルテのみ）</button>
                {head.eye === "ou" && TOPICAL_KINDS.has(head.kind) ? (
                  <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); splitEyes(); }} type="button">左右に分ける</button>
                ) : null}
                <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); setRow(index, { issued: row.issued === false }); }} type="button">{row.issued === false ? "今回も出す" : "今回は出さない（継続中）"}</button>
                <button className="btn btn-ghost danger-text" onClick={(event) => { closeMenu(event); removeRow(index); }} type="button">この薬を削除</button>
              </RpBadgeMenu>
              {editable && !row.name ? (
                <input aria-label="薬剤名" autoFocus className="input rp-name-input" list="drug-presets" onChange={(event) => setRow(index, { name: event.target.value })} placeholder="薬剤名" value={row.name} />
              ) : (
                <span className={`rp-name${row.name ? "" : " is-missing"}`} title={row.drugCode ? `医薬品コード ${row.drugCode}` : undefined}>
                  {row.issued === false ? <span className="rx-off">（今回なし）</span> : null}
                  {displayDrugName(row.name) || "（薬剤名なし）"}
                </span>
              )}
              {row.carriedOver ? <span className="tag tag-warn rx-carried-tag" title="前回から引き継いだ処方です（未確認）">引継</span> : null}
              {/* 数量〜×は 1 つのかたまり。列が狭いときは薬剤名の下の行に右寄せで落ちる（× だけが 1 行を占めない） */}
              <span className="rp-row-tail">
                {/* 注射は数量を出さない（下の「回数」の 1 欄だけ） */}
                {row.kind === "injection" ? null : (
                  <span className="rp-qty">
                    {editable ? (
                      <>
                        <NumberField
                          aria-describedby={problemOf("quantity", index) ? `rx-err-${group.rpId}-${index}` : undefined}
                          aria-label="数量"
                          className={`input input-num rp-qty-input${problemOf("quantity", index) ? " is-invalid" : ""}`}
                          disabled={row.issued === false}
                          max={RX_RANGES.quantity.max}
                          min={RX_RANGES.quantity.min}
                          onCommit={(value) => setRow(index, { quantity: value })}
                          value={row.quantity}
                        />
                        <input aria-label="単位" className="input rp-unit-input" disabled={row.issued === false} maxLength={20} onChange={(event) => setRow(index, { unit: event.target.value })} placeholder="本" value={row.unit || ""} />
                      </>
                    ) : <span>{row.issued !== false && row.quantity ? `${row.quantity}${row.unit || ""}` : ""}</span>}
                  </span>
                )}
                {editable && bottles?.bottles && !(row.quantity === bottles.bottles && row.unit === "本") ? (
                  <button
                    className="btn btn-chip rp-bottles"
                    onClick={() => setRow(index, { quantity: bottles.bottles, unit: "本" })}
                    title={`${days}日 × 1日${row.timesPerDay}回 × ${row.eye === "ou" ? 2 : 1}眼 = ${bottles.dropsNeeded}滴 ÷ 1本${bottles.dropsPerBottle}滴${row.days ? "" : "（次回まで）"}`}
                    type="button"
                  >
                    目安{bottles.bottles}本 反映
                  </button>
                ) : null}
                {editable ? <button aria-label={`${row.name || "薬剤"}を削除`} className="rp-x" onClick={() => removeRow(index)} type="button"><CloseIcon size={14} /></button> : null}
              </span>
              {problemOf("quantity", index) || problemOf("unit", index) || problemOf("name", index) ? (
                <span className="rp-field-error" id={`rx-err-${group.rpId}-${index}`} role="alert">{problemOf("quantity", index) || problemOf("unit", index) || problemOf("name", index)}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
      <div className="rp-foot">
        <span className="rp-foot-group">
          {/* 注射は院内・院外と用法を持たない（デジカルの注射は回数だけ）。保存済みの値は消さずに残す */}
          {injection ? null : editable ? (
            <select aria-label="院内・院外" className="input rp-route" onChange={(event) => setShared({ route: event.target.value })} value={head.route || "outside"}>
              <option value="outside">院外</option>
              <option value="inside">院内</option>
            </select>
          ) : <span className="rp-route-static">{head.route === "inside" ? "院内" : "院外"}</span>}
          {TOPICAL_KINDS.has(head.kind) || head.eye ? (
            <EyeSegment ariaLabel="処方の眼" editable={editable} missing={TOPICAL_KINDS.has(head.kind) && !head.eye} onChange={(eye) => setShared({ eye })} value={head.eye} />
          ) : null}
          {injection ? null : <UsagePill editable={editable} invalid={Boolean(problemOf("usage") || problemOf("timesPerDay"))} onChange={setShared} row={head} />}
        </span>
        {/* 日数（注射は回数）〜削除は 2 つ目のかたまり（狭いときは 2 段目にまとめて落ちる） */}
        <span className="rp-foot-group is-tail">
          <label className="rp-days">
            {injection ? <span>{INJECTION_COUNT_LABEL}</span> : null}
            {editable ? (
              <NumberField
                aria-describedby={problemOf("days") ? `rx-err-${group.rpId}-days` : undefined}
                aria-label={injection ? INJECTION_COUNT_LABEL : "日数"}
                className={`input input-num rp-days-input${problemOf("days") ? " is-invalid" : ""}`}
                integer={injection}
                max={RX_RANGES.days.max}
                min={RX_RANGES.days.min}
                onCommit={(value) => (injection ? setInjectionCount(value) : setShared({ days: value }))}
                value={injection ? head.days ?? head.quantity : head.days}
              />
            ) : <span>{(injection ? head.days ?? head.quantity : head.days) ?? "—"}</span>}
            <span>{injection ? "回" : "日"}</span>
          </label>
          {editable && !injection && head.days && rows.filter((row) => row.kind !== "comment" && row.kind !== "injection").length > group.items.length ? (
            <button className="btn btn-chip rp-days-all" onClick={() => setAllDays(head.days)} title="すべての処方の日数をこの日数にそろえる" type="button">一括反映</button>
          ) : null}
          {carried && editable ? (
            <button className="btn btn-chip" onClick={() => { setShared({}); setOpen(false); }} title="この束を今回の処方として確認します" type="button">継続</button>
          ) : null}
          {editable && !needsReview && !selected ? (
            <button aria-label={`Rp${number}を1行にする`} className="col-tool rp-collapse" onClick={() => setOpen(false)} title="1 行の表示に畳む" type="button"><ChevronIcon dir="up" size={14} /></button>
          ) : null}
          {editable ? <button aria-label={`Rp${number}を削除`} className="col-tool rp-delete" onClick={removeGroup} title="この束を削除" type="button"><TrashIcon /></button> : null}
        </span>
        {problemOf("days") || problemOf("usage") || problemOf("timesPerDay") || problemOf("route") || problemOf("eye") ? (
          <span className="rp-field-error" id={`rx-err-${group.rpId}-days`} role="alert">{problemOf("days") || problemOf("usage") || problemOf("timesPerDay") || problemOf("route") || problemOf("eye")}</span>
        ) : null}
      </div>
      {commentOpen ? <RpCommentDialog kind="rx" onAdd={({ text, scope }) => { addComment(scope, text); setCommentOpen(false); }} onCancel={() => setCommentOpen(false)} /> : null}
    </div>
  );
}

export function EyeSegment({ value, onChange, editable, ariaLabel, missing = false, choices = EYE_CHOICES }) {
  if (!editable) return <span className={`rp-eye-static${missing ? " is-missing" : ""}`}>{value ? EYE_LABELS[value] || PLAN_ITEM_EYE_LABELS[value] : "眼 未指定"}</span>;
  return (
    <span aria-label={ariaLabel} className={`segmented rp-eye${missing ? " is-missing" : ""}`} role="group">
      {choices.map(([key, label]) => (
        <button aria-pressed={value === key} key={key} onClick={() => onChange(value === key ? "" : key)} type="button">{label}</button>
      ))}
    </span>
  );
}

// 用法のピル（デジカルの「用法を選択してください」）。押すと 1 日の回数と用法の候補、自由入力。
function UsagePill({ row, onChange, editable, invalid = false }) {
  const text = [row.timesPerDay ? `1日${row.timesPerDay}回` : "", row.usage || ""].filter(Boolean).join(" ");
  if (!editable) return <span className="usage-pill is-static">{text || "用法なし"}</span>;
  return (
    <details className="more-menu usage-menu">
      {/* 未入力はデジカルと同じく目立つ色のボタン（押すと選べる） */}
      <summary aria-invalid={invalid ? "true" : undefined} aria-label="用法" className={`usage-pill${text ? "" : " is-empty is-missing"}${invalid ? " is-invalid" : ""}`}>{text || "用法を選んでください"}</summary>
      <div className="more-menu-list usage-list">
        <div aria-label="1日の回数" className="usage-times" role="group">
          {[1, 2, 3, 4, 5, 6].map((times) => (
            <button aria-pressed={row.timesPerDay === times} className="btn btn-chip" key={times} onClick={(event) => { closeMenu(event); onChange({ timesPerDay: row.timesPerDay === times ? null : times }); }} type="button">{times}回</button>
          ))}
        </div>
        <div className="usage-choices">
          {COMMON_USAGES.map((usage) => (
            <button aria-pressed={row.usage === usage} className="btn btn-chip" key={usage} onClick={(event) => { closeMenu(event); onChange({ usage }); }} type="button">{usage}</button>
          ))}
        </div>
        <input aria-label="用法（自由入力）" className="input" maxLength={120} onChange={(event) => onChange({ usage: event.target.value })} placeholder="自由入力" value={row.usage || ""} />
      </div>
    </details>
  );
}

function OrderGroup({ group, content, update, editable, selected, onSelect, pointsOf = () => null, invalid = null, justAdded = false }) {
  const rows = content.orders || [];
  const [commentOpen, setCommentOpen] = useState(false);
  const indexes = new Set(group.rows.map((item) => item.index));
  const setRow = (index, patch) => update(["orders", index], { ...rows[index], ...patch });
  const removeRow = (index) => update(["orders"], rows.filter((_, rowIndex) => rowIndex !== index));
  function addComment(scope, text = "") {
    const rpId = group.legacy ? newRpId() : group.rpId;
    const base = group.legacy ? setRows(rows, (_, index) => indexes.has(index), { rpId }) : rows;
    const last = Math.max(...indexes);
    const orderId = `ord_${Date.now().toString(36)}c`;
    update(["orders"], [...base.slice(0, last + 1), { orderId, kind: "comment", rpId, text, scope }, ...base.slice(last + 1)]);
  }
  return (
    <div
      aria-label="検査・処置"
      className={`rp-group is-order${selected ? " is-selected" : ""}${justAdded ? " is-just-added" : ""}`}
      data-rp={group.rpId}
      onClick={(event) => { if (editable && !event.target.closest("input, select, button, summary, textarea, a, details")) onSelect(); }}
      role="group"
    >
      <ul className="rp-rows">
        {group.rows.map(({ row, index }) => {
          if (row.kind === "comment") {
            return (
              <li className="rp-row is-comment" key={row.orderId}>
                <span aria-hidden="true" className="rp-comment-mark">※</span>
                {editable ? (
                  <input aria-label="コメント" className="input rp-comment-input" maxLength={200} onChange={(event) => setRow(index, { text: event.target.value })} placeholder="コメント（例: 両側）" value={row.text || ""} />
                ) : <span className="rp-comment-text">{row.text}</span>}
                <span className="rp-comment-scope">{row.scope === "chart" ? "カルテのみ" : "レセプト"}</span>
                {editable ? <button aria-label={`コメント「${row.text}」を削除`} className="rp-x" onClick={() => removeRow(index)} type="button"><CloseIcon size={14} /></button> : null}
              </li>
            );
          }
          const status = row.status || "planned";
          // 保存で API に弾かれた行（content.orders.N.*）は赤く囲み、理由を添える
          const problem = invalid?.field?.startsWith(`orders.${index}.`) ? invalid.message || "値を確認してください。" : "";
          return (
            <li aria-invalid={problem ? "true" : undefined} className={`rp-row order-row is-${status}${problem ? " is-invalid" : ""}`} key={row.orderId}>
              <RpBadgeMenu className="is-order" editable={editable} label={ORDER_BADGES[row.kind] || "検査"}>
                <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); setCommentOpen(true); }} type="button">コメントを追加（探す・記載先を選ぶ）…</button>
                <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); addComment("free"); }} type="button">コメントを追加（レセプトに載せる）</button>
                <button className="btn btn-ghost" onClick={(event) => { closeMenu(event); addComment("chart"); }} type="button">コメントを追加（カルテのみ）</button>
                {status === "planned" && !row.statusChangedBy ? (
                  <button className="btn btn-ghost danger-text" onClick={(event) => { closeMenu(event); removeRow(index); }} type="button">削除</button>
                ) : null}
              </RpBadgeMenu>
              <span className="rp-name" title={row.procedureCode ? `診療行為コード ${row.procedureCode}` : undefined}>{row.name || row.code}</span>
              {pointsLabel(pointsOf(row.procedureCode)) ? <span className="rp-points">{pointsLabel(pointsOf(row.procedureCode))}</span> : null}
              {row.sourceEncounterId ? <span className="tag rp-plan-tag" title="前回の診療予定から入った項目です">前回予定</span> : null}
              {row.eye || editable ? <EyeSegment ariaLabel={`${row.name}の眼`} editable={editable} onChange={(eye) => setRow(index, { eye })} value={row.eye} /> : null}
              <span className="rp-status">
                <span className={`tag order-status-${status}`}>{ORDER_STATUS_LABELS[status]}</span>
                {row.statusChangedBy ? <span className="muted small">{row.statusChangedBy.displayName} {formatTime(row.statusChangedAt)}</span> : null}
              </span>
              {editable ? (
                <span className="rp-status-actions">
                  {status !== "performed" ? <button className="btn btn-chip" onClick={() => setRow(index, { status: "performed" })} type="button">実施</button> : null}
                  {status === "planned" ? <button className="btn btn-chip" onClick={() => setRow(index, { status: "cancelled" })} type="button">取消</button> : null}
                  {status !== "planned" ? <button className="btn btn-chip" onClick={() => setRow(index, { status: "planned" })} type="button">予定に戻す</button> : null}
                </span>
              ) : null}
              {problem ? <span className="rp-field-error" role="alert">{problem}</span> : null}
            </li>
          );
        })}
      </ul>
      {commentOpen ? <RpCommentDialog kind="order" onAdd={({ text, scope }) => { addComment(scope, text); setCommentOpen(false); }} onCancel={() => setCommentOpen(false)} /> : null}
    </div>
  );
}

// 次回予定（トプコンの診療予定: 項目 × 部位）と次回の受診時期。次回のカルテで「前回予定」の検査として入る。
// presets: 院の次回予定の組み合わせ（lib/presets.js の clinicPresets）。渡さなければ既定。
export function NextPlan({ content, update, editable, catalog, encounterDate, suggestion, bookAction, presets = null }) {
  const planPresets = presets || defaultPresets();
  const nextVisit = content.nextVisit || {};
  const items = nextVisit.planItems || [];
  const weeks = nextVisit.intervalWeeks;
  const nextDate = weeks ? addDays(encounterDate, Math.round(weeks * 7)) : "";
  // 次回の日が休診日・祝日なら注意を出す（施設管理の診療時間）
  const closedNote = closedDayNotice(useClinicSchedule(), nextDate);
  const [code, setCode] = useState("");
  const setItems = (next) => update(["nextVisit", "planItems"], next);
  const addPreset = (presetId) => setItems(mergePlanItems(items, planItemsFromPreset(presetId, { catalog, presets: planPresets })));
  const addItem = () => {
    const item = catalog.find((entry) => entry.code === code);
    if (!item) return;
    setItems(mergePlanItems(items, [{ code: item.code, name: item.name, eye: item.requiresEye === false ? "none" : "ou" }]));
    setCode("");
  };
  // 次回は「次回 ［4］週後 ［検査▾］」の 1 行。検査の表・部位の一括・プリセット・追加・メモは［検査▾］を押すと下に開く
  const [examOpen, setExamOpen] = useState(false);
  const itemText = items.map((item) => `${item.name || item.code}${item.eye && item.eye !== "none" ? `（${PLAN_ITEM_EYE_LABELS[item.eye]}）` : ""}`).join("・");
  const showSuggestion = editable && suggestion && suggestion.intervalWeeks !== weeks && !(suggestion.basis === "default" && weeks);
  return (
    <div className="rp-group is-plan" id="sec-next-visit">
      <div className="rp-plan-head">
        <span className="rp-badge is-plan">予定</span>
        <strong>次回</strong>
        <label className="inline-field">
          {editable ? <input aria-label="次回まで（週）" className="input input-num input-short" inputMode="decimal" min="0" onChange={(event) => update(["nextVisit", "intervalWeeks"], parseNumber(event.target.value))} type="number" value={weeks ?? ""} /> : <span>{weeks ?? "—"}</span>}
          <span>週後</span>
        </label>
        {/* 候補は押すとそのまま入る（候補と採用を 1 つにした） */}
        {showSuggestion ? (
          <button className="link-button small plan-suggest" onClick={() => update(["nextVisit", "intervalWeeks"], suggestion.intervalWeeks)} title={`${suggestion.explanation}（押すと入れます）`} type="button">候補 {suggestion.intervalWeeks}週</button>
        ) : null}
        {editable ? (
          <button aria-controls="next-plan-exams" aria-expanded={examOpen} className="btn btn-chip plan-exam-toggle" onClick={() => setExamOpen(!examOpen)} title={[itemText, nextVisit.note].filter(Boolean).join("\n") || "次回の検査を選ぶ"} type="button">
            検査{items.length ? ` ${items.length}` : ""}<ChevronIcon dir={examOpen ? "up" : "down"} size={12} />
          </button>
        ) : items.length ? <span className="small plan-exam-text">検査 {itemText}</span> : null}
        {nextDate ? <span className="muted small">{formatShortDate(nextDate)}</span> : null}
        {closedNote ? <span className="rp-plan-closed" role="status">{closedNote}</span> : null}
        {bookAction}
      </div>
      <CarriedMark content={content} editable={editable} keys={["nextVisit"]} label="次回" update={update} />
      {!editable && nextVisit.note ? <p className="small">{nextVisit.note}</p> : null}
      {editable && examOpen ? (
        <div aria-label="次回の診療予定" className="plan-items plan-exam-panel" id="next-plan-exams" role="group">
          {items.length ? (
            <table className="plan-table">
              <thead>
                <tr><th scope="col">診療項目</th><th scope="col">部位</th><th aria-label="削除" scope="col" /></tr>
              </thead>
              <tbody>
                {items.map((item, index) => (
                  <tr key={`${item.code || item.name}-${index}`}>
                    <td>{item.name || item.code}</td>
                    <td>
                      <EyeSegment
                        ariaLabel={`${item.name || item.code}の部位`}
                        choices={PLAN_EYES.map((eye) => [eye, PLAN_ITEM_EYE_LABELS[eye]])}
                        editable={editable}
                        onChange={(eye) => setItems(items.map((entry, entryIndex) => (entryIndex === index ? { ...entry, eye: eye || "none" } : entry)))}
                        value={item.eye || "none"}
                      />
                    </td>
                    <td><button aria-label={`${item.name || item.code}を予定から削除`} className="rp-x" onClick={() => setItems(items.filter((_, entryIndex) => entryIndex !== index))} type="button"><CloseIcon size={14} /></button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="muted small">次回の検査予定はありません。</p>}
          {items.length ? (
            <div aria-label="部位を一括で変える" className="plan-all" role="group">
              {PLAN_EYES.map((eye) => (
                <button className="btn btn-chip" key={eye} onClick={() => setItems(setPlanItemsEye(items, eye))} type="button">すべて{PLAN_ITEM_EYE_LABELS[eye]}</button>
              ))}
            </div>
          ) : null}
          <div aria-label="予定のプリセット" className="plan-presets" role="group">
            {planPresets.map((preset) => (
              <button className="btn btn-chip" key={preset.presetId} onClick={() => addPreset(preset.presetId)} type="button">{preset.label}</button>
            ))}
          </div>
          <div className="add-row plan-add">
            <select aria-label="予定に足す検査" className="input grow" onChange={(event) => setCode(event.target.value)} value={code}>
              <option value="">検査・処置を選ぶ</option>
              {catalog.map((item) => <option key={item.code} value={item.code}>{item.name}</option>)}
            </select>
            <button className="btn btn-ghost" disabled={!code} onClick={addItem} type="button">予定に追加</button>
          </div>
          <input aria-label="次回のメモ" className="input rp-plan-note" maxLength={200} onChange={(event) => update(["nextVisit", "note"], event.target.value)} placeholder="メモ（例: 視野検査予定）" value={nextVisit.note || ""} />
        </div>
      ) : null}
    </div>
  );
}
