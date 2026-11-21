import assert from "node:assert/strict";
import { test } from "node:test";
import { NEXT_VISIT_PLAN_PRESETS } from "@halunasu/eye-contracts";
import { clinicPresets, defaultPresets } from "../lib/presets.js";

// 検査依頼・次回予定の組み合わせ: 院の設定があればそれ、なければ eye-contracts の既定を毎回読む（#105）
test("clinic presets fall back to the built-in presets read from the contracts", () => {
  assert.deepEqual(clinicPresets(undefined, "examRequest").map((item) => item.presetId), NEXT_VISIT_PLAN_PRESETS.filter((item) => item.codes.length).map((item) => item.presetId));
  assert.deepEqual(clinicPresets({ examRequest: [], nextVisit: [] }, "nextVisit"), defaultPresets());
  assert.equal(defaultPresets().some((item) => !item.codes.length), false, "consult-only has no button");
  const own = { examRequest: [{ presetId: "epst_1", label: "眼底", codes: ["fundus_dilated"] }, { presetId: "epst_2", label: "止め", codes: ["va"], active: false }], nextVisit: [] };
  assert.deepEqual(clinicPresets(own, "examRequest").map((item) => item.label), ["眼底"]);
  assert.deepEqual(clinicPresets(own, "nextVisit"), defaultPresets());
});
