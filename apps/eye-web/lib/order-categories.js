// オーダー欄（右）の区分に、院内の検査・処置と学習リストの束を振り分ける。描画から切り離した小道具（node のテストから読む）。
// - 1 つの項目は 1 つの区分にだけ出す（硝子体内注射は「注射」。処置には出さない）。
// - 学習リストの束は、診療行為マスターの区分（A 診察・D 検査・E 画像・G 注射・J 処置・K 手術）で分ける。
//   マスターの区分がまだ引けていない行・院内カタログの行は、カタログの区分か行の種類（検査・処置）で分ける。

const SECTION_CATEGORIES = Object.freeze({ A: "consult", D: "exam", E: "imaging", G: "injection", J: "procedure", K: "surgery" });
// 院内カタログで、種類（検査・処置）と別の区分に出す項目
const CATALOG_CATEGORY_OVERRIDES = Object.freeze({ ivi: "injection" });

export function orderCatalogCategory(item = {}) {
  return CATALOG_CATEGORY_OVERRIDES[item.code] || (item.kind === "procedure" ? "procedure" : "exam");
}

// 束の区分。sectionOf(procedureCode) はマスターの区分（"D256" など）か ""。
export function learnedOrderCategory(bundle = {}, { catalog = [], sectionOf = () => "" } = {}) {
  const row = (bundle.rows || []).find((item) => item.kind !== "comment");
  if (!row) return "";
  const section = row.procedureCode ? String(sectionOf(row.procedureCode) || "") : "";
  if (SECTION_CATEGORIES[section.charAt(0)]) return SECTION_CATEGORIES[section.charAt(0)];
  const entry = row.code ? catalog.find((item) => item.code === row.code) : null;
  if (entry) return orderCatalogCategory(entry);
  if (CATALOG_CATEGORY_OVERRIDES[row.code]) return CATALOG_CATEGORY_OVERRIDES[row.code];
  return row.kind === "procedure" ? "procedure" : "exam";
}
