// 会計連携の改善（2026-11-21 #54 #55 #58 #71 #72）: まとめて連携の受付の扱い、連携を止める条件、
// 同じ日の 2 枚目、CSV の名前、連携の取り消し。
import assert from "node:assert/strict";
import { test } from "node:test";
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "../../../packages/auth-client/src/index.js";
import { createSignedSession } from "../../platform-api/src/auth/session.js";
import { MemoryPlatformStore } from "../../platform-api/src/store/memory-store.js";
import { billingFileName, csvDisposition, handoffBlockedMessage, handoffBlockers, handoffStatus, sameDaySheets } from "../src/billing.js";
import { handleEyeApiRequest } from "../src/server.js";
import { MemoryBlobStore } from "../src/store/blob-store.js";
import { MemoryEyeStore } from "../src/store/memory-store.js";

const NOW = new Date("2026-10-27T01:00:00.000Z");
const DATE = "2026-10-27";

test("bulk handoff marks each waiting-for-checkout reception paid, like the single handoff", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const clerk = await signedHeaders(stores.platformStore, "clerk");
  const first = await createPatient(stores, doctor);
  const second = await createPatient(stores, doctor, { displayName: "別 患者", primaryPatientNumber: "000999" });
  await book(stores, clerk, { patientId: first.patientId, walkIn: true });
  await book(stores, clerk, { patientId: second.patientId, walkIn: true });
  const ids = [];
  for (const patient of [first, second]) {
    const draft = await request(stores, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: DATE, content: closableContent() }, doctor);
    const closed = await request(stores, "POST", `/v1/eye/encounters/${draft.body.encounter.encounterId}/close`, { expectedRevision: 1 }, doctor);
    assert.equal(closed.body.appointment.status, "checkout");
    ids.push(draft.body.encounter.encounterId);
  }
  const bulk = await request(stores, "POST", "/v1/eye/billing/handoffs", { date: DATE, encounterIds: ids }, clerk);
  assert.equal(bulk.statusCode, 201, JSON.stringify(bulk.body));
  assert.deepEqual(bulk.body.appointments.map((item) => item.appointmentMoved), [true, true]);
  assert.match(bulk.body.fileName, /^eye-billing-2026-10-27-まとめ2人-[a-z0-9_]+\.csv$/u);
  const list = (await request(stores, "GET", `/v1/eye/appointments?date=${DATE}`, undefined, clerk)).body.appointments;
  assert.deepEqual(list.map((item) => [item.status, item.billingState]), [["done", "handed_off"], ["done", "handed_off"]], "the bulk handoff leaves the same state as the single one");
});

test("refuses a handoff without a patient number or with an empty prescription quantity, and says where to fix it", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const clerk = await signedHeaders(stores.platformStore, "clerk");
  const numbered = await createPatient(stores, doctor);
  const unnumbered = await createPatient(stores, doctor, { displayName: "番号 なし", primaryPatientNumber: "" });
  assert.equal(unnumbered.primaryPatientNumber || "", "", "the fixture patient has no number");
  const noNumber = await finalized(stores, doctor, unnumbered.patientId, closableContent());
  const noQuantity = await finalized(stores, doctor, numbered.patientId, {
    ...closableContent(),
    prescriptions: [{ kind: "injection", name: "トリアムシノロン注", eye: "od", unit: "" }]
  });
  const day = (await request(stores, "GET", `/v1/eye/billing/day?date=${DATE}`, undefined, clerk)).body;
  const byId = new Map(day.encounters.map((item) => [item.encounterId, item]));
  assert.deepEqual(byId.get(noNumber).blockers.map((item) => [item.code, item.fix]), [["patient_number_missing", "patient"]]);
  assert.deepEqual(byId.get(noQuantity).blockers.map((item) => [item.code, item.fix]), [["quantity_missing", "chart"]]);

  const single = await request(stores, "POST", "/v1/eye/billing/send", { date: DATE, encounterId: noNumber }, clerk);
  assert.equal(single.statusCode, 400);
  assert.match(single.body.message, /番号 なしさん: 患者番号が入っていません。患者情報で患者番号を入れてください。/u);
  const quantity = await request(stores, "POST", "/v1/eye/billing/send", { date: DATE, encounterId: noQuantity }, clerk);
  assert.equal(quantity.statusCode, 400);
  assert.match(quantity.body.message, /数量が空です（トリアムシノロン注）。カルテで数量を入れて/u);
  const bulk = await request(stores, "POST", "/v1/eye/billing/handoffs", { date: DATE, encounterIds: [noNumber, noQuantity] }, clerk);
  assert.equal(bulk.statusCode, 400);
  assert.equal(stores.eyeStore.listBillingHandoffsByDate((await contextOf(stores, clerk)).orgId, DATE).length, 0, "nothing was handed off");
});

