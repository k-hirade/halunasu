// 音声の下書きの左右の見張り（guardVoiceDraftSides）: 今の記載が片方の眼だけの欄で、反対の眼だけを書いた文は要確認へ移す
import assert from "node:assert/strict";
import { test } from "node:test";
import { guardVoiceDraftSides, voiceTextSide } from "../src/index.js";

const field = (add, conflicts = []) => ({ add, conflicts, unchanged: false, evidence: [1] });

test("voiceTextSide reads 右 / 左 / R / L / OD / OS and 両", () => {
  assert.equal(voiceTextSide("右眼のかすみ"), "R");
  assert.equal(voiceTextSide("左目が痛い"), "L");
  assert.equal(voiceTextSide("R 0.7"), "R");
  assert.equal(voiceTextSide("OS 0.5"), "L");
  assert.equal(voiceTextSide("ＯＤ 1.0"), "R", "full-width letters");
  assert.equal(voiceTextSide("両眼"), "both");
  assert.equal(voiceTextSide("左右差なし"), "both");
  assert.equal(voiceTextSide("眼圧 右22 左16"), "both");
  assert.equal(voiceTextSide("OCT 撮影。Lasik の相談"), "", "letters inside words are not sides");
  assert.equal(voiceTextSide(""), "");
});

test("a sentence naming only the opposite eye moves from add to the field's conflicts", () => {
  const draft = {
    chiefComplaint: field("右目の霞み。夜に見えにくい。"),
    history: field("左眼は1か月前から。"),
    findings: field("眼圧 右22 左16。"),
    plan: field("左眼にも点眼開始"),
    nextVisit: field("4週後")
  };
  const fields = {
    chiefComplaint: { current: "左眼のかすみ" },
    history: { current: "左眼 視力低下" },
    findings: { current: "右眼充血" },
    plan: { current: "キサラタン 両眼" },
    nextVisit: { current: "" }
  };
  const { draft: guarded, moved } = guardVoiceDraftSides(draft, fields);
  assert.deepEqual(guarded.chiefComplaint, { add: "夜に見えにくい。", conflicts: [{ text: "右目の霞み。", reason: "今の記載（左）と左右が違います" }], unchanged: false, evidence: [1] });
  assert.equal(guarded.history, draft.history, "same side stays");
  assert.equal(guarded.findings, draft.findings, "a sentence with both eyes stays");
  assert.equal(guarded.plan, draft.plan, "a memo with both eyes is not one-sided");
  assert.equal(guarded.nextVisit, draft.nextVisit);
  assert.deepEqual(moved, [{ field: "chiefComplaint", text: "右目の霞み。", side: "R" }]);
  assert.equal(draft.chiefComplaint.add, "右目の霞み。夜に見えにくい。", "the input is not changed");

  // 全部が反対の眼なら add は空、すでにある conflicts は残す。改行で分かれた文も見る
  const all = guardVoiceDraftSides({ findings: field("R 0.4\n右眼の充血", [{ text: "x", reason: "y" }]) }, { findings: { current: "OS 0.5" } }).draft.findings;
  assert.equal(all.add, "");
  assert.deepEqual(all.conflicts.map((item) => item.text), ["x", "R 0.4", "右眼の充血"]);
  assert.deepEqual(guardVoiceDraftSides(draft, null).moved, []);
});
