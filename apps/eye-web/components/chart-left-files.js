"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { closeMenu } from "./chart-shared";
import { inPortal } from "./chart-left-shared";
import { documentHref, useDocumentStart } from "./document-picker";
import { DOCUMENT_TEMPLATES, DOCUMENT_TYPE_LABELS } from "./document-types";
import { useEyeApi } from "./eye-api";
import { EYE_SHORT_LABELS, FILE_KIND_LABELS, FileViewerDialog, isImageFile, revokeObjectUrl, ThumbImage, useFileObjectUrl, useFileUrls } from "./files-panel";
import { formatDate } from "../lib/format";
import { ChevronIcon, PlusIcon, ReloadIcon } from "./chart-icons";

// サムネイルを読み込む画像の数の上限（古いものは「開く」で見る）
const THUMB_LIMIT = 40;

// 左「ファイル」（デジカルのファイルタブ）。上に［文書作成 ▾］［文書雛形 ▾］［⟳］［＋］、下に文書と取り込みファイルを 1 つの一覧（日付の新しい順）。
// 1 件は 2 行（1 行目: 日付・種類・状態、2 行目: 名前・宛先）。画像は左にサムネイルを出す（患者ページと同じ ThumbImage）。
// - 文書作成: 書式（紹介状・返書・診断書…）を選ぶと、カルテの内容を差し込んだ下書きを作って開く。同じ種類の下書きがあれば「続きから」を先に出す。
// - 文書雛形: この患者の過去の文書を雛形にして複製し、今日の日付の下書きとして開く。
// - ＋: 画像・PDF の取り込み。行の［開く］で文書の編集・ファイルの表示、［印刷］は確定済みの文書だけ。
// 文書は開いた画面（このカルテ）を戻り先にして開く（文書の「戻る」「破棄」でカルテへ戻る）。
export function FilesTab({ patientId, encounterId = "", context, onUpload = null, reloadKey = 0 }) {
  const api = useEyeApi();
  const router = useRouter();
  const from = usePathname() || "";
  const objectUrl = useFileObjectUrl();
  const [documents, setDocuments] = useState(null);
  const [files, setFiles] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState(null);
  const canWrite = Boolean(context?.canWriteDocuments);
  const documentStart = useDocumentStart({ patientId, encounterId, documents });

  const load = useCallback(async () => {
    const [docs, stored] = await Promise.all([
      api(`/v1/eye/patients/${patientId}/documents`),
      api(`/v1/eye/patients/${patientId}/files`)
    ]);
    setDocuments(docs.documents || []);
    setFiles(stored.files || []);
  }, [api, patientId]);

  useEffect(() => {
    setError("");
    load().catch((nextError) => setError(nextError.message));
  }, [load, reloadKey]);

  const rows = useMemo(() => {
    if (!documents || !files) return null;
    return [
      ...documents.map((item) => ({ key: `d-${item.documentId}`, kind: "document", date: item.issueDate || "", updatedAt: item.updatedAt || "", item })),
      ...files.map((item) => ({ key: `f-${item.fileId}`, kind: "file", date: item.takenOn || "", updatedAt: item.createdAt || "", item }))
    ].sort((left, right) => right.date.localeCompare(left.date) || right.updatedAt.localeCompare(left.updatedAt));
  }, [documents, files]);
  const pastDocuments = (documents || []).filter((item) => item.status !== "discarded").slice(0, 20);
  const thumbIds = (rows || []).filter((row) => row.kind === "file" && isImageFile(row.item)).slice(0, THUMB_LIMIT).map((row) => row.item.fileId);
  const { urls, failed } = useFileUrls(thumbIds);

  async function reload() {
    setBusy(true);
    setError("");
    try {
      await load();
    } catch (nextError) {
      setError(nextError.message);
    } finally {
      setBusy(false);
    }
  }

  async function fromTemplate(documentId) {
    setBusy(true);
    setError("");
    try {
      const payload = await api(`/v1/eye/documents/${documentId}/duplicate`, { method: "POST", body: {} });
      router.push(documentHref(payload.document.documentId, from));
    } catch (nextError) {
      setError(nextError.message);
      setBusy(false);
    }
  }

  async function openFile(file) {
    try {
      setViewing({ file, url: await objectUrl(file.fileId) });
    } catch (nextError) {
      setError(nextError.message);
    }
  }

  function closeViewer() {
    revokeObjectUrl(viewing?.url);
    setViewing(null);
  }

  const working = busy || documentStart.busy;
  return (
    <div className="cl-files">
      <div className="cl-files-tools">
        {canWrite ? (
          <details className="more-menu cl-menu">
            <summary aria-disabled={working} className="btn btn-chip">{documentStart.busy ? "作成中…" : <>文書作成<ChevronIcon /></>}</summary>
            <div className="more-menu-list cl-menu-list">
              {DOCUMENT_TEMPLATES.map((template) => (
                <button aria-label={`${template.label}を作成`} className="btn btn-ghost cl-menu-item" disabled={working} key={template.type} onClick={(event) => { closeMenu(event); documentStart.start(template.type); }} type="button">
                  <span className="cl-menu-name">{template.label}<span className="muted small"> {template.form}</span></span>
                  <span className="muted small">{template.note}</span>
                </button>
              ))}
              <p className="more-menu-note">{encounterId ? "このカルテの内容を差し込みます。" : "直近の確定カルテの内容を差し込みます。"}同じ種類の下書きがあれば、続きから開けます。</p>
            </div>
          </details>
        ) : null}
        {canWrite ? (
          <details className="more-menu cl-menu">
            <summary aria-disabled={working} className="btn btn-chip">文書雛形<ChevronIcon /></summary>
            <div className="more-menu-list cl-menu-list">
              {pastDocuments.length ? pastDocuments.map((item) => (
                <button aria-label={`${formatDate(item.issueDate)} の${item.title}を雛形にして作成`} className="btn btn-ghost cl-menu-item" disabled={working} key={item.documentId} onClick={(event) => { closeMenu(event); fromTemplate(item.documentId); }} type="button">
                  <span className="cl-menu-name">{item.title}<span className="muted small"> {formatDate(item.issueDate)}</span></span>
                  <span className="muted small">{recipientText(item.recipient) || DOCUMENT_TYPE_LABELS[item.type] || ""}</span>
                </button>
              )) : <p className="more-menu-note">雛形にできる文書がまだありません。</p>}
              <p className="more-menu-note">選んだ文書を写して、今日の日付の下書きを作ります。</p>
            </div>
          </details>
        ) : null}
        <span className="pane-tools-spacer" />
        <button aria-label="ファイルの一覧を読み込み直す" className="btn btn-chip" disabled={working} onClick={reload} title="読み込み直す" type="button"><ReloadIcon /></button>
        {canWrite && onUpload ? <button aria-label="ファイルを取り込む" className="btn btn-chip cl-plus" onClick={onUpload} title="画像・PDF を取り込む" type="button"><PlusIcon /></button> : null}
      </div>
      {error || documentStart.error ? <p className="alert alert-danger small" role="alert">{error || documentStart.error}</p> : null}
      {rows === null ? <p className="loading">読み込み中…</p> : rows.length === 0 ? (
        <p className="empty">文書・ファイルはまだありません。</p>
      ) : (
        <ul aria-label="文書とファイル" className="cl-files-list">
          {rows.map((row) => (row.kind === "document" ? (
            <li className="cl-file-row is-doc" key={row.key}>
              <span aria-hidden="true" className="cl-file-thumb thumb-img is-icon">文書</span>
              <div className="cl-file-main">
                <p className="cl-file-line">
                  <span className="mono">{formatDate(row.date)}</span>
                  <span className="cl-file-kind is-doc">{DOCUMENT_TYPE_LABELS[row.item.type] || "文書"}</span>
                  <span className={`tag ${row.item.status === "finalized" ? "tag-ok" : "tag-draft"}`}>{row.item.status === "finalized" ? "確定" : "下書き"}</span>
                </p>
                <p className="cl-file-line is-name">
                  <Link href={documentHref(row.item.documentId, from)}>{row.item.title}</Link>
                  {recipientText(row.item.recipient) ? <span className="muted small"> {recipientText(row.item.recipient)}</span> : null}
                </p>
              </div>
              <span className="cl-row-actions">
                {row.item.status === "finalized" ? <Link aria-label={`${row.item.title}を印刷`} className="btn btn-chip" href={`/documents/${row.item.documentId}/print`}>印刷</Link> : null}
                <Link aria-label={`${row.item.title}を${row.item.status === "finalized" ? "開く" : "編集"}`} className="btn btn-chip" href={documentHref(row.item.documentId, from)}>{row.item.status === "finalized" ? "開く" : "編集"}</Link>
              </span>
            </li>
          ) : (
            <li className="cl-file-row" key={row.key}>
              <button aria-label={`${row.item.title}の画像を開く`} className="cl-file-thumb thumb" onClick={() => openFile(row.item)} type="button">
                <ThumbImage failed={failed[row.item.fileId]} file={row.item} url={urls[row.item.fileId]} />
              </button>
              <div className="cl-file-main">
                <p className="cl-file-line">
                  <span className="mono">{formatDate(row.date)}</span>
                  <span className="cl-file-kind">{FILE_KIND_LABELS[row.item.kind] || "ファイル"}</span>
                  {row.item.eye ? <span className="muted small">{EYE_SHORT_LABELS[row.item.eye]}</span> : null}
                  <span className="muted small">{row.item.contentType === "application/pdf" ? "PDF" : "画像"}</span>
                </p>
                <p className="cl-file-line is-name">
                  <button className="link-button" onClick={() => openFile(row.item)} type="button">{row.item.title}</button>
                  {row.item.kind === "paper_chart" && !row.item.paper?.reviewedBy ? <span className="muted small"> 要約の確認待ち</span> : null}
                </p>
              </div>
              <span className="cl-row-actions">
                <button aria-label={`${row.item.title}を開く`} className="btn btn-chip" onClick={() => openFile(row.item)} type="button">開く</button>
              </span>
            </li>
          )))}
        </ul>
      )}
      {files?.length ? <p className="cl-files-foot"><Link href={`/patients/${patientId}/images`}>画像を並べて比較 ›</Link></p> : null}
      {documentStart.picker ? inPortal(documentStart.picker) : null}
      {viewing ? inPortal(
        <FileViewerDialog context={context} file={viewing.file} onClose={closeViewer} onSaved={async () => { closeViewer(); await load(); }} url={viewing.url} />
      ) : null}
    </div>
  );
}

