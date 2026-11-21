"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { isSuspectedDiagnosis } from "@halunasu/eye-contracts";
import { useEyeApi } from "./eye-api";
import { Modal, useChangedSince } from "./modal";
import { PatientPhoto } from "./patient-photo";
import { EYE_LABELS, formatDate, patientLine, todayIso } from "../lib/format";

const ALLERGY_CATEGORY_LABELS = { drug: "薬剤", food: "食物", contrast: "造影剤", latex: "ラテックス", other: "その他" };
const SEVERITY_LABELS = { unknown: "程度不明", mild: "軽度", moderate: "中等度", severe: "重篤" };
// 状態は継続・治癒の 2 つ。疑いは別のチェック（疑いのまま治癒・終了にできる）。
const STATUS_LABELS = { active: "継続", resolved: "治癒・終了" };
const OUTCOME_LABELS = { "": "—", cured: "治癒", discontinued: "中止", transferred: "転医", deceased: "死亡", other: "その他" };

// 患者の帯。アレルギーはどの画面でも必ず見える位置に出す。compact はカルテ・検査画面用の 1 行表示（病名は主病名 1 つ + 「ほか n件」）。
export function PatientBanner({ patient, profile, context, onProfileSaved, actions = null, sub = null, compact = false, leading = null }) {
  const [editing, setEditing] = useState(false);
  const active = (profile?.diagnoses || []).filter((item) => item.status !== "resolved");
  if (compact) active.sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)));
  const shown = compact ? 1 : 4;
  const flags = (
    <div className="patient-banner-flags">
      <AllergyBadge collapsible={compact} profile={profile} />
      <AdverseDrugBadge profile={profile} />
      {active.slice(0, shown).map((item) => (
        <span className={`tag ${isSuspectedDiagnosis(item) ? "tag-warn" : ""}`} key={item.diagnosisId || item.name}>
          {item.primary ? "★" : ""}{EYE_LABELS[item.eye]} {item.name}{isSuspectedDiagnosis(item) ? "（疑い）" : ""}
        </span>
      ))}
      {active.length > shown ? <span className="muted small" title={active.slice(shown).map((item) => item.name).join("、")}>ほか{active.length - shown}件</span> : null}
      {context?.canEditProfile ? (
        <button aria-label="アレルギー・病名" className="btn btn-chip" onClick={() => setEditing(true)} title="アレルギー・病名・既往を編集" type="button">{compact ? "編集" : "アレルギー・病名"}</button>
      ) : null}
    </div>
  );
  return (
    <div className={`patient-banner${compact ? " is-compact" : ""}`}>
      <div className="patient-banner-main">
        <div className="patient-banner-name">
          {leading}
          <PatientPhoto name={patient.displayName} patientId={patient.patientId} size="sm" />
          <h1>{patient.displayName} <span className="kana">{patient.displayNameKana}</span></h1>
          <span className="muted patient-banner-line">{patientLine(patient)}{patient.birthDate ? ` ・ ${formatDate(patient.birthDate)}生` : ""}</span>
          {profile?.contactLensUser ? <span className="tag">CL装用</span> : null}
          {sub}
          {compact ? flags : null}
        </div>
        {compact ? null : flags}
      </div>
      {actions ? <div className="patient-banner-actions">{actions}</div> : null}
      {/* 帯は sticky（z-index で重なりの文脈を作る）の中にあるため、ダイアログは body の直下に描き、ヘッダー・操作帯より手前に出す */}
      {editing ? createPortal(
        <ProfileDialog
          canEditDiagnoses={Boolean(context?.canEditDiagnoses)}
          onCancel={() => setEditing(false)}
          onSaved={(saved) => { setEditing(false); onProfileSaved?.(saved); }}
          patientId={patient.patientId}
          profile={profile}
        />,
        document.body
      ) : null}
    </div>
  );
}

// collapsible: カルテ・検査の 1 行の帯用。長いときは省略して 1 行に収め、押すと全文を出す（もう一度押すと戻す）
export function AllergyBadge({ profile, collapsible = false }) {
  const [open, setOpen] = useState(false);
  if (!profile) return null;
  if (profile.allergies?.length) {
    const severe = profile.allergies.some((item) => item.severity === "severe");
    const text = `アレルギー: ${profile.allergies.map((item) => `${item.substance}${item.reaction ? `（${item.reaction}）` : ""}`).join("、")}`;
    if (collapsible) {
      return (
        <button
          aria-expanded={open}
          className={`allergy-badge is-collapsible${severe ? " is-severe" : ""}${open ? " is-open" : ""}`}
          onClick={() => setOpen(!open)}
          title={open ? "押すと 1 行に戻します" : text}
          type="button"
        >
          {text}
        </button>
      );
    }
    return (
      <span className={`allergy-badge${severe ? " is-severe" : ""}`} role="status">
        {text}
      </span>
    );
  }
  if (profile.noKnownAllergies) return <span className="allergy-badge is-none">アレルギーなし（確認済み）</span>;
  return <span className="allergy-badge is-unknown">アレルギー未確認</span>;
}

