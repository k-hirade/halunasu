import { createHash } from "node:crypto";
import {
  documentAllergyText,
  documentDiagnoses,
  documentDiagnosisText,
  documentFindingLines,
  documentHistoryText,
  documentIopLine,
  documentVaLine,
  prescriptionLabel
} from "../../../packages/eye-core/src/index.js";
import { formatEraDate } from "../../../packages/eye-contracts/src/index.js";
import { japanDate } from "./dates.js";
import { fillTemplate, templateValues } from "./doc-templates.js";

// 紹介状・返書・診断書。下書きはカルテ・患者プロファイルから差し込んで作り、医師が確定すると変更できなくなる。

export const DOCUMENT_TITLES = Object.freeze({
  referral: "診療情報提供書",
  reply: "返書（診療情報提供書）",
  certificate: "診断書",
  other: "文書"
});

// doctor: 差出人の医師（カルテの担当医。documentDoctor で決める）。{ memberId, displayName, printName }。無ければ空欄にして確定した医師を入れる。
// clinicTemplate: 施設管理の文書雛形（この種類の有効なもの）。あれば初めの本文・表題に使う。
export function buildDocumentDraft({ documentId, orgId, patientSnapshot, patient = null, encounter, profile, facility, type, actor, doctor = null, department = "", clinicTemplate = null, now }) {
  const draft = {
    documentId,
    orgId,
    patientId: patientSnapshot.patientId,
    // 紙に載せる住所・電話（様式11の患者欄）。作成したときの値を残す
    patientSnapshot: { ...patientSnapshot, ...patientContact(patient) },
    encounterId: encounter?.encounterId || "",
    encounterDate: encounter?.encounterDate || "",
    type,
    title: DOCUMENT_TITLES[type],
    recipient: { institution: "", department: "", doctor: "" },
    sender: senderFromFacility(facility, doctor, department),
    body: renderTemplate(type, { encounter, profile }),
    issueDate: japanDate(now),
    status: "draft",
    revision: 1,
    contentHash: "",
    sourceDocumentId: "",
    createdBy: actor,
    updatedBy: actor,
    finalizedBy: null,
    finalizedAt: "",
    createdAt: now,
    updatedAt: now,
    // 2: 差出人の医師はカルテの担当医（下書きにも出す）。1 は作成者を入れ、紙には確定した医師を出していた
    schemaVersion: 2
  };
  if (clinicTemplate?.body?.trim()) {
    draft.body = fillTemplate(clinicTemplate.body, templateValues({ document: draft, encounter, profile }));
    if (clinicTemplate.title) draft.title = clinicTemplate.title;
    draft.templateId = clinicTemplate.templateId || "";
  }
  return draft;
}

// 差出人の医師: 確定した医師 → 受付（予約）の担当医 → カルテを書いた医師 → 作成者（医師のとき）。staff は loadEyeStaff の一覧。
export function documentDoctor({ encounter = null, appointments = [], staff = [], actor = null }) {
  const byId = new Map(staff.map((item) => [item.memberId, item]));
  const isDoctor = (memberId) => (byId.get(memberId)?.eyeRoles || []).includes("doctor");
  const visit = encounter ? appointments.find((item) => item.date === encounter.encounterDate && item.doctorMemberId && item.status !== "cancelled") : null;
  const candidates = [
    encounter?.finalizedBy?.memberId,
    visit?.doctorMemberId,
    isDoctor(encounter?.createdBy?.memberId) ? encounter.createdBy.memberId : "",
    isDoctor(actor?.memberId) ? actor.memberId : ""
  ].filter(Boolean);
  const memberId = candidates[0] || "";
  if (!memberId) return { doctor: null, department: visit?.department || "" };
  const member = byId.get(memberId);
  const fallback = memberId === encounter?.finalizedBy?.memberId ? encounter.finalizedBy : memberId === actor?.memberId ? actor : {};
  return {
    doctor: { memberId, displayName: member?.displayName || fallback.displayName || "", printName: member?.resolvedName || "" },
    department: visit?.department || ""
  };
}