test("names the CSV by reception number, patient number and version, and marks a re-handoff", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const clerk = await signedHeaders(stores.platformStore, "clerk");
  const patient = await createPatient(stores, doctor);
  const appointment = await book(stores, clerk, { patientId: patient.patientId, walkIn: true });
  const content = { ...closableContent(), orders: [{ orderId: "o1", code: "vf_static", name: "静的視野検査", kind: "exam", eye: "ou", status: "performed" }] };
  const draft = await request(stores, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: DATE, content }, doctor);
  const id = draft.body.encounter.encounterId;
  const closed = await request(stores, "POST", `/v1/eye/encounters/${id}/close`, { expectedRevision: 1 }, doctor);
  const sent = await request(stores, "POST", "/v1/eye/billing/send", { date: DATE, encounterId: id, appointmentId: appointment.appointmentId }, clerk);
  assert.equal(sent.statusCode, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.fileName, `eye-billing-${DATE}-受付${closed.body.appointment.queueNumber}-患者000123-v1.csv`);

  // 品目を変えて確定し直し、もう一度送る → 版が上がり「再」が付く
  await request(stores, "POST", `/v1/eye/encounters/${id}/amend`, { expectedRevision: closed.body.encounter.revision, reason: "検査の追記" }, doctor);
  const reopened = (await request(stores, "GET", `/v1/eye/encounters/${id}`, undefined, doctor)).body.encounter;
  const patched = await request(stores, "PATCH", `/v1/eye/encounters/${id}`, {
    expectedRevision: reopened.revision,
    sections: { orders: [...reopened.content.orders, { orderId: "o2", code: "iop", name: "眼圧検査", kind: "exam", eye: "ou", status: "performed" }] }
  }, doctor);
  await request(stores, "POST", `/v1/eye/encounters/${id}/finalize`, { expectedRevision: patched.body.encounter.revision }, doctor);
  shiftHandoff(stores, (await contextOf(stores, clerk)).orgId, sent.body.handoff.handoffId, "2026-10-27T00:30:00.000Z");
  const resent = await request(stores, "POST", "/v1/eye/billing/send", { date: DATE, encounterId: id }, clerk);
  assert.equal(resent.statusCode, 201, JSON.stringify(resent.body));
  assert.equal(resent.body.fileName, `eye-billing-${DATE}-受付${closed.body.appointment.queueNumber}-患者000123-v2-再.csv`);

  // 取り直しの CSV も同じ名前（日本語は filename* で渡す）
  const again = await request(stores, "GET", `/v1/eye/billing/handoffs/${resent.body.handoff.handoffId}.csv`, undefined, clerk);
  assert.equal(again.statusCode, 200);
  assert.match(again.headers["content-disposition"], /^attachment; filename="eye-billing-2026-10-27-[a-z0-9_]+\.csv"; filename\*=UTF-8''/u);
  assert.equal(decodeURIComponent(again.headers["content-disposition"].split("UTF-8''")[1]), resent.body.fileName);
  const day = (await request(stores, "GET", `/v1/eye/billing/day?date=${DATE}`, undefined, clerk)).body;
  assert.equal(day.handoffs[0].fileName, resent.body.fileName, "the run list carries the file name for re-saving");
});

