// 文書の種類の表示名と、「文書作成」で選ぶ書式（デジカルのファイルタブの［文書作成▾］にあたる）。書式名と、何が自動で入るか。
export const DOCUMENT_TYPE_LABELS = { referral: "紹介状", reply: "返書", certificate: "診断書", other: "その他の文書" };

export const DOCUMENT_TEMPLATES = [
  { type: "referral", label: "紹介状", form: "診療情報提供書", note: "医療機関・患者・傷病名・検査所見・処方・アレルギー" },
  { type: "reply", label: "返書", form: "診療情報提供書（返書）", note: "傷病名・検査所見・方針" },
  { type: "certificate", label: "診断書", form: "診断書", note: "傷病名・検査所見" },
  { type: "other", label: "その他の文書", form: "白紙", note: "宛先と本文だけ" }
];