export function applyDocumentUpdate(current, input, { actor, now }) {
  if (current.status === "discarded") throw conflict("この下書きは破棄されています。");
  if (current.status !== "draft") throw conflict("確定済みの文書は変更できません。複製して新しい文書を作ってください。");
  return {
    ...current,
    title: input.title || current.title,
    recipient: input.recipient,
    body: input.body,
    issueDate: input.issueDate || current.issueDate,
    revision: current.revision + 1,
    updatedBy: actor,
    updatedAt: now
  };
}

// signer: 差出人の医師が空のとき（担当医が決まらなかった下書き）に入れる確定した医師 { memberId, displayName, printName }。
export function finalizeDocument(current, { actor, now, signer = null }) {
  if (current.status === "discarded") throw conflict("この下書きは破棄されています。");
  if (current.status !== "draft") throw conflict("この文書はすでに確定しています。");
  if (!current.body.trim()) {
    const error = new Error("本文が空のため確定できません。");
    error.name = "ValidationError";
    error.statusCode = 400;
    error.field = "body";
    throw error;
  }
  const sender = current.sender?.doctorName || !signer ? current.sender : { ...current.sender, doctorName: signer.printName || signer.displayName || "", memberId: signer.memberId || "" };
  return {
    ...current,
    sender,
    status: "finalized",
    contentHash: createHash("sha256").update(JSON.stringify([current.title, current.recipient, current.body, current.issueDate])).digest("hex"),
    revision: current.revision + 1,
    finalizedBy: actor,
    finalizedAt: now,
    updatedBy: actor,
    updatedAt: now
  };
}

// 下書きの破棄。一度も確定していない下書きだけを対象にし、記録は消さずに status を "discarded" にする
// （一覧には出さない。会計連携は確定文書しか見ないので影響しない）。
export function discardDocument(current, { actor, now }) {
  if (current.status === "discarded") throw conflict("この下書きはすでに破棄されています。");
  if (current.status !== "draft" || current.finalizedAt || current.contentHash) throw conflict("確定済みの文書は破棄できません。");
  return {
    ...current,
    status: "discarded",
    revision: current.revision + 1,
    discardedBy: actor,
    discardedAt: now,
    updatedBy: actor,
    updatedAt: now
  };
}

export function duplicateDocument(source, { documentId, actor, now }) {
  if (source.status === "discarded") throw conflict("破棄した下書きは複製できません。");
  return {
    ...source,
    documentId,
    status: "draft",
    revision: 1,
    contentHash: "",
    sourceDocumentId: source.documentId,
    issueDate: japanDate(now),
    createdBy: actor,
    updatedBy: actor,
    finalizedBy: null,
    finalizedAt: "",
    createdAt: now,
    updatedAt: now
  };
}

export function documentSummary(document) {
  return {
    documentId: document.documentId,
    patientId: document.patientId,
    encounterId: document.encounterId,
    type: document.type,
    title: document.title,
    recipient: document.recipient,
    issueDate: document.issueDate,
    status: document.status,
    finalizedAt: document.finalizedAt,
    updatedAt: document.updatedAt
  };
}

// 院内でよく使う紹介先。確定済みの文書の宛先を集計する（新しい順・同じ宛先は1件にまとめる）。
export function summarizeRecipients(documents, { limit = 30 } = {}) {
  const byKey = new Map();
  for (const document of documents) {
    if (document.status !== "finalized") continue;
    const recipient = document.recipient || {};
    const institution = String(recipient.institution || "").trim();
    if (!institution) continue;
    const department = String(recipient.department || "").trim();
    const doctor = String(recipient.doctor || "").trim();
    const key = [institution, department, doctor].join("\u0000");
    const current = byKey.get(key);
    const lastIssueDate = document.issueDate || "";
    if (current) {
      current.count += 1;
      if (lastIssueDate > current.lastIssueDate) current.lastIssueDate = lastIssueDate;
    } else {
      byKey.set(key, { institution, department, doctor, count: 1, lastIssueDate });
    }
  }
  return [...byKey.values()]
    .sort((left, right) => right.lastIssueDate.localeCompare(left.lastIssueDate) || right.count - left.count)
    .slice(0, limit);
}