test("cancels the last handoff of a chart: back to pending, the paid reception back to checkout", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const clerk = await signedHeaders(stores.platformStore, "clerk");
  const patient = await createPatient(stores, doctor);
  await book(stores, clerk, { patientId: patient.patientId, walkIn: true });
  const draft = await request(stores, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: DATE, content: closableContent() }, doctor);
  const id = draft.body.encounter.encounterId;
  await request(stores, "POST", `/v1/eye/encounters/${id}/close`, { expectedRevision: 1 }, doctor);
  const first = await request(stores, "POST", "/v1/eye/billing/send", { date: DATE, encounterId: id }, clerk);
  const orgId = (await contextOf(stores, clerk)).orgId;
  shiftHandoff(stores, orgId, first.body.handoff.handoffId, "2026-10-27T00:10:00.000Z");
  const second = await request(stores, "POST", "/v1/eye/billing/send", { date: DATE, encounterId: id }, clerk);
  assert.equal(second.statusCode, 201);

  const path = (handoffId) => `/v1/eye/billing/handoffs/${handoffId}/cancel`;
  assert.equal((await request(stores, "POST", path(second.body.handoff.handoffId), { date: DATE, encounterId: id }, await signedHeaders(stores.platformStore, "viewer"))).statusCode, 403);
  assert.equal((await request(stores, "POST", path(first.body.handoff.handoffId), { date: DATE, encounterId: id }, clerk)).statusCode, 409, "only the last handoff can be cancelled");
  const cancelled = await request(stores, "POST", path(second.body.handoff.handoffId), { date: DATE, encounterId: id }, clerk);
  assert.equal(cancelled.statusCode, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.appointmentMoved, true);
  assert.equal(cancelled.body.handoff.cancellations[0].encounterId, id);
  assert.equal((await request(stores, "POST", path(second.body.handoff.handoffId), { date: DATE, encounterId: id }, clerk)).statusCode, 400, "already cancelled");

  // 取り消した回を除くと、その前の連携が最後になる（連携済のまま）。それも取り消すと未連携に戻る
  let day = (await request(stores, "GET", `/v1/eye/billing/day?date=${DATE}`, undefined, clerk)).body;
  assert.equal(day.encounters[0].handoff.state, "handed_off");
  assert.equal(day.encounters[0].handoff.handoffId, first.body.handoff.handoffId);
  assert.equal((await request(stores, "POST", path(first.body.handoff.handoffId), { date: DATE, encounterId: id }, clerk)).statusCode, 200);
  day = (await request(stores, "GET", `/v1/eye/billing/day?date=${DATE}`, undefined, clerk)).body;
  assert.equal(day.encounters[0].handoff.state, "pending");
  const reception = (await request(stores, "GET", `/v1/eye/appointments?date=${DATE}`, undefined, clerk)).body.appointments[0];
  assert.deepEqual([reception.status, reception.billingState], ["checkout", "pending"]);
});

