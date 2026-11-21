// 検査値の登録（検査記録の追加・変更）で、対応する「予定」の検査オーダーが「実施」になる。
import assert from "node:assert/strict";
import { test } from "node:test";
import { addExamRecord, updateExamRecord } from "../src/encounters.js";

const actor = { memberId: "m_ort", displayName: "検査 花子" };

function draftEncounter() {
  return {
    encounterId: "enc_1",
    status: "draft",
    revision: 3,
    createdAt: "2026-10-27T00:00:00.000Z",
    sectionRevisions: { orders: 2 },
    examConfirmations: { od: null, os: null },
    content: {
      exam: { od: {}, os: {} },
      orders: [
        { orderId: "o1", code: "va", name: "視力検査", kind: "exam", eye: "ou", status: "planned" },
        { orderId: "o2", code: "iop_gat", name: "精密眼圧測定（GAT）", kind: "exam", eye: "od", status: "planned" },
        { orderId: "o3", code: "oct_retina", name: "OCT（網膜）", kind: "exam", eye: "ou", status: "planned" },
        { orderId: "o4", code: "iop", name: "眼圧検査", kind: "exam", eye: "os", status: "planned" },
        { orderId: "o5", code: "dilation", name: "散瞳", kind: "procedure", eye: "ou", status: "planned" },
        { orderId: "o6", code: "refraction", name: "屈折検査（他覚）", kind: "exam", eye: "ou", status: "cancelled" }
      ]
    }
  };
}

const statuses = (encounter) => Object.fromEntries(encounter.content.orders.map((order) => [order.orderId, order.status]));

test("registering exam values marks the matching planned exam orders as performed", () => {
  const now = "2026-10-27T01:00:00.000Z";
  const first = addExamRecord(draftEncounter(), {
    expectedRevision: 3,
    at: now,
    values: { vision: { far: { od: { uncorrected: "0.3" } } }, iop: { od: { readings: [{ value: 15 }], method: "nct" } }, refraction: { od: { sphere: -1 } } }
  }, { actor, now, recordId: "exr_1", seedRecordId: "exr_0" });
  // 視力は実施。NCT の値では精密眼圧（GAT）は予定のまま。左眼の眼圧検査は左眼の値が無いので予定のまま。
  // OCT・散瞳（処置）は予定のまま。取消の屈折は取消のまま。
  assert.deepEqual(statuses(first.encounter), { o1: "performed", o2: "planned", o3: "planned", o4: "planned", o5: "planned", o6: "cancelled" });
  const va = first.encounter.content.orders[0];
  assert.equal(va.statusChangedAt, now);
  assert.deepEqual(va.statusChangedBy, { memberId: "m_ort", displayName: "検査 花子" });
  assert.equal(first.encounter.sectionRevisions.orders, first.encounter.revision, "the doctor's open chart sees the order change");

  const later = "2026-10-27T01:10:00.000Z";
  const second = updateExamRecord(first.encounter, "exr_1", {
    expectedRevision: first.encounter.revision,
    values: { vision: { far: { od: { uncorrected: "0.3" } } }, iop: { od: { readings: [{ value: 18 }], method: "goldmann" }, os: { readings: [{ value: 14 }], method: "nct" } } }
  }, { actor, now: later });
  assert.deepEqual(statuses(second.encounter), { o1: "performed", o2: "performed", o3: "planned", o4: "performed", o5: "planned", o6: "cancelled" });
  assert.equal(second.encounter.content.orders[0].statusChangedAt, now, "already performed rows keep their stamp");

  // 値を消しても、実施にした行は予定へ戻さない
  const third = updateExamRecord(second.encounter, "exr_1", { expectedRevision: second.encounter.revision, values: { vision: { far: { od: { uncorrected: "0.4" } } } } }, { actor, now: later });
  assert.equal(statuses(third.encounter).o2, "performed");
});

test("records without matching values leave orders and their revision alone", () => {
  const now = "2026-10-27T01:00:00.000Z";
  const { encounter } = addExamRecord(draftEncounter(), {
    expectedRevision: 3,
    at: now,
    values: { keratometry: { od: { k1: 43.5 } } }
  }, { actor, now, recordId: "exr_1", seedRecordId: "exr_0" });
  assert.deepEqual(statuses(encounter), statuses(draftEncounter()));
  assert.equal(encounter.sectionRevisions.orders, 2);
});
