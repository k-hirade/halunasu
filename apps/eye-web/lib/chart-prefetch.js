// カルテを開くときに先に読むパス（#102）。各画面の要求と同じ形にする:
// 学習リスト（chart-shared の useLearningList。書ける人だけ）・定期（encounter-editor の loadRegular）・
// 画像（encounter-panels の診療履歴のカード。履歴があるときだけ）
export function chartPrefetchPaths({ encounter, history } = {}, context = null) {
  const paths = [];
  if (context?.canWrite) paths.push("/v1/eye/learning-list");
  if (encounter?.patientId) {
    paths.push(`/v1/eye/patients/${encounter.patientId}/regular-orders?date=${encodeURIComponent(encounter.encounterDate || "")}`);
    if (history?.length) paths.push(`/v1/eye/patients/${history[0].patientId || encounter.patientId}/files`);
  }
  return paths;
}