test("marks the second chart of the same day with its number in billing and in the unfinished-chart list", async () => {
  const stores = createStores();
  const doctor = await signedHeaders(stores.platformStore, "doctor");
  const clerk = await signedHeaders(stores.platformStore, "clerk");
  const patient = await createPatient(stores, doctor);
  const other = await createPatient(stores, doctor, { displayName: "別 患者", primaryPatientNumber: "000999" });
  const firstId = await finalized(stores, doctor, patient.patientId, closableContent());
  const second = await request(stores, "POST", "/v1/eye/encounters", { patientId: patient.patientId, encounterDate: DATE, visitType: "revisit" }, doctor);
  const otherId = await finalized(stores, doctor, other.patientId, closableContent());
  // テストの時計は止まっているので、2 枚目を作った時刻を後ろにずらす
  const orgId = (await contextOf(stores, clerk)).orgId;
  const records = stores.eyeStore.encounters.get(orgId);
  records.set(second.body.encounter.encounterId, { ...records.get(second.body.encounter.encounterId), createdAt: "2026-10-27T05:00:00.000Z" });
  const day = (await request(stores, "GET", `/v1/eye/billing/day?date=${DATE}`, undefined, clerk)).body;
  assert.deepEqual(day.encounters.find((item) => item.encounterId === firstId).sheet, { index: 1, total: 2 });
  assert.equal(day.encounters.find((item) => item.encounterId === otherId).sheet, null, "a single chart has no number");
  assert.deepEqual(day.drafts.find((item) => item.encounterId === second.body.encounter.encounterId).sheet, { index: 2, total: 2 });
  assert.ok(day.drafts[0].createdAt);
  const worklist = (await request(stores, "GET", "/v1/eye/worklist", undefined, doctor)).body;
  const draft = worklist.draftEncounters.find((item) => item.encounterId === second.body.encounter.encounterId);
  assert.deepEqual(draft.sheet, { index: 2, total: 2 });
  assert.ok(draft.createdAt);
});

test("billing helpers: blockers, file names, sheets and cancelled handoffs", () => {
  const base = { encounterId: "e1", patient: { displayName: "見本 花子", primaryPatientNumber: "12" }, items: [] };
  assert.deepEqual(handoffBlockers(base), []);
  assert.deepEqual(handoffBlockers({ ...base, patient: { displayName: "x", primaryPatientNumber: " " } }).map((item) => item.code), ["patient_number_missing"]);
  assert.deepEqual(handoffBlockers({ ...base, items: [{ category: "処方", name: "A", quantity: 0 }, { category: "検査", name: "B", quantity: null }] }), [], "0 is a quantity; exams are counted once");
  assert.deepEqual(handoffBlockers({ ...base, items: [{ category: "注射", name: "C", quantity: "" }] }).map((item) => item.code), ["quantity_missing"]);
  assert.equal(handoffBlockedMessage([base]), "");
  assert.equal(billingFileName({ date: DATE, entries: [{ queueNumber: 3, patientNumber: "A/1", version: 2 }] }), "eye-billing-2026-10-27-受付3-患者A1-v2.csv");
  assert.equal(billingFileName({ date: DATE, entries: [{ queueNumber: null, patientNumber: "", version: 1 }], again: true }), "eye-billing-2026-10-27-v1-再.csv");
  assert.match(csvDisposition("あ.csv", "a.csv"), /filename="a\.csv"; filename\*=UTF-8''%E3%81%82\.csv$/u);
  const sheets = sameDaySheets([
    { encounterId: "b", patientId: "p", encounterDate: DATE, createdAt: "2026-10-27T03:00:00Z" },
    { encounterId: "a", patientId: "p", encounterDate: DATE, createdAt: "2026-10-27T01:00:00Z" },
    { encounterId: "c", patientId: "q", encounterDate: DATE, createdAt: "2026-10-27T01:00:00Z" }
  ]);
  assert.deepEqual([sheets.get("a"), sheets.get("b"), sheets.get("c")], [{ index: 1, total: 2 }, { index: 2, total: 2 }, undefined]);
  const handoffs = [{ handoffId: "h1", createdAt: "1", encounters: [{ encounterId: "e1", itemsFingerprint: "x" }], cancellations: [{ encounterId: "e1" }] }];
  assert.equal(handoffStatus({ encounterId: "e1", itemsFingerprint: "x" }, handoffs).state, "pending", "a cancelled handoff does not count");
});

function shiftHandoff(stores, orgId, handoffId, createdAt) {
  const records = stores.eyeStore.billingHandoffs.get(orgId);
  records.set(handoffId, { ...records.get(handoffId), createdAt });
}