function senderFromFacility(facility, doctor, department) {
  const address = facility?.address || {};
  return {
    facilityName: facility?.legalName || facility?.displayName || "",
    address: [address.postalCode ? `〒${address.postalCode}` : "", address.prefecture || facility?.prefecture || "", address.city || "", address.line1 || address.street || "", address.line2 || ""]
      .filter(Boolean)
      .join(" "),
    phone: facility?.phone || "",
    fax: facility?.fax || "",
    department: department || "眼科",
    // 紙の署名に使う氏名（印刷用の氏名、なければ表示名から役割の括弧を除いたもの）。memberId は後で印刷用の氏名を引き直すため。
    doctorName: doctor ? doctor.printName || doctor.displayName || "" : "",
    memberId: doctor?.memberId || ""
  };
}

// 患者の住所・電話（platform の contact）。紙に載せる 1 行にする。
export function patientContact(patient) {
  const contact = patient?.contact || {};
  const postal = String(contact.postalCode || "").replace(/[^0-9]/gu, "");
  const zip = postal.length === 7 ? `〒${postal.slice(0, 3)}-${postal.slice(3)}` : postal ? `〒${postal}` : "";
  const line = [contact.prefecture, contact.address1, contact.address2, contact.address3].filter(Boolean).join(" ");
  const result = {};
  const address = [zip, line].filter(Boolean).join(" ");
  if (address) result.address = address;
  if (contact.phone1 || contact.phone2) result.phone = contact.phone1 || contact.phone2;
  return result;
}

export function renderTemplate(type, { encounter, profile }) {
  const content = encounter?.content || {};
  const diagnoses = documentDiagnoses(profile, content).map(documentDiagnosisText);
  const allergies = documentAllergyText(profile);
  const exam = content.exam || {};
  // 部位別の所見のあとに、主訴・所見の自由記載（1B 以降のカルテ）を入れる
  const findings = [
    ...documentFindingLines(content.findings).map((item) => item.text),
    ...(String(content.findingsText || "").trim() ? [String(content.findingsText).trim()] : [])
  ];
  const prescriptions = (content.prescriptions || []).filter((item) => item.name).map(prescriptionLabel);
  // 日付は紙と同じ和暦（令和8年8月4日）
  const examDate = encounter ? formatEraDate(encounter.encounterDate) || encounter.encounterDate : "";
  const examLines = encounter ? [documentVaLine(exam), documentIopLine(exam), ...findings] : [];
  const examBlock = encounter ? [`【検査所見】（${examDate}）`, ...examLines].join("\n") : "【検査所見】\n";
  const list = (items) => (items.length ? items.map((item) => `・${item}`).join("\n") : "・なし");

  if (type === "certificate") {
    return [
      "【傷病名】",
      list(diagnoses),
      "",
      "【付記】",
      "上記の通り診断いたします。",
      "",
      examBlock
    ].join("\n");
  }
  if (type === "reply") {
    return [
      "このたびは患者様をご紹介いただき、誠にありがとうございました。",
      "当院での診察結果を下記の通りご報告いたします。",
      "",
      "【診断】",
      list(diagnoses),
      "",
      examBlock,
      "",
      "【当院での方針】",
      content.plan || "",
      "",
      "今後ともよろしくお願い申し上げます。"
    ].join("\n");
  }
  if (type === "other") return "";
  // 紹介状は診療情報提供書（様式11）の項目と順番: 傷病名・紹介目的・既往歴及び家族歴・症状経過及び検査結果・治療経過・現在の処方・備考
  const course = [content.chiefComplaint, content.history].filter(Boolean);
  return [
    "平素より大変お世話になっております。",
    "下記の患者様をご紹介申し上げます。ご高診のほど、よろしくお願い申し上げます。",
    "",
    "【傷病名】",
    list(diagnoses),
    "",
    "【紹介目的】",
    "",
    "",
    "【既往歴及び家族歴】",
    documentHistoryText(profile) || "特記事項なし",
    "",
    "【症状経過及び検査結果】",
    ...course,
    ...(encounter ? [`検査（${examDate}）`, ...examLines] : []),
    "",
    "【治療経過】",
    "",
    "",
    "【現在の処方】",
    list(prescriptions),
    "",
    "【備考】",
    `アレルギー・副作用歴: ${allergies}`
  ].join("\n");
}

function conflict(message) {
  const error = new Error(message);
  error.name = "ConflictError";
  error.statusCode = 409;
  return error;
}
