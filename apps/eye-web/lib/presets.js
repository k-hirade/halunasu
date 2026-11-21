import { NEXT_VISIT_PLAN_PRESETS } from "@halunasu/eye-contracts";

// 検査の組み合わせ（検査依頼の「＋視・圧」と次回予定のボタン）。kind は "examRequest" か "nextVisit"。
// 院の設定（施設管理の「検査の組み合わせ」= clinic-config の presets）に 1 件でもあればそれ（使うものだけ）、
// なければ既定（eye-contracts の NEXT_VISIT_PLAN_PRESETS）。既定は写さず、ここで毎回読む（名前が変わっても追従する）。
export function clinicPresets(presetsConfig, kind) {
  const own = presetsConfig?.[kind] || [];
  return own.length ? own.filter((item) => item.active !== false && item.codes?.length) : defaultPresets();
}

// 既定の組み合わせ（項目のないもの = 診察のみ は除く）。
export function defaultPresets() {
  return NEXT_VISIT_PLAN_PRESETS.filter((preset) => preset.codes.length);
}