// 診療履歴のカードに出す、その日のカルテの画像（小さいサムネイル）。files は患者のファイルの一覧。
// カルテから取り込んだもの（encounterId が同じ）と、カルテに紐づかない同じ日の検査画像を出す。
export function encounterImages(files = [], encounter = {}) {
  return files.filter((file) => isImageFile(file) && (file.encounterId ? file.encounterId === encounter.encounterId : file.takenOn && file.takenOn === encounter.encounterDate));
}

export function HistoryImages({ files = [], urls = {}, failed = {}, onOpen }) {
  if (!files.length) return null;
  return (
    <ul aria-label="この日の画像" className="history-images">
      {files.slice(0, 6).map((file) => (
        <li key={file.fileId}>
          <button aria-label={`${file.title}の画像を開く`} className="thumb" onClick={() => onOpen?.(file)} title={`${file.title}（${FILE_KIND_LABELS[file.kind] || "ファイル"}${file.eye ? ` ${EYE_SHORT_LABELS[file.eye]}` : ""}）`} type="button">
            <ThumbImage failed={failed[file.fileId]} file={file} url={urls[file.fileId]} />
          </button>
        </li>
      ))}
      {files.length > 6 ? <li className="muted small">ほか {files.length - 6}件</li> : null}
    </ul>
  );
}

