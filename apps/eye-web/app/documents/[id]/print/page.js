import { DocumentPrint } from "../../../../components/document-print";
import { safeReturnPath } from "../../../../lib/letter";

export const metadata = { title: "文書の印刷" };

export default async function DocumentPrintPage({ params, searchParams }) {
  const { id } = await params;
  const { from } = (await searchParams) || {};
  return <DocumentPrint documentId={id} returnTo={safeReturnPath(Array.isArray(from) ? from[0] : from)} />;
}
