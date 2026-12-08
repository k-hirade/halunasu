import { strict as assert } from "node:assert";
import test from "node:test";
import { guardVoiceDraftRepeats, voiceTextSimilarity } from "../src/index.js";

test("繰り返しの見張り: 今の記載と同じ文は外す。Do カルテなら前回の記載と同じ文も外す", () => {
  const fields = {
    plan: { current: "", previous: "ラタノプロスト両眼1日1回継続。" },
    chiefComplaint: { current: "右眼のかすみ", previous: "" },
    findings: { current: "", previous: "眼圧 右18 左16" }
  };
  const draft = {
    plan: { add: "ラタノプロスト両眼 1日1回 継続。右眼にチモロール1日2回を追加。", conflicts: [], unchanged: false, evidence: [3] },
    chiefComplaint: { add: "右眼のかすみ。2週間前から。", conflicts: [], unchanged: false, evidence: [1] },
    findings: { add: "眼圧 右22 左16。", conflicts: [], unchanged: false, evidence: [2] }
  };
  // Do でなければ今の記載だけが土台（前回と同じでも残す）
  const plain = guardVoiceDraftRepeats(draft, fields);
  assert.equal(plain.draft.plan.add, draft.plan.add);
  assert.equal(plain.draft.chiefComplaint.add, "2週間前から。");
  assert.deepEqual(plain.removed, [{ field: "chiefComplaint", text: "右眼のかすみ。" }]);
  // Do カルテ: 前回と同じ文も外す。数値が変わった文は残す
  const done = guardVoiceDraftRepeats(draft, fields, { doChart: true });
  assert.equal(done.draft.plan.add, "右眼にチモロール1日2回を追加。");
  assert.equal(done.draft.findings.add, "眼圧 右22 左16。");
  assert.equal(draft.plan.add.startsWith("ラタノプロスト"), true, "the input is not changed");
  // 全部外れた欄は「変更なし」
  const all = guardVoiceDraftRepeats({ plan: { add: "ラタノプロスト両眼1日1回継続。", conflicts: [], unchanged: false, evidence: [] } }, fields, { doChart: true });
  assert.equal(all.draft.plan.add, "");
  assert.equal(all.draft.plan.unchanged, true);
  // 短すぎる文（3 字以下）は比べない
  assert.equal(guardVoiceDraftRepeats({ plan: { add: "継続。", conflicts: [], evidence: [] } }, { plan: { current: "継続" } }).draft.plan.add, "継続。");
  assert.ok(voiceTextSimilarity("眼圧 右18 左16", "眼圧 右22 左16") < 0.85);
});
