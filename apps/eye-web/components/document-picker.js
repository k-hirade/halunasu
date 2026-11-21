"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useEyeApi } from "./eye-api";
import { Modal } from "./modal";
import { DOCUMENT_TEMPLATES, DOCUMENT_TYPE_LABELS } from "./document-types";
import { formatDate } from "../lib/format";
import { documentHref } from "../lib/letter";

export { documentHref, safeReturnPath } from "../lib/letter";

// 同じ種類の下書き（新しい順）。「続きから」に出す。
export function draftsOf(documents = [], type = "") {
  return documents
    .filter((item) => item.status === "draft" && (!type || item.type === type))
    .sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
}

// 文書の作成を始める。同じ種類の下書きがあれば、すぐには作らず選択の窓（「続きから」が先頭）を開く。
// 戻り値: { start(type), picker（描画する窓。なければ null）, busy, error }
export function useDocumentStart({ patientId, encounterId = "", documents = null }) {
  const api = useEyeApi();
  const router = useRouter();
  const from = usePathname() || "";
  const [picking, setPicking] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const create = useCallback(async (type) => {
    setBusy(true);
    setError("");
    try {
      const payload = await api("/v1/eye/documents", { method: "POST", body: { patientId, encounterId, type } });
      router.push(documentHref(payload.document.documentId, from));
    } catch (nextError) {
      setError(nextError.message);
      setBusy(false);
    }
  }, [api, encounterId, from, patientId, router]);

  const start = useCallback(async (type = "") => {
    if (!type) { setPicking({ type: "" }); return; }
    let list = documents;
    if (!list) {
      try {
        list = (await api(`/v1/eye/patients/${patientId}/documents`)).documents || [];
      } catch {
        list = [];
      }
    }
    if (draftsOf(list, type).length) setPicking({ type });
    else await create(type);
  }, [api, create, documents, patientId]);

  const picker = picking ? (
    <DocumentPickerDialog encounterId={encounterId} onClose={() => setPicking(null)} patientId={patientId} type={picking.type} />
  ) : null;
  return { start, picker, busy, error };
}

// 文書の選択（印刷メニューの「紹介状・診断書などの文書…」・同じ種類の下書きがあるとき）。
// 上に「続きから」（下書き）、下に「新しく作る」（書式）。type を渡すとその種類だけを出す。
export function DocumentPickerDialog({ patientId, encounterId = "", type = "", onClose }) {
  const api = useEyeApi();
  const router = useRouter();
  const from = usePathname() || "";
  const [documents, setDocuments] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    api(`/v1/eye/patients/${patientId}/documents`)
      .then((payload) => { if (alive) setDocuments(payload.documents || []); })
      .catch((nextError) => { if (alive) { setDocuments([]); setError(nextError.message); } });
    return () => { alive = false; };
  }, [api, patientId]);

  async function create(nextType) {
    setBusy(true);
    setError("");
    try {
      const payload = await api("/v1/eye/documents", { method: "POST", body: { patientId, encounterId, type: nextType } });
      router.push(documentHref(payload.document.documentId, from));
    } catch (nextError) {
      setError(nextError.message);
      setBusy(false);
    }
  }

  const drafts = documents ? draftsOf(documents, type) : [];
  const templates = type ? DOCUMENT_TEMPLATES.filter((item) => item.type === type) : DOCUMENT_TEMPLATES;
  const heading = type ? `${DOCUMENT_TYPE_LABELS[type] || "文書"}を作成` : "文書を作成";
  return (
    <Modal busy={busy} className="dialog doc-picker" labelledBy="doc-picker-heading" onClose={onClose}>
      <h2 id="doc-picker-heading">{heading}</h2>
      {error ? <p className="alert alert-danger" role="alert">{error}</p> : null}
      {documents === null ? <p className="loading">読み込み中…</p> : (
        <>
          {drafts.length ? (
            <section aria-labelledby="doc-picker-drafts" className="doc-picker-group">
              <h3 id="doc-picker-drafts">続きから（下書き）</h3>
              <ul className="plain doc-picker-list">
                {drafts.map((item, index) => (
                  <li key={item.documentId}>
                    <button autoFocus={index === 0} className="btn btn-ghost doc-picker-item" disabled={busy} onClick={() => router.push(documentHref(item.documentId, from))} type="button">
                      <span className="doc-picker-name">{item.title}<span className="tag tag-draft">下書き</span></span>
                      <span className="muted small">{[formatDate(item.issueDate), item.recipient?.institution].filter(Boolean).join("　")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <section aria-labelledby="doc-picker-new" className="doc-picker-group">
            <h3 id="doc-picker-new">新しく作る</h3>
            <ul className="plain doc-picker-list">
              {templates.map((template, index) => (
                <li key={template.type}>
                  <button aria-label={`${template.label}を新しく作成`} autoFocus={!drafts.length && index === 0} className="btn btn-ghost doc-picker-item" disabled={busy} onClick={() => create(template.type)} type="button">
                    <span className="doc-picker-name">{template.label}<span className="muted small">{template.form}</span></span>
                    <span className="muted small">{template.note}</span>
                  </button>
                </li>
              ))}
            </ul>
            <p className="muted small">{encounterId ? "このカルテの内容を差し込みます。" : "直近の確定カルテの内容を差し込みます。"}</p>
          </section>
        </>
      )}
      <div className="dialog-actions">
        <button className="btn btn-ghost" disabled={busy} onClick={onClose} type="button">閉じる</button>
      </div>
    </Modal>
  );
}