// 副作用薬（左「副作用薬等」で登録した薬）。デジカルと同じく注意として、アレルギーの隣に短く出す（2 つまで。残りは「ほか n」と title）。
export function AdverseDrugBadge({ profile, max = 2 }) {
  const drugs = (profile?.adverseDrugs || []).filter((item) => item?.name);
  if (!drugs.length) return null;
  const text = (item) => `${item.name}${item.reaction ? `（${item.reaction}）` : ""}`;
  const full = drugs.map(text).join("、");
  return (
    <span aria-label={`副作用薬: ${full}`} className="allergy-badge adverse-badge" role="status" title={`副作用薬: ${full}`}>
      副作用薬: {drugs.slice(0, max).map((item) => item.name).join("、")}{drugs.length > max ? ` ほか${drugs.length - max}` : ""}
    </span>
  );
}

// カルテの「既往」の行からも同じダイアログを開く（追加の export。患者帯の表示・props は変えていない）。
export function ProfileDialog({ patientId, profile, canEditDiagnoses, onCancel, onSaved }) {
  const api = useEyeApi();
  const [draft, setDraft] = useState(() => ({
    allergies: profile?.allergies || [],
    noKnownAllergies: Boolean(profile?.noKnownAllergies),
    // 古いデータの status "suspected" は「継続中の疑い」として編集する
    diagnoses: (profile?.diagnoses || []).map((item) => (item.status === "suspected" ? { ...item, status: "active", suspected: true } : item)),
    medicalHistory: profile?.medicalHistory || "",
    ophthalmicHistory: profile?.ophthalmicHistory || "",
    contactLensUser: Boolean(profile?.contactLensUser)
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dirty = useChangedSince(draft);

  const setAllergy = (index, patch) => setDraft({ ...draft, allergies: draft.allergies.map((item, i) => (i === index ? { ...item, ...patch } : item)) });
  const setDiagnosis = (index, patch) => setDraft({ ...draft, diagnoses: draft.diagnoses.map((item, i) => (i === index ? { ...item, ...patch } : item)) });

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const payload = await api(`/v1/eye/patients/${patientId}/profile`, {
        method: "PUT",
        body: { ...draft, expectedRevision: profile?.revision || 0 }
      });
      onSaved(payload.profile);
    } catch (nextError) {
      setError(nextError.message);
      setBusy(false);
    }
  }

  return (
    <Modal as="form" busy={busy} className="dialog dialog-wide profile-dialog" dirty={dirty} labelledBy="profile-heading" onClose={onCancel} onSubmit={submit}>
      <h2 id="profile-heading">アレルギー・病名・既往</h2>
      {error ? <p className="alert alert-danger" role="alert">{error}</p> : null}

      <h3>アレルギー・副作用歴</h3>
      <label className="check-line">
        <input checked={draft.noKnownAllergies} disabled={draft.allergies.length > 0} onChange={(event) => setDraft({ ...draft, noKnownAllergies: event.target.checked })} type="checkbox" />
        アレルギー・副作用歴なし（本人に確認済み）
      </label>
      {draft.allergies.map((item, index) => (
        <div className="row-line" key={item.allergyId || index}>
          <select aria-label="分類" className="input" onChange={(event) => setAllergy(index, { category: event.target.value })} value={item.category}>
            {Object.entries(ALLERGY_CATEGORY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <input aria-label="原因" className="input grow" onChange={(event) => setAllergy(index, { substance: event.target.value })} placeholder="原因（薬剤名・成分など）" required value={item.substance} />
          <input aria-label="症状" className="input grow" onChange={(event) => setAllergy(index, { reaction: event.target.value })} placeholder="症状（発疹など）" value={item.reaction} />
          <select aria-label="程度" className="input" onChange={(event) => setAllergy(index, { severity: event.target.value })} value={item.severity}>
            {Object.entries(SEVERITY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <button aria-label="このアレルギーを削除" className="btn btn-chip danger-text" onClick={() => setDraft({ ...draft, allergies: draft.allergies.filter((_, i) => i !== index) })} type="button">削除</button>
        </div>
      ))}
      <button className="btn btn-ghost" onClick={() => setDraft({ ...draft, noKnownAllergies: false, allergies: [...draft.allergies, { category: "drug", substance: "", reaction: "", severity: "unknown" }] })} type="button">アレルギーを追加</button>

      <h3>傷病名{canEditDiagnoses ? "" : "（変更は医師のみ）"}</h3>
      <fieldset className="plain-fieldset" disabled={!canEditDiagnoses}>
        {draft.diagnoses.map((item, index) => (
          <div className="dx-row" key={item.diagnosisId || index}>
            <div className="row-line">
              <label className="inline-field" title="主病名"><input checked={Boolean(item.primary)} onChange={(event) => setDiagnosis(index, { primary: event.target.checked })} type="checkbox" /><span>主</span></label>
              <input aria-label="傷病名" className="input grow" list="common-diagnoses" onChange={(event) => setDiagnosis(index, { name: event.target.value })} placeholder="傷病名" required value={item.name} />
              <select aria-label="眼" className="input" onChange={(event) => setDiagnosis(index, { eye: event.target.value })} value={item.eye}>
                {Object.entries(EYE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <label className="inline-field" title="疑い病名"><input checked={Boolean(item.suspected)} onChange={(event) => setDiagnosis(index, { suspected: event.target.checked })} type="checkbox" /><span>疑い</span></label>
              <select aria-label="状態" className="input" onChange={(event) => setDiagnosis(index, { status: event.target.value, outcome: event.target.value === "resolved" ? (item.outcome || "cured") : "" })} value={item.status}>
                {Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <button aria-label="この傷病名を削除" className="btn btn-chip danger-text" onClick={() => setDraft({ ...draft, diagnoses: draft.diagnoses.filter((_, i) => i !== index) })} type="button">削除</button>
            </div>
            <div className="row-line">
              <label className="inline-field"><span>開始日</span><input className="input" onChange={(event) => setDiagnosis(index, { startDate: event.target.value })} type="date" value={item.startDate || ""} /></label>
              {item.status === "resolved" ? (
                <>
                  <label className="inline-field"><span>終了日</span><input className="input" onChange={(event) => setDiagnosis(index, { endDate: event.target.value })} type="date" value={item.endDate || ""} /></label>
                  <label className="inline-field">
                    <span>転帰</span>
                    <select className="input" onChange={(event) => setDiagnosis(index, { outcome: event.target.value })} value={item.outcome || "cured"}>
                      {Object.entries(OUTCOME_LABELS).filter(([value]) => value).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                </>
              ) : null}
            </div>
          </div>
        ))}
        <button className="btn btn-ghost" onClick={() => setDraft({ ...draft, diagnoses: [...draft.diagnoses, { name: "", eye: "ou", status: "active", startDate: todayIso(), endDate: "", outcome: "", primary: false, note: "" }] })} type="button">傷病名を追加</button>
      </fieldset>

      <h3>既往・その他</h3>
      <label className="check-line"><input checked={draft.contactLensUser} onChange={(event) => setDraft({ ...draft, contactLensUser: event.target.checked })} type="checkbox" />コンタクトレンズ装用者</label>
      <label className="field"><span>眼科既往（手術・外傷など）</span><textarea className="input" onChange={(event) => setDraft({ ...draft, ophthalmicHistory: event.target.value })} rows={2} value={draft.ophthalmicHistory} /></label>
      <label className="field"><span>全身既往・内服</span><textarea className="input" onChange={(event) => setDraft({ ...draft, medicalHistory: event.target.value })} rows={2} value={draft.medicalHistory} /></label>

      <div className="dialog-actions">
        <button className="btn btn-ghost" onClick={onCancel} type="button">キャンセル</button>
        <button className="btn btn-primary" disabled={busy} type="submit">保存</button>
      </div>
    </Modal>
  );
}

export const COMMON_DIAGNOSES = [
  "原発開放隅角緑内障", "正常眼圧緑内障", "原発閉塞隅角緑内障", "高眼圧症", "加齢性白内障", "白内障術後", "後発白内障",
  "糖尿病網膜症", "糖尿病黄斑浮腫", "滲出型加齢黄斑変性", "網膜静脈分枝閉塞症", "網膜剥離", "網膜裂孔", "後部硝子体剥離",
  "アレルギー性結膜炎", "細菌性結膜炎", "流行性角結膜炎", "ドライアイ", "眼精疲労", "近視", "遠視", "乱視", "老視",
  "麦粒腫", "霰粒腫", "飛蚊症", "角膜びらん", "眼瞼下垂", "斜視", "弱視"
];

export function CommonDiagnosesList() {
  return (
    <datalist id="common-diagnoses">
      {COMMON_DIAGNOSES.map((name) => <option key={name} value={name} />)}
    </datalist>
  );
}
