import { DocumentEditor } from "../../../components/document-editor";
import { safeReturnPath } from "../../../lib/letter";

export const metadata = { title: "文書" };

// ?from=/encounters/… で開くと、「戻る」「破棄」はその画面（カルテ）へ戻る。なければ患者ページ。
export default async function DocumentPage({ params, searchParams }) {
  const { id } = await params;
  const { from } = (await searchParams) || {};
  return <DocumentEditor documentId={id} returnTo={safeReturnPath(Array.isArray(from) ? from[0] : from)} />;
}