// 患者の画像（診療履歴のカード用）。一覧とサムネイルの URL、開いた画像の表示窓を持つ。
// サムネイルを読むのは、encounters（表示する履歴）のどれかの日の画像だけ。
export function usePatientImages(patientId, context, encounters = []) {
  const api = useEyeApi();
  const objectUrl = useFileObjectUrl();
  const [files, setFiles] = useState([]);
  const [viewing, setViewing] = useState(null);
  useEffect(() => {
    if (!patientId) return undefined;
    let alive = true;
    api(`/v1/eye/patients/${patientId}/files`).then((payload) => { if (alive) setFiles((payload.files || []).filter(isImageFile)); }).catch(() => {});
    return () => { alive = false; };
  }, [api, patientId]);
  const shown = files.filter((file) => encounters.some((encounter) => encounterImages([file], encounter).length));
  const thumbs = useFileUrls(shown.slice(0, THUMB_LIMIT).map((file) => file.fileId));
  async function open(file) {
    try {
      setViewing({ file, url: await objectUrl(file.fileId) });
    } catch {
      // 開けなかったときは何もしない（一覧はそのまま）
    }
  }
  function close() {
    revokeObjectUrl(viewing?.url);
    setViewing(null);
  }
  const viewer = viewing ? inPortal(<FileViewerDialog context={context} file={viewing.file} onClose={close} onSaved={close} url={viewing.url} />) : null;
  return { files, urls: thumbs.urls, failed: thumbs.failed, open, viewer };
}

function recipientText(recipient = {}) {
  return [recipient?.institution, recipient?.department, recipient?.doctor ? `${recipient.doctor} 先生` : ""].filter(Boolean).join(" ");
}
