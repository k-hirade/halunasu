"use client";

import { printableStaffName } from "@halunasu/eye-core";
import { parseLetter } from "../lib/letter";
import { recipientLines } from "../lib/paper";
import { ageOn, formatDate, formatEraDate, SEX_LABELS } from "../lib/format";

// 文書の紙面。印刷ページと編集画面の右のプレビューで同じ部品を使う。
// 本文の【見出し】ごとに表の行として描く（表示だけの処理。保存する本文は変えない）。
// 【】の見出しがない本文は、1つの段落としてそのまま出す。
// printNames（memberId → 印刷用の氏名）があれば署名にそれを使う。なければ表示名から役割の括弧を除いて出す。
// settings（帳票設定）: 宛名の敬称の既定・印の欄の有無・紙の下の一言。渡さなければ従来どおり。
export function LetterSheet({ document, showEmpty = false, printNames = {}, settings = null }) {
  const patient = document.patientSnapshot || {};
  const recipient = document.recipient || {};
  const sender = document.sender || {};
  const age = ageOn(patient.birthDate, document.issueDate || undefined);
  const { preamble, sections } = parseLetter(document.body);
  // 差出人の医師はカルテの担当医（schemaVersion 2 以降）。下書きにも出す。
  // それより前の文書は作成者が入っているので、確定済みは従来どおり確定した医師を出す。
  const finalizer = document.status === "finalized" && Number(document.schemaVersion || 1) < 2 ? document.finalizedBy || null : null;
  const doctorName = finalizer
    ? (finalizer.memberId && printNames[finalizer.memberId]) || printableStaffName(finalizer.displayName || sender.doctorName || "")
    : (sender.memberId && printNames[sender.memberId]) || printableStaffName(sender.doctorName || "");
  const birth = patient.birthDate ? `${formatEraDate(patient.birthDate) || formatDate(patient.birthDate)}生${age === null ? "" : `（${age}歳）`}` : "";
  // 敬称の既定（帳票設定）は下書きだけに使う。確定済みの文書は確定したときと同じ紙にする
  const address = recipientLines({ ...recipient, honorific: recipient.honorific || (document.status === "finalized" ? "" : settings?.defaultHonorific) || "" });
  const to = address.to;
  return (
    <div className="letter-sheet">
      {/* 編集画面ではページの見出しと重なるので、紙面の表題は見出し要素にしない */}
      <p className="ls-title">{document.title}</p>
      <div className="ls-top">
        <div className="ls-to">
          <p className={`ls-to-inst${to ? "" : " is-blank"}`}>{to || "　"}{to && address.toSuffix ? ` ${address.toSuffix}` : ""}</p>
          {address.person === null ? null : (
            <p className="ls-to-doctor">
              {address.person ? address.person : <span className="ls-blank-line">　</span>}{address.suffix ? ` ${address.suffix}` : ""}
            </p>
          )}
        </div>
        <p className="ls-date">{formatJapaneseDate(document.issueDate)}</p>
      </div>
      {/* 紹介元（様式11）: 医療機関名、所在地・電話、診療科、医師 */}
      <div className="ls-from">
        <p className="ls-facility">{sender.facilityName || (showEmpty ? <span className="ls-missing">医療機関名 未記入</span> : "")}</p>
        {sender.address ? <p>{sender.address}</p> : null}
        {sender.phone || sender.fax ? <p>{[sender.phone ? `TEL ${sender.phone}` : "", sender.fax ? `FAX ${sender.fax}` : ""].filter(Boolean).join("　")}</p> : null}
        {sender.department ? <p>{sender.department}</p> : null}
        <p className="ls-sign">
          <span>医師</span>
          <span className="ls-sign-name">{doctorName || (showEmpty ? <span className="ls-missing">確定した医師が入ります</span> : "")}</span>
          {settings?.letterSeal === false ? null : <span aria-label="押印欄" className="ls-seal">印</span>}
        </p>
      </div>
      {preamble ? <p className="ls-preamble">{preamble}</p> : null}
      <table className="ls-grid">
        <colgroup><col className="ls-col-head" /><col /></colgroup>
        <tbody>
          <tr>
            <th scope="row">患者氏名</th>
            <td>
              <strong>{patient.displayName}</strong>
              {patient.displayNameKana ? <span className="ls-kana">（{patient.displayNameKana}）</span> : null}
              {SEX_LABELS[patient.sex] && patient.sex !== "unknown" ? <span className="ls-patient-meta"><span>性別 {SEX_LABELS[patient.sex]}</span></span> : null}
            </td>
          </tr>
          {birth ? (
            <tr>
              <th scope="row">生年月日</th>
              <td>{birth}</td>
            </tr>
          ) : null}
          {patient.address || patient.phone || showEmpty ? (
            <tr>
              <th scope="row">住所</th>
              <td>
                {patient.address || (showEmpty ? <span className="ls-blank-note">（患者情報に住所がありません）</span> : "")}
                {patient.phone ? <span className="ls-patient-meta"><span>電話 {patient.phone}</span></span> : null}
              </td>
            </tr>
          ) : null}
          {sections.map((section) => {
            const empty = !section.text.trim();
            if (empty && !showEmpty) return null;
            return (
              <tr className={empty ? "is-empty" : ""} key={`${section.line}-${section.heading}`}>
                <th scope="row">{section.heading}{section.note ? <span className="ls-note">{section.note}</span> : null}</th>
                <td>{empty ? <span className="ls-missing">未入力</span> : section.text}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {settings?.footerNote ? <p className="ls-footer-note">{settings.footerNote}</p> : null}
      {document.contentHash ? (
        <p className="ls-meta">文書ID {document.documentId} ・ 内容ハッシュ（改ざん検知用） {document.contentHash.slice(0, 16)}</p>
      ) : null}
    </div>
  );
}

// 紙の日付は和暦（令和8年11月21日）。明治より前は西暦の年月日。
export function formatJapaneseDate(iso) {
  if (!iso) return "";
  const [year, month, day] = iso.slice(0, 10).split("-").map(Number);
  return formatEraDate(iso) || `${year}年${month}月${day}日`;
}