async function finalized(stores, doctor, patientId, content) {
  const draft = await request(stores, "POST", "/v1/eye/encounters", { patientId, encounterDate: DATE, content }, doctor);
  const id = draft.body.encounter.encounterId;
  const done = await request(stores, "POST", `/v1/eye/encounters/${id}/finalize`, { expectedRevision: draft.body.encounter.revision }, doctor);
  assert.equal(done.statusCode, 200, JSON.stringify(done.body));
  return id;
}

function closableContent() {
  return { chiefComplaint: "定期", plan: "経過観察", diagnoses: [{ name: "結膜炎", eye: "od" }] };
}

async function createPatient(stores, headers, overrides = {}) {
  const response = await request(stores, "POST", "/v1/eye/patients", {
    displayName: "眼科 太郎", displayNameKana: "ガンカ タロウ", birthDate: "1950-04-01", sex: "male", primaryPatientNumber: "000123", ...overrides
  }, headers);
  assert.equal(response.statusCode, 201, JSON.stringify(response.body));
  return response.body.patient;
}

async function book(stores, headers, body) {
  const response = await request(stores, "POST", "/v1/eye/appointments", { date: DATE, ...body }, headers);
  assert.equal(response.statusCode, 201, JSON.stringify(response.body));
  return response.body.appointment;
}

async function contextOf(stores, headers) {
  return (await request(stores, "GET", "/v1/eye/context", undefined, headers)).body.context;
}

const ROLE_PROFILES = {
  doctor: { loginId: "eye-doctor", globalRoles: [], productRoles: { eye: ["doctor"] } },
  clerk: { loginId: "eye-clerk", globalRoles: [], productRoles: { eye: ["medical_clerk"] } },
  viewer: { loginId: "eye-viewer", globalRoles: [], productRoles: { eye: ["viewer"] } }
};

function createStores() {
  const counters = new Map();
  const idFactory = (prefix) => {
    const next = (counters.get(prefix) || 0) + 1;
    counters.set(prefix, next);
    return `${prefix}_${String(next).padStart(3, "0")}`;
  };
  const now = () => NOW;
  const platformStore = new MemoryPlatformStore({ now, idFactory, tokenFactory: idFactory });
  const eyeStore = new MemoryEyeStore({ now, idFactory });
  const organization = platformStore.createOrganization({ organizationCode: "Asaoka", displayName: "あさおか眼科" });
  for (const profile of Object.values(ROLE_PROFILES)) {
    platformStore.createMember(organization.orgId, { loginId: profile.loginId, displayName: profile.loginId, globalRoles: profile.globalRoles, productRoles: profile.productRoles, password: "correct horse battery staple" });
  }
  platformStore.upsertProductEntitlement(organization.orgId, { productId: "eye", status: "trialing" });
  return { platformStore, eyeStore, blobStore: new MemoryBlobStore() };
}

async function signedHeaders(platformStore, profileName) {
  const profile = ROLE_PROFILES[profileName];
  const initial = platformStore.getLoginIdentity("asaoka", profile.loginId);
  const identity = initial.mfaRequired && !initial.mfaEnrolled
    ? platformStore.completeMfaEnrollment(platformStore.beginMfaEnrollment(initial, "MZXW6YTBOI======"))
    : initial;
  const { token, session } = createSignedSession({
    orgId: identity.orgId, memberId: identity.memberId, organizationCode: identity.organizationCode, loginId: identity.loginId,
    tokenVersion: identity.tokenVersion, globalRoles: profile.globalRoles, productRoles: profile.productRoles,
    mfaRequired: true, mfaEnrolled: true, mfaVerified: true, csrfToken: `csrf_${profile.loginId}`
  }, { now: NOW, sessionSecret: "test-session-secret" });
  return { cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; ${CSRF_COOKIE_NAME}=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
}

function request(stores, method, path, body, headers = {}) {
  return handleEyeApiRequest({
    method, path, body, headers,
    platformStore: stores.platformStore, eyeStore: stores.eyeStore, blobStore: stores.blobStore,
    now: () => NOW, sessionSecret: "test-session-secret"
  });
}
