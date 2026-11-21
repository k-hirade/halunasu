// 受付の改善（2026-11-21）: 当日受付で今日の予約がある患者は予約の行で受付する（#47）、予約の時刻は予約枠の刻み（#61）。
import assert from "node:assert/strict";
import { test } from "node:test";
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "../../../packages/auth-client/src/index.js";
import { createSignedSession } from "../../platform-api/src/auth/session.js";
import { MemoryPlatformStore } from "../../platform-api/src/store/memory-store.js";
import { assertTimeOnSlotStep, findSameDayBooking } from "../src/appointments.js";
import { handleEyeApiRequest } from "../src/server.js";
import { MemoryBlobStore } from "../src/store/blob-store.js";
import { MemoryEyeStore } from "../src/store/memory-store.js";

const NOW = new Date("2026-11-20T00:30:00.000Z");
const TODAY = "2026-11-20";

test("a walk-in for a patient with a booking that day is refused with the booking, so the booking row is checked in instead", async () => {
  const stores = createStores();
  const clerk = await signedHeaders(stores.platformStore, "clerk");
  const patient = await createPatient(stores, clerk);
  const other = await createPatient(stores, clerk, { displayName: "別人 次郎", primaryPatientNumber: "000124" });
  const booked = (await request(stores, "POST", "/v1/eye/appointments", { date: TODAY, time: "09:30", patientId: patient.patientId }, clerk)).body.appointment;

  const duplicate = await request(stores, "POST", "/v1/eye/appointments", { date: TODAY, patientId: patient.patientId, walkIn: true }, clerk);
  assert.equal(duplicate.statusCode, 409);
  assert.match(duplicate.body.message, /09:30 の予約があります/u);
  assert.equal(duplicate.body.details.booking.appointmentId, booked.appointmentId);
  assert.equal((await request(stores, "GET", `/v1/eye/appointments?date=${TODAY}`, undefined, clerk)).body.appointments.length, 1, "no second row");

  // 予約の行を受付中にする（受付番号が付く）。そのあとは当日受付で別の受付を作れる（同じ日の 2 回目の来院）
  const checkedIn = await request(stores, "POST", `/v1/eye/appointments/${booked.appointmentId}/status`, { expectedRevision: booked.revision, status: "checked_in" }, clerk);
  assert.equal(checkedIn.body.appointment.queueNumber, 1);
  assert.equal((await request(stores, "POST", "/v1/eye/appointments", { date: TODAY, patientId: patient.patientId, walkIn: true }, clerk)).statusCode, 201);
  // 別の患者・明示して別の受付にするときは止めない
  assert.equal((await request(stores, "POST", "/v1/eye/appointments", { date: TODAY, patientId: other.patientId, walkIn: true }, clerk)).statusCode, 201);
  await request(stores, "POST", "/v1/eye/appointments", { date: TODAY, time: "11:00", patientId: other.patientId }, clerk);
  assert.equal((await request(stores, "POST", "/v1/eye/appointments", { date: TODAY, patientId: other.patientId, walkIn: true, ignoreBooking: true }, clerk)).statusCode, 201);

  assert.equal(findSameDayBooking([{ date: TODAY, patientId: "p", status: "cancelled" }], { date: TODAY, patientId: "p" }), null);
  assert.equal(findSameDayBooking([], { date: TODAY, patientId: "" }), null);
});

test("booking times follow the slot step of the clinic hours (30 minutes when unset); walk-ins and untouched old times are not checked", async () => {
  const stores = createStores();
  const clerk = await signedHeaders(stores.platformStore, "clerk");
  const director = await signedHeaders(stores.platformStore, "director");
  const patient = await createPatient(stores, clerk);

  const offStep = await request(stores, "POST", "/v1/eye/appointments", { date: "2026-11-27", time: "10:07", patientId: patient.patientId }, clerk);
  assert.equal(offStep.statusCode, 400);
  assert.equal(offStep.body.field, "time");
  assert.match(offStep.body.message, /30 分ごとの枠/u);
  const booked = await request(stores, "POST", "/v1/eye/appointments", { date: "2026-11-27", time: "10:00", patientId: patient.patientId }, clerk);
  assert.equal(booked.statusCode, 201);
  assert.equal((await request(stores, "POST", "/v1/eye/appointments", { date: "2026-11-27", time: "", patientId: patient.patientId }, clerk)).statusCode, 201, "no time is fine");
  assert.equal((await request(stores, "POST", "/v1/eye/appointments", { date: TODAY, time: "09:07", patientName: "飛込 花子", walkIn: true }, clerk)).statusCode, 201, "walk-ins are not checked");

  // 15 分枠に設定すると 10:15 が入る
  const hours = (await request(stores, "GET", "/v1/eye/clinic-config/clinicHours", undefined, director)).body;
  const days = Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun", "holiday"].map((key) => [key, key === "sun" || key === "holiday" ? [] : [{ from: "09:00", to: "18:00" }]]));
  assert.equal((await request(stores, "PUT", "/v1/eye/clinic-config/clinicHours", { expectedRevision: hours.revision, value: { slotMinutes: 15, days, note: "" } }, director)).statusCode, 200);
  const moved = await request(stores, "PATCH", `/v1/eye/appointments/${booked.body.appointment.appointmentId}`, { expectedRevision: 1, time: "10:15" }, clerk);
  assert.equal(moved.statusCode, 200);
  assert.equal((await request(stores, "PATCH", `/v1/eye/appointments/${booked.body.appointment.appointmentId}`, { expectedRevision: 2, time: "10:20" }, clerk)).statusCode, 400);
  // 時刻を変えない編集（メモだけ）は、古い時刻のままでも通す
  assert.equal((await request(stores, "PATCH", `/v1/eye/appointments/${booked.body.appointment.appointmentId}`, { expectedRevision: 2, time: "10:15", receptionMemo: "視野" }, clerk)).statusCode, 200);

  assert.doesNotThrow(() => assertTimeOnSlotStep("", 30));
  assert.throws(() => assertTimeOnSlotStep("09:10", 0), /30 分ごと/u, "a broken setting falls back to 30 minutes");
});

const ROLE_PROFILES = {
  director: { loginId: "eye-director", globalRoles: ["org_admin"], productRoles: { eye: ["admin", "doctor"] } },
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
    orgId: identity.orgId,
    memberId: identity.memberId,
    organizationCode: identity.organizationCode,
    loginId: identity.loginId,
    tokenVersion: identity.tokenVersion,
    globalRoles: profile.globalRoles,
    productRoles: profile.productRoles,
    mfaRequired: true,
    mfaEnrolled: true,
    mfaVerified: true,
    csrfToken: `csrf_${profile.loginId}`
  }, { now: NOW, sessionSecret: "test-session-secret" });
  return { cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; ${CSRF_COOKIE_NAME}=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
}

async function createPatient(stores, headers, overrides = {}) {
  const response = await request(stores, "POST", "/v1/eye/patients", { displayName: "眼科 太郎", displayNameKana: "ガンカ タロウ", birthDate: "1950-04-01", sex: "male", primaryPatientNumber: "000123", ...overrides }, headers);
  assert.equal(response.statusCode, 201);
  return response.body.patient;
}

function request(stores, method, path, body, headers = {}) {
  return handleEyeApiRequest({
    method,
    path,
    body,
    headers,
    platformStore: stores.platformStore,
    eyeStore: stores.eyeStore,
    blobStore: stores.blobStore,
    now: () => NOW,
    sessionSecret: "test-session-secret"
  });
}
