import { createHash } from "node:crypto";
import http from "node:http";
import {
  forbiddenError,
  hasProductAccess,
  publicAuthErrorCode,
  requirePlatformCsrf,
  requireProductContext
} from "../../../packages/auth-client/src/index.js";
import {
  APPOINTMENT_ARRIVED_STATUSES,
  AUDIT_CATEGORIES,
  auditEventCategory,
  COMMENT_KIND,
  DEFAULT_ORDER_CATALOG,
  EYE_DOCUMENT_ROLES,
  EYE_FINALIZE_ROLES,
  EYE_MASTER_TYPES,
  EYE_PRODUCT_ID,
  EYE_PROFILE_ROLES,
  EYE_READ_ROLES,
  EYE_RECEPTION_ROLES,
  EYE_SET_ROLES,
  EYE_SETTINGS_ROLES,
  assertNewExamVisualAcuity,
  assertNewRecordVisualAcuity,
  EYE_WRITE_ROLES,
  FILE_KINDS,
  isActiveAppointmentStatus,
  LEARNING_CATEGORIES,
  patientSearchVariants,
  validateAmendEncounterInput,
  validateAppointmentRangeInput,
  validateAppointmentStatusInput,
  validateBillingSendInput,
  validateCloseEncounterInput,
  validateCreateAppointmentInput,
  validateCreateDocumentInput,
  validateCreateFileInput,
  validateCreateEncounterInput,
  validateExamConfirmInput,
  validateExamRecordInput,
  validateDrugPresetInput,
  validateFinalizeEncounterInput,
  validateOrderSetInput,
  validatePhraseInput,
  validateSetFolderInput,
  validateSetFromEncounterInput,
  validatePatientProfileInput,
  validateStaffProfileInput,
  validateUpdateAppointmentInput,
  validateUpdateDocumentInput,
  validateUpdateFileInput,
  validateUpdateEncounterInput
} from "../../../packages/eye-contracts/src/index.js";
import {
  appointmentDisplayStatus,
  buildTrend,
  countAppointmentSlots,
  diffEncounterContent,
  enteredStatusAt,
  evaluateFinalizeReadiness,
  pickNextWaitingAppointment,
  printableStaffName,
  suggestNextVisit,
  summarizeBillingState
} from "../../../packages/eye-core/src/index.js";
import { patientSnapshot } from "../../../packages/platform-contracts/src/index.js";
import { createPlatformStoreFromEnv } from "../../platform-api/src/store/create-store.js";
import {
  addExamRecord,
  amendEncounter,
  applyEncounterUpdate,
  confirmExam,
  buildDraftEncounter,
  encounterSummary,
  eyeDropBottleSuggestions,
  finalizeEncounter,
  previousFinalizedEncounter,
  updateExamRecord
} from "./encounters.js";
import {
  applyAppointmentStatus,
  applyAppointmentUpdate,
  appointmentView,
  assertTimeOnSlotStep,
  buildAppointment,
  findSameDayBooking,
  isActiveAppointment
} from "./appointments.js";
import { advancedPatientSearch, loadPatientMarks, loadReceptionSettings, parseAdvancedSearch, routeReception } from "./reception.js";
import { billingCsv, billingFileName, buildBillingEncounter, csvDisposition, handoffBlockedMessage, handoffBlockers, handoffListItem, handoffSnapshotOf, handoffStatus, isHandoffCancelled, latestHandoffOf, sameDaySheets } from "./billing.js";
import {
  applyDocumentUpdate,
  buildDocumentDraft,
  documentDoctor,
  discardDocument,
  documentSummary,
  duplicateDocument,
  finalizeDocument,
  summarizeRecipients
} from "./documents.js";
import { japanDate } from "./dates.js";
import { buildFacilitySettings, effectiveFacility, facilitiesWithSettings, facilitySettingsView, pickFacility, validateFacilitySettingsInput } from "./facility.js";
import { assertClinicConfigSection, buildClinicConfig, CLINIC_CONFIG_SECTIONS, clinicConfigChangeSummary, clinicConfigView, labCatalogItems, validateClinicConfigInput } from "./clinic-config.js";
import { fillTemplate, templateValues } from "./doc-templates.js";
import { buildVisitReport, loadBillingBacklog, validateReportRange, withBillingBacklog } from "./reports.js";
import { invalidateLearningCache, learningCodeCounts, learningList } from "./learning.js";
import { defaultMasterIndex, MASTER_SEARCH_LIMIT, parseLookupCodes } from "./masters.js";
import { commonModifiers } from "./modifier-common.js";
import { handleRegularOrderRoute, withoutRegularOrders } from "./regular-orders.js";
import { createId } from "./ids.js";
import { activeChartTemplates, chartTemplateForNewEncounter, handleChartTemplateRoute, resolveTemplateDoctor } from "./chart-templates.js";
import {
  applyFinalizeApproval,
  approvalBrief,
  approvalListItem,
  approvalRequirement,
  decideApproval,
  isAwaitingApproval,
  validateApprovalActionInput,
  validateStaffApprovalFlags,
  versionApprovalEvents
} from "./approval.js";
import { applyIolUpdate, iolView, validateIolRecordsInput } from "./iol.js";
import {
  applyProfileUpdate,
  deriveProfileFromHistory,
  diagnosesChanged,
  diagnosesForEncounter
} from "./profiles.js";
import { applyProfileSection, sectionAuditPayload, validateProfileSectionInput } from "./patient-sections.js";
import { createBlobStoreFromEnv, MAX_FILE_BYTES, sniffContentType } from "./store/blob-store.js";
import { createEyeStoreFromEnv } from "./store/create-store.js";
import { handleVoiceRoute, voiceConfigFromEnv } from "./voice.js";
import { createVoiceEngineFromEnv } from "./voice-engine.js";

const PATIENT_WRITE_ROLES = [...EYE_WRITE_ROLES, "medical_clerk"];
const DEFAULT_MAX_JSON_BYTES = 2 * 1024 * 1024;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

export function createEyeApiServer(options = {}) {
  const startedAt = new Date();
  const env = options.env || process.env.HALUNASU_ENV || process.env.NODE_ENV || "local";
  const projectId = options.projectId || process.env.EYE_GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "halunasu-eye-stg";
  const region = options.region || process.env.GOOGLE_CLOUD_REGION || "asia-northeast1";
  const platformStore = options.platformStore || createPlatformStoreFromEnv();
  const eyeStore = options.eyeStore || createEyeStoreFromEnv();
  const blobStore = options.blobStore || createBlobStoreFromEnv();
  // 音声の AI は起動時に設定を確かめる（東京の Vertex AI 以外を向いていれば起動しない）
  const voiceEngine = options.voiceEngine || createVoiceEngineFromEnv();
  const voiceConfig = options.voiceConfig || voiceConfigFromEnv();

  return http.createServer(async (req, res) => {
    try {
      const rawUpload = req.method === "PUT" && /^\/v1\/eye\/(files\/[^/]+|voice-sessions\/[^/]+\/chunks\/\d+)\/blob(\?|$)/u.test(req.url || "");
      const rawBody = rawUpload ? await readRawBody(req, MAX_FILE_BYTES) : undefined;
      const body = rawUpload ? undefined : await readJsonBody(req, options.maxJsonBytes || DEFAULT_MAX_JSON_BYTES);
      const response = await handleEyeApiRequest({
        method: req.method,
        path: req.url,
        body,
        headers: req.headers,
        env,
        projectId,
        region,
        startedAt,
        platformStore,
        eyeStore,
        blobStore,
        voiceEngine,
        voiceConfig,
        rawBody,
        now: options.now,
        sessionSecret: options.sessionSecret
      });
      if (response.raw) {
        sendRaw(res, response);
        return;
      }
      sendJson(res, response.statusCode, response.body, response.headers);
    } catch (error) {
      const response = errorResponse(error);
      sendJson(res, response.statusCode, response.body, response.headers);
    }
  });
}

export async function handleEyeApiRequest(input = {}) {
  try {
    return withCors(input, await routeEyeApiRequest(input));
  } catch (error) {
    return withCors(input, errorResponse(error));
  }
}

async function routeEyeApiRequest(input = {}) {
  const method = input.method || "GET";
  const url = new URL(input.path || "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);
  const platformStore = input.platformStore || createPlatformStoreFromEnv();
  const eyeStore = input.eyeStore || createEyeStoreFromEnv();
  const blobStore = input.blobStore || createBlobStoreFromEnv();

  if (method === "GET" && url.pathname === "/healthz") {
    return ok({ status: "ok", service: "eye-api" });
  }
  if (method === "GET" && url.pathname === "/readyz") {
    // deep=1 のときだけ、患者データを使わずに署名付き URL の発行を試す（本番の権限設定の確認用）。
    let fileSigning;
    if (url.searchParams.get("deep") === "1" && blobStore.configured) {
      try {
        await blobStore.createUploadUrl({ storagePath: "healthcheck/readyz", contentType: "application/pdf", fileId: "healthcheck" });
        fileSigning = "ok";
      } catch (error) {
        fileSigning = `error: ${error.name}`;
      }
    }
    return ok({
      fileSigning,
      status: "ok",
      service: "eye-api",
      env: input.env || "local",
      projectId: input.projectId || "halunasu-eye-stg",
      region: input.region || "asia-northeast1",
      fileStorage: blobStore.configured ? "configured" : "not_configured",
      startedAt: input.startedAt instanceof Date ? input.startedAt.toISOString() : new Date().toISOString()
    });
  }
  if (method === "OPTIONS" && url.pathname.startsWith("/v1/eye/")) return noContent();
  if (!url.pathname.startsWith("/v1/eye/")) return notFound("Route not found");

  const context = await requireEyeContext(input, platformStore);
  const orgId = context.session.orgId;
  const actor = actorOf(context);
  const now = timestamp(input);
  const audit = (entry) => eyeStore.recordAudit(orgId, {
    actorMemberId: context.session.memberId,
    actorLoginId: context.session.loginId,
    ...entry
  });

  if (method === "GET" && matches(parts, ["v1", "eye", "context"])) {
    return ok({ context: contextView(context) });
  }

  // 受付の設定・患者マーク・受付 1 件と履歴・ラベルと場所（reception.js）
  const receptionResponse = await routeReception({
    method, parts, url, input, context, orgId, actor, now, audit, eyeStore, platformStore,
    helpers: { ok, requireAccess, requirePatient, requireAppointment }
  });
  if (receptionResponse) return receptionResponse;

  if (method === "GET" && matches(parts, ["v1", "eye", "bootstrap"])) {
    const [facilities, drugPresets, orderSets, setFolders, phrases, staff, facilitySettings, clinicConfig, chartTemplates] = await Promise.all([
      platformStore.listFacilities(orgId),
      eyeStore.listDrugPresets(orgId),
      // カルテで使うセット・定型文は、よく使う順（使った回数 → 最後に使った日）。設定の画面（GET /order-sets）は登録の順のまま
      Promise.resolve(eyeStore.listOrderSets(orgId)).then(withoutRegularOrders).then(sortSets).then(byUsage),
      Promise.resolve(eyeStore.listSetFolders(orgId)).then(sortSets),
      Promise.resolve(eyeStore.listPhrases(orgId)).then(byUsage),
      // 紙に載せる氏名（memberId → 氏名）。読めなくても起動は止めない（画面側は表示名から括弧を除いて出す）。
      loadEyeStaff(platformStore, eyeStore, orgId).catch(() => []),
      // 医療機関情報（設定）。読めなくても起動は止めず、基本の施設情報で紙を作る。
      loadFacilitySettings(eyeStore, orgId),
      // 施設管理の追加の設定（診療時間・帳票設定など。受付ラベル・患者マークは受付の設定 /v1/eye/reception-settings）。読めなくても起動は止めず、既定の値を使う。
      loadClinicConfig(eyeStore, orgId, ["labLists", "clinicHours", "printSettings", "otherSettings", "approval", "referenceRanges", "presets"]),
      // 記載の型（医師ごと。有効なものだけ）。読めなくても起動は止めない。
      Promise.resolve().then(() => eyeStore.listChartTemplates(orgId)).then(activeChartTemplates).catch(() => [])
    ]);
    const printNames = Object.fromEntries(staff.map((item) => [item.memberId, item.resolvedName]));
    return ok({
      context: contextView(context),
      // 紙（印刷・紹介状）が読む facilities は、医療機関情報で入れた値を重ねたもの（形は従来どおり）
      facilities: facilitiesWithSettings(facilities, facilitySettings),
      facilitySettings: facilitySettingsView(facilitySettings),
      // オーダーの候補 = 既定の候補 + 施設管理の院内検査項目（有効なもの）
      drugPresets, orderSets, setFolders, phrases, orderCatalog: [...DEFAULT_ORDER_CATALOG, ...labCatalogItems(clinicConfig.labLists.value)], printNames, chartTemplates,
      clinicConfig: { clinicHours: clinicConfig.clinicHours.value, printSettings: clinicConfig.printSettings.value, otherSettings: clinicConfig.otherSettings.value,
        // カルテの承認を使うか・基準値（バイタル・検査）
        approval: clinicConfig.approval.value, referenceRanges: clinicConfig.referenceRanges.value,
        // 検査依頼・次回予定の組み合わせ（空なら画面が eye-contracts の既定を使う）
        presets: clinicConfig.presets.value } });
  }

  // 公開マスター（医薬品・傷病名・修飾語・診療行為）の検索。語は患者の情報ではないので URL で受け取る。
  // かな・カナ・漢字・全角半角を区別せず、前方一致 → 部分一致の順に最大 30 件。eye=1 で眼科のものだけ。
  if (method === "GET" && matches(parts, ["v1", "eye", "masters", "search"])) {
    const type = String(url.searchParams.get("type") || "");
    if (!EYE_MASTER_TYPES.includes(type)) throw badRequest(`type must be one of: ${EYE_MASTER_TYPES.join(", ")}`, "type");
    const q = String(url.searchParams.get("q") || "").trim().slice(0, 100);
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? MASTER_SEARCH_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MASTER_SEARCH_LIMIT) throw badRequest(`limit must be 1-${MASTER_SEARCH_LIMIT}`, "limit");
    const index = input.masterIndex || defaultMasterIndex();
    // 修飾語は common=1 のとき、語が空でも眼科でよく使う候補を返す（傷病名編集の右の一覧）
    // この医院でよく使うもの（学習リストの回数）を上に出す。読めなければ従来の並び
    const usage = q ? await learningCodeCounts(eyeStore, orgId, type, { now: new Date(now) }).catch(() => null) : null;
    const results = q
      ? index.search({ type, q, limit, eyeOnly: url.searchParams.get("eye") === "1", usage })
      : type === "modifier" && url.searchParams.get("common") === "1" ? commonModifiers(index) : [];
    return ok({ type, q, results, available: index.available(type), version: index.meta?.masters?.[type]?.file || "" });
  }

  // 学習リスト: この医院の確定済みカルテでよく使われた処方の Rp・オーダー・病名（回数の多い順）。
  if (method === "GET" && matches(parts, ["v1", "eye", "learning-list"])) {
    requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
    const category = String(url.searchParams.get("category") || "");
    if (category && !LEARNING_CATEGORIES.includes(category)) throw badRequest(`category must be one of: ${LEARNING_CATEGORIES.join(", ")}`, "category");
    return ok(await learningList(eyeStore, orgId, { category, now: new Date(now) }));
  }

  // 公開マスターをコードで引く（カルテの行・学習リストの点数・薬価）。codes=a,b（最大 100 件）。
  if (method === "GET" && matches(parts, ["v1", "eye", "masters", "lookup"])) {
    const type = String(url.searchParams.get("type") || "");
    if (!EYE_MASTER_TYPES.includes(type)) throw badRequest(`type must be one of: ${EYE_MASTER_TYPES.join(", ")}`, "type");
    const codes = parseLookupCodes(url.searchParams.get("codes"));
    const index = input.masterIndex || defaultMasterIndex();
    return ok({ type, results: typeof index.lookup === "function" ? index.lookup(type, codes) : [] });
  }

  // 定期（患者ごとのセット。regular-orders.js）
  {
    const response = await handleRegularOrderRoute({
      method, parts, url, input, context, eyeStore, platformStore, orgId, actor, audit,
      helpers: { requireAccess, requireCsrf: requirePlatformCsrf, requirePatient, requireEncounter, ok, created, notFound: notFoundError, createId }
    });
    if (response) return response;
  }

  // 音声 → 文字起こし → 下書き（voice.js）
  {
    const response = await handleVoiceRoute({
      method, parts, url, input, context, eyeStore, platformStore, blobStore, orgId, actor, now, audit,
      voiceEngine: input.voiceEngine || defaultVoiceEngine(),
      voiceConfig: input.voiceConfig || voiceConfigFromEnv(),
      helpers: { requireAccess, requireCsrf: requirePlatformCsrf, requirePatient, requireEncounter, ok, created }
    });
    if (response) return response;
  }

  // 患者検索の語は氏名などの個人情報なので、アクセスログに残る URL ではなく本文で受け取る。
  // 生年月日（birthDate: YYYY-MM-DD）でも探せる。ひらがな・カタカナはどちらで入れても当たるよう両方の形で引く。
  if (method === "POST" && matches(parts, ["v1", "eye", "patients", "search"])) {
    const search = String(input.body?.q || "").trim().slice(0, 100);
    const birthDate = String(input.body?.birthDate || "").trim();
    if (birthDate && !DATE_PATTERN.test(birthDate)) throw badRequest("birthDate must be YYYY-MM-DD", "birthDate");
    // 検索オプション（受診期間・傷病名・診療履歴・電話番号）があれば、その条件で絞る（reception.js）
    const advanced = parseAdvancedSearch(input.body || {});
    let truncated;
    let patients;
    if (advanced) {
      const found = await advancedPatientSearch({ platformStore, eyeStore, orgId, options: advanced, hasBaseQuery: Boolean(search || birthDate), baseSearch: () => searchPatients(platformStore, orgId, { search, birthDate }), limit: SEARCH_LIMIT });
      patients = found.patients;
      truncated = found.truncated;
    } else {
      patients = (await searchPatients(platformStore, orgId, { search, birthDate })).filter((patient) => patient.status !== "merged");
    }
    // details: true（患者検索の画面）では、最終受付日と患者メモを付ける。候補の一覧（ヘッダー）では引かない。
    if (input.body?.details === true) {
      const tomorrow = addIsoDays(today(input), 1);
      const details = await Promise.all(patients.map((patient) => patientVisitDetails(eyeStore, orgId, patient.patientId, tomorrow)));
      const marks = await loadPatientMarks(eyeStore, orgId, patients.map((patient) => patient.patientId));
      return ok({ patients: patients.map((patient, index) => ({ ...patient, lastVisitDate: details[index].lastVisitDate, patientMemo: details[index].patientMemo, marks: marks[patient.patientId]?.marks || [] })), limit: SEARCH_LIMIT, ...(advanced ? { advanced: true, truncated } : {}) });
    }
    return ok({ patients, ...(advanced ? { advanced: true, truncated } : {}) });
  }

  // 担当医の候補（受付・予約の医師の選択）。この医院の眼科で医師の役割を持つ有効な職員。
  if (method === "GET" && matches(parts, ["v1", "eye", "doctors"])) {
    const staff = await loadEyeStaff(platformStore, eyeStore, orgId);
    return ok({
      doctors: staff
        .filter((member) => member.eyeRoles.includes("doctor") && (!member.status || member.status === "active"))
        .map((member) => ({ memberId: member.memberId, displayName: member.displayName, printName: member.resolvedName }))
    });
  }

  // 承認待ちのカルテ（指導医の承認）。一覧と同じ範囲の項目（氏名・日付・版・確定した人）だけを返す。
  if (method === "GET" && matches(parts, ["v1", "eye", "approvals"])) {
    requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
    const [approvalContext, pending] = await Promise.all([
      loadApprovalContext(eyeStore, orgId, context),
      listAwaitingApproval(eyeStore, orgId)
    ]);
    return ok({ enabled: approvalContext.enabled, canApprove: approvalContext.canApprove, count: pending.length, items: pending.slice(0, WORKLIST_ITEM_LIMIT).map(approvalListItem) });
  }

  // 診察画面の「要対応」: 未確定カルテ（前日以前も含む）・紙カルテ要約の未確認・文書の下書き。
  // 一覧と同じ範囲の項目（氏名・日付・状態）だけを返し、本文や要約は返さない。
  if (method === "GET" && matches(parts, ["v1", "eye", "worklist"])) {
    requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
    const [worklist, approvalContext, pending] = await Promise.all([
      buildWorklist(eyeStore, platformStore, orgId),
      loadApprovalContext(eyeStore, orgId, context),
      listAwaitingApproval(eyeStore, orgId)
    ]);
    // 承認待ち（今の版が承認待ちの確定済みカルテ）。承認を使わない医院では 0 件
    return ok({
      ...worklist,
      approval: { enabled: approvalContext.enabled, canApprove: approvalContext.canApprove },
      // counts（既存の 3 つ）とは別に持つ
      approvalPending: pending.slice(0, WORKLIST_ITEM_LIMIT).map(approvalListItem),
      approvalPendingCount: pending.length
    });
  }

  if (method === "GET" && matches(parts, ["v1", "eye", "patients"])) {
    if (url.searchParams.has("q")) throw badRequest("patient search must use POST /v1/eye/patients/search", "q");
    const patients = await platformStore.listPatients(orgId, { search: "", limit: 50 });
    return ok({ patients: patients.filter((patient) => patient.status !== "merged") });
  }

  if (method === "GET" && parts.length === 5 && matches(parts.slice(0, 3), ["v1", "eye", "patients"]) && parts[4] === "export") {
    requireAccess(context, EYE_FINALIZE_ROLES, "Patient export requires a doctor or administrator");
    const patient = await requirePatient(platformStore, orgId, parts[3]);
    const bundle = await exportPatient(eyeStore, orgId, patient);
    await audit({ eventType: "eye.patient_exported", targetType: "patient", targetId: patient.patientId, patientId: patient.patientId });
    return ok(bundle);
  }

  if (method === "GET" && matches(parts, ["v1", "eye", "export"])) {
    requireAccess(context, EYE_SETTINGS_ROLES, "Clinic export requires an administrator");
    const patients = await platformStore.listPatients(orgId);
    const bundles = [];
    for (const patient of patients) bundles.push(await exportPatient(eyeStore, orgId, patient));
    const [drugPresets, orderSets, setFolders, phrases, facilitySettings, clinicConfig, receptionSettings, chartTemplates] = await Promise.all([eyeStore.listDrugPresets(orgId), eyeStore.listOrderSets(orgId), eyeStore.listSetFolders(orgId), eyeStore.listPhrases(orgId), loadFacilitySettings(eyeStore, orgId), loadClinicConfig(eyeStore, orgId), loadReceptionSettings(eyeStore, orgId), eyeStore.listChartTemplates(orgId)]);
    await audit({ eventType: "eye.clinic_exported", targetType: "organization", targetId: orgId, safePayload: { patientCount: bundles.length } });
    // 施設管理の追加の設定は保存したものだけを入れる（形は { 項目: { value, revision } }）
    const savedConfig = Object.fromEntries(Object.entries(clinicConfig).filter(([, item]) => item.revision > 0));
    return ok({ format: "halunasu-eye-export-v1", exportedAt: now, orgId, settings: { drugPresets, orderSets, setFolders, phrases, ...(facilitySettings ? { facilitySettings: facilitySettingsView(facilitySettings) } : {}), ...(Object.keys(savedConfig).length ? { clinicConfig: savedConfig } : {}), ...(receptionSettings.revision > 0 || receptionSettings.legacyRevision ? { receptionSettings } : {}), ...(chartTemplates.length ? { chartTemplates } : {}) }, patients: bundles });
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "patients"])) {
    requireAccess(context, PATIENT_WRITE_ROLES, "Patient registration access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const patient = await platformStore.createPatient(orgId, patientInput(input.body));
    await platformStore.createAuditEvent(orgId, {
      eventType: "eye.patient_created",
      actorMemberId: context.session.memberId,
      actorLoginId: context.session.loginId,
      targetType: "patient",
      targetId: patient.patientId,
      productId: EYE_PRODUCT_ID,
      safePayload: { patientId: patient.patientId }
    });
    return created({ patient });
  }

  if (parts.length === 4 && matches(parts.slice(0, 3), ["v1", "eye", "patients"])) {
    const patientId = parts[3];
    if (method === "GET") {
      return ok({ patient: await requirePatient(platformStore, orgId, patientId) });
    }
    if (method === "PATCH") {
      requireAccess(context, PATIENT_WRITE_ROLES, "Patient registration access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      await requirePatient(platformStore, orgId, patientId);
      const patient = await platformStore.updatePatient(orgId, patientId, patientInput(input.body));
      await platformStore.createAuditEvent(orgId, {
        eventType: "eye.patient_updated",
        actorMemberId: context.session.memberId,
        actorLoginId: context.session.loginId,
        targetType: "patient",
        targetId: patientId,
        productId: EYE_PRODUCT_ID,
        safePayload: { patientId }
      });
      return ok({ patient });
    }
  }

  if (parts.length === 5 && matches(parts.slice(0, 3), ["v1", "eye", "patients"]) && parts[4] === "profile") {
    const patient = await requirePatient(platformStore, orgId, parts[3]);
    if (method === "GET") {
      const encounters = await eyeStore.listPatientEncounters(orgId, patient.patientId);
      return ok({ profile: await loadProfile(eyeStore, orgId, patient.patientId, encounters) });
    }
    if (method === "PUT") {
      requireAccess(context, EYE_PROFILE_ROLES, "Patient profile access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validatePatientProfileInput(input.body || {});
      const encounters = await eyeStore.listPatientEncounters(orgId, patient.patientId);
      const current = await loadProfile(eyeStore, orgId, patient.patientId, encounters);
      if (diagnosesChanged(current.diagnoses, validated.diagnoses)) {
        requireAccess(context, EYE_FINALIZE_ROLES, "Only a doctor can change diagnoses");
      }
      const profile = applyProfileUpdate({ current: current.derived ? null : current, validated, orgId, patientId: patient.patientId, actor, now });
      await eyeStore.savePatientProfile(orgId, profile, validated.expectedRevision);
      await audit({
        eventType: "eye.profile_updated",
        targetType: "patient",
        targetId: patient.patientId,
        patientId: patient.patientId,
        safePayload: { revision: profile.revision, allergyCount: profile.allergies.length, diagnosisCount: profile.diagnoses.length }
      });
      return ok({ profile });
    }
  }

  // カルテ左の区画（アレルギー・副作用薬・常用薬・既往・バイタル・問診・サマリー）を 1 つずつ保存する。ほかの項目は変えない。
  if (method === "PUT" && parts.length === 6 && matches(parts.slice(0, 3), ["v1", "eye", "patients"]) && parts[4] === "profile" && parts[5] === "sections") {
    requireAccess(context, EYE_PROFILE_ROLES, "Patient profile access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const patient = await requirePatient(platformStore, orgId, parts[3]);
    const { expectedRevision, section, patch } = validateProfileSectionInput(input.body || {}, { actor, now });
    const encounters = await eyeStore.listPatientEncounters(orgId, patient.patientId);
    const current = await loadProfile(eyeStore, orgId, patient.patientId, encounters);
    const profile = applyProfileSection({ current, patch, orgId, patientId: patient.patientId, actor, now });
    await eyeStore.savePatientProfile(orgId, profile, expectedRevision);
    await audit({ eventType: "eye.profile_section_updated", targetType: "patient", targetId: patient.patientId, patientId: patient.patientId, safePayload: sectionAuditPayload(section, profile) });
    return ok({ profile });
  }

  // 患者メモだけを保存する（受付から使う）。ほかのプロファイルの項目は変えない。
  if (method === "PUT" && parts.length === 5 && matches(parts.slice(0, 3), ["v1", "eye", "patients"]) && parts[4] === "memo") {
    requireAccess(context, EYE_RECEPTION_ROLES, "Reception access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const patient = await requirePatient(platformStore, orgId, parts[3]);
    const expectedRevision = Number(input.body?.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw badRequest("expectedRevision must be zero or a positive integer", "expectedRevision");
    const encounters = await eyeStore.listPatientEncounters(orgId, patient.patientId);
    const current = await loadProfile(eyeStore, orgId, patient.patientId, encounters);
    const validated = validatePatientProfileInput({ ...current, expectedRevision, patientMemo: input.body?.patientMemo ?? "" });
    const profile = applyProfileUpdate({ current: current.derived ? null : current, validated, orgId, patientId: patient.patientId, actor, now });
    await eyeStore.savePatientProfile(orgId, profile, expectedRevision);
    await audit({ eventType: "eye.patient_memo_updated", targetType: "patient", targetId: patient.patientId, patientId: patient.patientId, safePayload: { revision: profile.revision } });
    return ok({ profile });
  }

  if (method === "GET" && parts.length === 5 && matches(parts.slice(0, 3), ["v1", "eye", "patients"]) && parts[4] === "chart") {
    const patient = await requirePatient(platformStore, orgId, parts[3]);
    const [encounters, appointments] = await Promise.all([
      eyeStore.listPatientEncounters(orgId, patient.patientId),
      eyeStore.listPatientAppointments(orgId, patient.patientId)
    ]);
    const finalized = encounters.filter((encounter) => encounter.status === "finalized");
    const latest = finalized.at(-1) || null;
    const profile = await loadProfile(eyeStore, orgId, patient.patientId, encounters);
    await audit({ eventType: "eye.chart_viewed", targetType: "patient", targetId: patient.patientId, patientId: patient.patientId });
    return ok({
      patient,
      profile,
      encounters: encounters.map(encounterSummary).reverse(),
      latestFinalized: latest,
      trend: buildTrend(encounters),
      nextVisitSuggestion: suggestNextVisit(encounters, today(input)),
      upcomingAppointments: appointments.filter((item) => item.date >= today(input) && isActiveAppointment(item) && item.status !== "done")
    });
  }

  if (method === "GET" && matches(parts, ["v1", "eye", "encounters"])) {
    const date = String(url.searchParams.get("date") || today(input));
    if (!DATE_PATTERN.test(date)) throw badRequest("date must be YYYY-MM-DD", "date");
    const encounters = await eyeStore.listEncountersByDate(orgId, date);
    return ok({ date, encounters: encounters.map(encounterSummary) });
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "encounters"])) {
    requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateCreateEncounterInput(input.body || {});
    if (validated.content) assertNewExamVisualAcuity(validated.content.exam);
    const patient = await requirePatient(platformStore, orgId, validated.patientId);
    const copySource = await resolveCopySource(eyeStore, orgId, patient.patientId, validated);
    const planSource = await resolvePlanSource(eyeStore, orgId, patient.patientId, validated.encounterDate);
    const draft = buildDraftEncounter({
      encounterId: createId("eenc"),
      orgId,
      patientSnapshot: patientSnapshot(patient, new Date(now)),
      input: validated,
      copySource,
      planSource,
      createOrderId: () => createId("eord"),
      actor,
      now
    });
    // 記載の型: 主訴・所見が空の新しいカルテに担当医の型を入れる（取り込みなど中身を送って作るときは入れない）
    const template = validated.content ? null : await chartTemplateForNewEncounter({
      eyeStore, orgId, content: draft.content,
      doctorMemberId: await resolveTemplateDoctor({ eyeStore, orgId, patientId: patient.patientId, encounterDate: validated.encounterDate, actorMemberId: context.session.memberId, actorIsDoctor: hasProductAccess(context.session, EYE_PRODUCT_ID, ["doctor"]) })
    });
    const encounter = template ? { ...draft, content: { ...draft.content, findingsText: template.text }, templateMemberId: template.memberId } : draft;
    await eyeStore.createEncounter(orgId, encounter);
    await audit({
      eventType: "eye.encounter_created",
      targetType: "encounter",
      targetId: encounter.encounterId,
      patientId: encounter.patientId,
      safePayload: {
        copiedFromEncounterId: encounter.copiedFromEncounterId,
        plannedFromEncounterId: (encounter.content.orders || []).find((order) => order.sourceEncounterId)?.sourceEncounterId || "",
        ...(template ? { chartTemplateMemberId: template.memberId } : {})
      }
    });
    return created({ encounter });
  }

  if (parts.length >= 4 && matches(parts.slice(0, 3), ["v1", "eye", "encounters"])) {
    const encounterId = parts[3];
    const action = parts[4] || "";

    if (method === "GET" && parts.length === 4) {
      const encounter = await requireEncounter(eyeStore, orgId, encounterId);
      // 受付（受付メモ）と患者番号はカルテの上部に出す。読めなくてもカルテは開く
      const [history, versions, drugPresets, dayAppointments, patientRecord] = await Promise.all([
        eyeStore.listPatientEncounters(orgId, encounter.patientId),
        eyeStore.listVersions(orgId, encounterId),
        eyeStore.listDrugPresets(orgId),
        Promise.resolve().then(() => eyeStore.listAppointmentsByDate(orgId, encounter.encounterDate)).catch(() => []),
        Promise.resolve().then(() => platformStore.getPatient(orgId, encounter.patientId)).catch(() => null)
      ]);
      const previous = previousFinalizedEncounter(history, encounter);
      const profile = await loadProfile(eyeStore, orgId, encounter.patientId, history);
      const approvalContext = await loadApprovalContext(eyeStore, orgId, context);
      await audit({ eventType: "eye.encounter_viewed", targetType: "encounter", targetId: encounterId, patientId: encounter.patientId });
      return ok({
        encounter,
        profile,
        history: history
          .filter((item) => item.status === "finalized" && item.encounterId !== encounter.encounterId && item.encounterDate <= encounter.encounterDate)
          .reverse()
          .slice(0, 20),
        readiness: evaluateFinalizeReadiness(encounter.content, { examConfirmations: encounter.examConfirmations, allergyProfile: profile, visitType: encounter.visitType }),
        previous,
        changes: previous ? diffEncounterContent(previous.content, encounter.content) : [],
        bottleSuggestions: eyeDropBottleSuggestions(encounter, drugPresets),
        nextVisitSuggestion: suggestNextVisit(history, encounter.encounterDate),
        // 版ごとの承認の記録（承認待ちにした・承認・差し戻し）を添える
        versions: versions.map((version) => ({ ...versionSummary(version), approvalEvents: versionApprovalEvents(encounter, version.version) })),
        approval: approvalBrief(encounter),
        patientNumber: patientRecord?.primaryPatientNumber || "",
        visitAppointment: visitAppointmentOf(dayAppointments, encounter),
        approvalContext: {
          enabled: approvalContext.enabled,
          approver: approvalContext.approver,
          requiresApproval: approvalContext.requiresApproval,
          canApprove: approvalContext.canApprove,
          // この人がこの版を承認・差し戻しできるか（承認者で、承認待ちで、自分が確定した版でない）
          canDecide: approvalContext.canApprove && isAwaitingApproval(encounter) && encounter.finalizedBy?.memberId !== context.session.memberId
        }
      });
    }

    if (method === "PATCH" && parts.length === 4) {
      requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateUpdateEncounterInput(input.body || {});
      const current = await requireEncounter(eyeStore, orgId, encounterId);
      // 視力は新しく入れた値だけを確かめる（前からある値は再保存で止めない）
      if (validated.sections.exam) assertNewExamVisualAcuity(validated.sections.exam, current.content?.exam);
      // 確定済みへの保存は修正の開始を兼ねる。修正は医師（と管理者）だけ。
      if (current.status === "finalized") requireAccess(context, EYE_FINALIZE_ROLES, "Only a doctor can amend an eye chart");
      const { encounter: updated, changed, amendStarted } = applyEncounterUpdate(current, validated, { actor, now });
      if (!changed) return ok({ encounter: current });
      await eyeStore.replaceEncounter(orgId, updated, current.revision);
      if (amendStarted) {
        await audit({ eventType: "eye.encounter_amend_started", targetType: "encounter", targetId: encounterId, patientId: updated.patientId, safePayload: { fromVersion: current.versionCount, auto: true } });
      }
      await audit({ eventType: "eye.encounter_updated", targetType: "encounter", targetId: encounterId, patientId: updated.patientId, safePayload: { revision: updated.revision } });
      return ok({ encounter: updated, amendStarted });
    }

    if (method === "POST" && action === "exam-confirm" && parts.length === 5) {
      requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateExamConfirmInput(input.body || {});
      const current = await requireEncounter(eyeStore, orgId, encounterId);
      const encounter = confirmExam(current, { ...validated, actor, now });
      await eyeStore.replaceEncounter(orgId, encounter, current.revision);
      await audit({ eventType: validated.confirmed ? "eye.exam_confirmed" : "eye.exam_unconfirmed", targetType: "encounter", targetId: encounterId, patientId: encounter.patientId, safePayload: { eye: validated.eye } });
      return ok({ encounter });
    }

    // 検査記録（1 日に複数回）。追加・変更のたびに exam（最新値）を作り直し、値の変わった眼の確認を外す。
    if (method === "POST" && action === "exam-records" && parts.length === 5) {
      requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateExamRecordInput(input.body || {});
      assertNewRecordVisualAcuity(validated.values);
      const current = await requireEncounter(eyeStore, orgId, encounterId);
      const { encounter, record } = addExamRecord(current, validated, { actor, now, recordId: createId("exr"), seedRecordId: createId("exr") });
      await eyeStore.replaceEncounter(orgId, encounter, current.revision);
      await audit({
        eventType: "eye.exam_record_created",
        targetType: "encounter",
        targetId: encounterId,
        patientId: encounter.patientId,
        safePayload: { recordId: record.recordId, revision: encounter.revision, recordCount: encounter.content.examRecords.length }
      });
      return created({ encounter, record });
    }

    if (method === "PATCH" && action === "exam-records" && parts.length === 6) {
      requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateExamRecordInput(input.body || {}, { partial: true });
      const current = await requireEncounter(eyeStore, orgId, encounterId);
      if (validated.values) {
        const before = (current.content?.examRecords || []).find((record) => record.recordId === parts[5]);
        assertNewRecordVisualAcuity(validated.values, before?.values);
      }
      const { encounter, record } = updateExamRecord(current, parts[5], validated, { actor, now });
      await eyeStore.replaceEncounter(orgId, encounter, current.revision);
      await audit({
        eventType: "eye.exam_record_updated",
        targetType: "encounter",
        targetId: encounterId,
        patientId: encounter.patientId,
        safePayload: { recordId: record.recordId, revision: encounter.revision }
      });
      return ok({ encounter, record });
    }

    if (method === "POST" && action === "finalize" && parts.length === 5) {
      requireAccess(context, EYE_FINALIZE_ROLES, "Only a doctor can finalize an eye chart");
      requirePlatformCsrf(input.headers || {}, context.session);
      const { expectedRevision, amendmentReason } = validateFinalizeEncounterInput(input.body || {});
      const current = await requireEncounter(eyeStore, orgId, encounterId);
      const { encounter, version, warnings } = await finalizeAndSave({ eyeStore, orgId, current, expectedRevision, actor, now, audit, context, amendmentReason });
      return ok({ encounter, version: versionSummary(version), warnings, approval: approvalBrief(encounter) });
    }

    // 診察終了（デジカルの［次へ］）: 確定 → その日の受付を選んだ状態へ → 次の診察待の患者を返す。
    // 確定はカルテの確定と同じ処理を使う（止まるのは確定そのものが出すエラーだけ。警告は warnings で返す）。
    // 受付の更新に失敗しても確定は取り消さず、appointmentError で知らせる（受付は一覧から直せる）。
    if (method === "POST" && action === "close" && parts.length === 5) {
      requireAccess(context, EYE_FINALIZE_ROLES, "Only a doctor can close a visit");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateCloseEncounterInput(input.body || {});
      const current = await requireEncounter(eyeStore, orgId, encounterId);
      // 受付の指定の誤りは、確定する前に 400 で返す
      const dayAppointments = await eyeStore.listAppointmentsByDate(orgId, current.encounterDate);
      const target = closeTargetAppointment(dayAppointments, current, validated.appointmentId);
      let encounter = current;
      let version = null;
      let profile = null;
      if (current.status === "draft") {
        ({ encounter, version, profile } = await finalizeAndSave({ eyeStore, orgId, current, expectedRevision: validated.expectedRevision, actor, now, audit, context, amendmentReason: validated.amendmentReason }));
      } else if (current.revision !== validated.expectedRevision) {
        throw conflictError("encounter was updated by someone else; reload and try again");
      } else {
        profile = await loadProfile(eyeStore, orgId, current.patientId, await eyeStore.listPatientEncounters(orgId, current.patientId));
      }
      const readiness = evaluateFinalizeReadiness(encounter.content, { examConfirmations: encounter.examConfirmations, allergyProfile: profile, visitType: encounter.visitType });
      let appointment = target.appointment;
      let appointmentError = target.error;
      let appointmentMoved = false;
      if (appointment) {
        try {
          const saved = await moveAppointmentStatus({ eyeStore, orgId, current: appointment, status: validated.nextStatus, expectedRevision: appointment.revision, actor, now, audit });
          appointmentMoved = saved.changed;
          appointment = saved.appointment;
        } catch (error) {
          appointmentError = { code: toErrorCode(error.name || "Error"), message: error.message || "受付の状態を変えられませんでした。" };
        }
      }
      const others = dayAppointments.map((item) => (appointment && item.appointmentId === appointment.appointmentId ? appointment : item));
      const next = pickNextWaitingAppointment(others, { excludeAppointmentId: appointment?.appointmentId || "", excludePatientId: encounter.patientId });
      const nextEncounter = next?.patientId
        ? (await eyeStore.listEncountersByDate(orgId, encounter.encounterDate)).find((item) => item.patientId === next.patientId) || null
        : null;
      return ok({
        encounter,
        version: version ? versionSummary(version) : null,
        alreadyFinalized: !version,
        warnings: [...readiness.blockers, ...readiness.warnings].map(({ code, field, message }) => ({ code, field: field || "", message })),
        appointment: appointment ? appointmentView(appointment) : null,
        appointmentMoved,
        appointmentError,
        nextPatient: next ? {
          appointmentId: next.appointmentId,
          patientId: next.patientId || "",
          patientName: next.patientName || next.patientSnapshot?.displayName || "",
          queueNumber: next.queueNumber ?? null,
          waitingSince: enteredStatusAt(next, "waiting_doctor"),
          encounterId: nextEncounter?.encounterId || ""
        } : null
      });
    }

    // カルテの承認（指導医）。承認者（医師・管理者の役割＋職員の「承認者」の印）だけ。見ている版（version）を承認する。
    // 差し戻しは理由（comment）が要る。カルテは確定済みのまま（会計は止めない）で、書いた人が直して確定すると次の版が承認待ちになる。
    if (method === "POST" && (action === "approve" || action === "return") && parts.length === 5) {
      requireAccess(context, EYE_FINALIZE_ROLES, "Only an approving doctor can approve an eye chart");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateApprovalActionInput(input.body || {}, { requireComment: action === "return" });
      const approvalContext = await loadApprovalContext(eyeStore, orgId, context);
      if (!approvalContext.canApprove) throw forbiddenError("承認者（指導医）に設定された医師だけが承認・差し戻しできます。");
      const current = await requireEncounter(eyeStore, orgId, encounterId);
      const encounter = decideApproval(current, { decision: action, version: validated.version, comment: validated.comment, actor, now });
      await eyeStore.replaceEncounter(orgId, encounter, validated.expectedRevision);
      await audit({
        eventType: action === "approve" ? "eye.encounter_approved" : "eye.encounter_returned",
        targetType: "encounter",
        targetId: encounterId,
        patientId: encounter.patientId,
        // 理由の本文は残さない（有無だけ）
        safePayload: { version: validated.version, contentHash: encounter.approval.contentHash, hasComment: Boolean(validated.comment) }
      });
      return ok({ encounter, approval: approvalBrief(encounter) });
    }

    if (method === "POST" && action === "amend" && parts.length === 5) {
      requireAccess(context, EYE_FINALIZE_ROLES, "Only a doctor can amend an eye chart");
      requirePlatformCsrf(input.headers || {}, context.session);
      const { reason } = validateAmendEncounterInput(input.body || {});
      const expectedRevision = requiredRevision(input.body);
      const current = await requireEncounter(eyeStore, orgId, encounterId);
      const encounter = amendEncounter(current, { reason, actor, now });
      await eyeStore.replaceEncounter(orgId, encounter, expectedRevision);
      await audit({ eventType: "eye.encounter_amend_started", targetType: "encounter", targetId: encounterId, patientId: encounter.patientId, safePayload: { fromVersion: current.versionCount } });
      return ok({ encounter });
    }

    if (method === "POST" && action === "discard" && parts.length === 5) {
      requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const expectedRevision = requiredRevision(input.body);
      const removed = await eyeStore.deleteDraftEncounter(orgId, encounterId, expectedRevision);
      await audit({ eventType: "eye.encounter_discarded", targetType: "encounter", targetId: encounterId, patientId: removed.patientId });
      return ok({ discarded: true });
    }

    if (method === "GET" && action === "versions" && parts.length === 6) {
      const encounter = await requireEncounter(eyeStore, orgId, encounterId);
      const version = await eyeStore.getVersion(orgId, `${encounterId}_v${Number(parts[5])}`);
      if (!version || version.encounterId !== encounterId) throw notFoundError("version not found");
      await audit({ eventType: "eye.version_viewed", targetType: "encounter", targetId: encounterId, patientId: encounter.patientId, safePayload: { version: version.version } });
      return ok({ version });
    }
  }

  // 1 人の患者の予約・受付（予約ダイアログの左の一覧）。新しい日付が先。
  if (method === "GET" && matches(parts, ["v1", "eye", "appointments"]) && url.searchParams.has("patientId")) {
    const patient = await requirePatient(platformStore, orgId, String(url.searchParams.get("patientId") || ""));
    const appointments = await eyeStore.listPatientAppointments(orgId, patient.patientId);
    const sorted = [...appointments].sort((left, right) => `${right.date} ${right.time || ""}`.localeCompare(`${left.date} ${left.time || ""}`));
    return ok({ patientId: patient.patientId, appointments: sorted.slice(0, 100).map((item) => appointmentView(item, { displayStatus: appointmentDisplayStatus(item) })) });
  }

  // 受付一覧の患者ごとの補足（患者メモ・前回受付日）。一覧の 15 秒ごとの更新とは別に、日付を変えたときと患者が増えたときだけ引く。
  if (method === "GET" && matches(parts, ["v1", "eye", "appointments", "patient-details"])) {
    const date = String(url.searchParams.get("date") || today(input));
    if (!DATE_PATTERN.test(date)) throw badRequest("date must be YYYY-MM-DD", "date");
    const appointments = await eyeStore.listAppointmentsByDate(orgId, date);
    const patientIds = [...new Set(appointments.map((item) => item.patientId).filter(Boolean))];
    const [details, patients] = await Promise.all([
      Promise.all(patientIds.map((patientId) => patientVisitDetails(eyeStore, orgId, patientId, date))),
      // 患者番号は受付の写し（patientSnapshot）に入っていないので、いまの患者情報から返す
      Promise.all(patientIds.map((patientId) => Promise.resolve(platformStore.getPatient(orgId, patientId)).catch(() => null)))
    ]);
    return ok({
      date,
      patients: Object.fromEntries(patientIds.map((patientId, index) => [patientId, {
        primaryPatientNumber: patients[index]?.primaryPatientNumber || "",
        patientMemo: details[index].patientMemo,
        patientMemoRevision: details[index].patientMemoRevision,
        previousVisitDate: details[index].lastVisitDate
      }]))
    });
  }

  if (method === "GET" && matches(parts, ["v1", "eye", "appointments"])) {
    const date = String(url.searchParams.get("date") || today(input));
    if (!DATE_PATTERN.test(date)) throw badRequest("date must be YYYY-MM-DD", "date");
    const [appointments, encounters] = await Promise.all([
      eyeStore.listAppointmentsByDate(orgId, date),
      eyeStore.listEncountersByDate(orgId, date)
    ]);
    const encountersByPatient = Object.fromEntries(encounters.map((encounter) => [encounter.patientId, {
      encounterId: encounter.encounterId,
      status: encounter.status,
      dilationStartedAt: encounter.content?.flags?.dilationStartedAt || "",
      dilationEye: encounter.content?.flags?.dilationEye || "",
      plannedOrders: (encounter.content?.orders || []).filter((order) => order.kind !== COMMENT_KIND && order.status === "planned").map((order) => order.name),
      // 受付一覧で検査の進み具合を出すための要約（値そのものは返さない）
      exam: examProgress(encounter.content?.exam),
      orders: (encounter.content?.orders || []).filter((order) => order.kind !== COMMENT_KIND && order.status !== "cancelled").map((order) => ({ name: order.name, status: order.status }))
    }]));
    // 会計連携の状態（billingState）と、それを踏まえた表示用の状態（displayStatus: 再計待など）を付ける。
    const billingStates = await billingStatesByPatient(eyeStore, platformStore, orgId, date, encounters);
    return ok({
      date,
      appointments: appointments.map((item) => {
        const billingState = item.patientId ? billingStates.get(item.patientId) || "none" : "none";
        return appointmentView(item, { billingState, displayStatus: appointmentDisplayStatus(item, billingState) });
      }),
      encountersByPatient
    });
  }

  // 予約状況（週 × 時間）。期間の予約と、日ごと・時間ごとの件数（取消・不在は数えない）。
  if (method === "GET" && matches(parts, ["v1", "eye", "appointments", "range"])) {
    const range = validateAppointmentRangeInput({
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
      doctorMemberId: url.searchParams.get("doctorMemberId") || ""
    });
    const all = await eyeStore.listAppointmentsInRange(orgId, range.from, range.to);
    const appointments = range.doctorMemberId ? all.filter((item) => item.doctorMemberId === range.doctorMemberId) : all;
    return ok({
      from: range.from,
      to: range.to,
      doctorMemberId: range.doctorMemberId,
      appointments: appointments.map((item) => appointmentView(item, { displayStatus: appointmentDisplayStatus(item) })),
      days: countAppointmentSlots(appointments, range)
    });
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "appointments"])) {
    requireAccess(context, EYE_RECEPTION_ROLES, "Reception access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateCreateAppointmentInput(input.body || {});
    const patient = validated.patientId ? await requirePatient(platformStore, orgId, validated.patientId) : null;
    if (validated.doctorMemberId) await requireDoctorMember(platformStore, orgId, validated.doctorMemberId);
    if (!validated.walkIn) await assertBookingTime(eyeStore, orgId, validated.time);
    // 当日受付で、その日の予約がある患者は予約の行で受付する（二重の行を作らない）。ignoreBooking: true なら別の受付として作る
    if (validated.walkIn && patient && input.body?.ignoreBooking !== true) {
      const booking = findSameDayBooking(await eyeStore.listAppointmentsByDate(orgId, validated.date), { date: validated.date, patientId: patient.patientId });
      if (booking) {
        const error = conflictError(`この日 ${booking.time ? `${booking.time} の` : "（時刻なし）の"}予約があります。予約の行で受付してください。`);
        error.details = { booking: appointmentView(booking) };
        throw error;
      }
    }
    const appointment = buildAppointment({
      appointmentId: createId("eapt"),
      orgId,
      input: validated,
      patientSnapshot: patient ? patientSnapshot(patient, new Date(now)) : null,
      actor,
      now
    });
    const saved = await eyeStore.createAppointment(orgId, appointment, { assignQueueNumber: appointment.status === "checked_in" });
    await audit({ eventType: "eye.appointment_created", targetType: "appointment", targetId: saved.appointmentId, patientId: saved.patientId, safePayload: { status: saved.status } });
    return created({ appointment: appointmentView(saved) });
  }

  if (parts.length >= 4 && matches(parts.slice(0, 3), ["v1", "eye", "appointments"])) {
    const appointmentId = parts[3];
    if (method === "PATCH" && parts.length === 4) {
      requireAccess(context, EYE_RECEPTION_ROLES, "Reception access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateUpdateAppointmentInput(input.body || {});
      const current = await requireAppointment(eyeStore, orgId, appointmentId);
      const patient = validated.patientId ? await requirePatient(platformStore, orgId, validated.patientId) : null;
      if (validated.doctorMemberId && validated.doctorMemberId !== current.doctorMemberId) {
        await requireDoctorMember(platformStore, orgId, validated.doctorMemberId);
      }
      if (current.status === "booked" && !current.walkIn && validated.time !== undefined && validated.time !== current.time) {
        await assertBookingTime(eyeStore, orgId, validated.time);
      }
      const updated = applyAppointmentUpdate(current, validated, {
        patientSnapshot: patient ? patientSnapshot(patient, new Date(now)) : null,
        actor,
        now
      });
      const saved = await eyeStore.replaceAppointment(orgId, updated, validated.expectedRevision);
      await audit({ eventType: "eye.appointment_updated", targetType: "appointment", targetId: appointmentId, patientId: saved.patientId });
      return ok({ appointment: appointmentView(saved) });
    }
    if (method === "POST" && parts.length === 5 && parts[4] === "status") {
      requireAccess(context, EYE_RECEPTION_ROLES, "Reception access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const { expectedRevision, status } = validateAppointmentStatusInput(input.body || {});
      const current = await requireAppointment(eyeStore, orgId, appointmentId);
      const { appointment } = await moveAppointmentStatus({ eyeStore, orgId, current, status, expectedRevision, actor, now, audit });
      return ok({ appointment: appointmentView(appointment) });
    }
  }

  if (method === "GET" && parts.length === 5 && matches(parts.slice(0, 3), ["v1", "eye", "patients"]) && parts[4] === "documents") {
    const patient = await requirePatient(platformStore, orgId, parts[3]);
    const documents = await eyeStore.listPatientDocuments(orgId, patient.patientId);
    return ok({ documents: documents.filter((item) => item.status !== "discarded").map(documentSummary) });
  }

  // 院内でよく使う紹介先（確定済み文書の宛先）。宛先の入力候補に使う。
  if (method === "GET" && matches(parts, ["v1", "eye", "documents", "recipients"])) {
    requireAccess(context, EYE_DOCUMENT_ROLES, "Document access is required");
    const documents = await eyeStore.listRecentDocuments(orgId, { limit: 300 });
    return ok({ recipients: summarizeRecipients(documents) });
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "documents"])) {
    requireAccess(context, EYE_DOCUMENT_ROLES, "Document access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateCreateDocumentInput(input.body || {});
    const patient = await requirePatient(platformStore, orgId, validated.patientId);
    const history = await eyeStore.listPatientEncounters(orgId, patient.patientId);
    const encounter = validated.encounterId
      ? history.find((item) => item.encounterId === validated.encounterId)
      : history.filter((item) => item.status === "finalized").at(-1) || null;
    if (validated.encounterId && !encounter) throw notFoundError("encounter not found");
    const [profile, facilities, staff, facilitySettings, appointments, docTemplates] = await Promise.all([
      loadProfile(eyeStore, orgId, patient.patientId, history),
      platformStore.listFacilities(orgId),
      loadEyeStaff(platformStore, eyeStore, orgId).catch(() => []),
      loadFacilitySettings(eyeStore, orgId),
      encounter ? Promise.resolve(eyeStore.listPatientAppointments(orgId, patient.patientId)).catch(() => []) : [],
      loadClinicConfig(eyeStore, orgId, ["docTemplates"]).then((config) => config.docTemplates.value.templates).catch(() => [])
    ]);
    // 差出人の医師はカルテの担当医（作成した人ではない）。初めの本文は、この種類の文書雛形があればそれを使う。
    const { doctor, department } = documentDoctor({ encounter, appointments, staff, actor });
    const document = buildDocumentDraft({
      documentId: createId("edoc"),
      orgId,
      patientSnapshot: patientSnapshot(patient, new Date(now)),
      patient,
      encounter,
      profile,
      facility: effectiveFacility(pickFacility(facilities), facilitySettings),
      type: validated.type,
      actor,
      doctor,
      department,
      clinicTemplate: docTemplates.find((item) => item.type === validated.type && item.active !== false) || null,
      now
    });
    await eyeStore.createDocument(orgId, document);
    await audit({ eventType: "eye.document_created", targetType: "document", targetId: document.documentId, patientId: document.patientId, safePayload: { type: document.type } });
    return created({ document });
  }

  if (parts.length >= 4 && matches(parts.slice(0, 3), ["v1", "eye", "documents"])) {
    const documentId = parts[3];
    const action = parts[4] || "";
    const current = await eyeStore.getDocument(orgId, documentId);
    if (!current) throw notFoundError("document not found");
    if (method === "GET" && parts.length === 4) {
      await audit({ eventType: "eye.document_viewed", targetType: "document", targetId: documentId, patientId: current.patientId });
      return ok({ document: current });
    }
    if (method === "PATCH" && parts.length === 4) {
      requireAccess(context, EYE_DOCUMENT_ROLES, "Document access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateUpdateDocumentInput(input.body || {});
      const document = applyDocumentUpdate(current, validated, { actor, now });
      await eyeStore.replaceDocument(orgId, document, validated.expectedRevision);
      await audit({ eventType: "eye.document_updated", targetType: "document", targetId: documentId, patientId: document.patientId });
      return ok({ document });
    }
    if (method === "POST" && action === "finalize" && parts.length === 5) {
      requireAccess(context, EYE_FINALIZE_ROLES, "Only a doctor can finalize a document");
      requirePlatformCsrf(input.headers || {}, context.session);
      const expectedRevision = requiredRevision(input.body);
      // 担当医が決まらなかった下書きは、確定した医師を差出人にする
      const staffProfile = current.sender?.doctorName ? null : await Promise.resolve().then(() => eyeStore.getStaffProfile(orgId, actor.memberId)).catch(() => null);
      const signer = { memberId: actor.memberId, displayName: actor.displayName, printName: printableStaffName(actor.displayName, staffProfile?.printName) };
      const document = finalizeDocument(current, { actor, now, signer });
      await eyeStore.replaceDocument(orgId, document, expectedRevision);
      await audit({ eventType: "eye.document_finalized", targetType: "document", targetId: documentId, patientId: document.patientId, safePayload: { contentHash: document.contentHash } });
      return ok({ document });
    }
    if (method === "POST" && action === "discard" && parts.length === 5) {
      requireAccess(context, EYE_DOCUMENT_ROLES, "Document access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const expectedRevision = requiredRevision(input.body);
      const document = discardDocument(current, { actor, now });
      await eyeStore.replaceDocument(orgId, document, expectedRevision);
      await audit({ eventType: "eye.document_discarded", targetType: "document", targetId: documentId, patientId: document.patientId, safePayload: { type: document.type } });
      return ok({ document });
    }
    // 文書雛形から本文を作る（下書きだけ）。雛形の {{患者氏名}} などを、この文書の患者・差し込み元のカルテ・患者プロファイルで埋める。
    if (method === "POST" && action === "apply-template" && parts.length === 5) {
      requireAccess(context, EYE_DOCUMENT_ROLES, "Document access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const expectedRevision = requiredRevision(input.body);
      const templateId = String(input.body?.templateId || "");
      const templates = (await loadClinicConfig(eyeStore, orgId, ["docTemplates"])).docTemplates.value.templates;
      const template = templates.find((item) => item.templateId === templateId && item.active !== false);
      if (!template) throw notFoundError("template not found");
      const history = await eyeStore.listPatientEncounters(orgId, current.patientId);
      const encounter = current.encounterId ? history.find((item) => item.encounterId === current.encounterId) || null : null;
      const profile = await loadProfile(eyeStore, orgId, current.patientId, history);
      const body = fillTemplate(template.body, templateValues({ document: current, encounter, profile }));
      const document = applyDocumentUpdate(current, { title: template.title || current.title, recipient: current.recipient, body, issueDate: current.issueDate }, { actor, now });
      await eyeStore.replaceDocument(orgId, document, expectedRevision);
      await audit({ eventType: "eye.document_updated", targetType: "document", targetId: documentId, patientId: document.patientId, safePayload: { templateId } });
      return ok({ document });
    }
    if (method === "POST" && action === "duplicate" && parts.length === 5) {
      requireAccess(context, EYE_DOCUMENT_ROLES, "Document access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const document = duplicateDocument(current, { documentId: createId("edoc"), actor, now });
      await eyeStore.createDocument(orgId, document);
      await audit({ eventType: "eye.document_created", targetType: "document", targetId: document.documentId, patientId: document.patientId, safePayload: { type: document.type, sourceDocumentId: documentId } });
      return created({ document });
    }
  }

  if (method === "GET" && parts.length === 5 && matches(parts.slice(0, 3), ["v1", "eye", "patients"]) && parts[4] === "files") {
    const patient = await requirePatient(platformStore, orgId, parts[3]);
    const kind = String(url.searchParams.get("kind") || "");
    if (kind && !FILE_KINDS.includes(kind)) throw badRequest(`kind must be one of: ${FILE_KINDS.join(", ")}`, "kind");
    const files = (await eyeStore.listPatientFiles(orgId, patient.patientId)).filter((item) => item.status === "stored" && !item.archived && (!kind || item.kind === kind));
    return ok({ files });
  }

  // IOL 管理（眼ごとの眼内レンズの記録）。読むのは誰でも、変えるのは記載できる職種。一覧ごと置き換える（revision で競合を検出）。
  if (parts.length === 5 && matches(parts.slice(0, 3), ["v1", "eye", "patients"]) && parts[4] === "iol") {
    const patient = await requirePatient(platformStore, orgId, parts[3]);
    if (method === "GET") {
      return ok({ iol: iolView(await eyeStore.getIolRecords(orgId, patient.patientId), patient.patientId) });
    }
    if (method === "PUT") {
      requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateIolRecordsInput(input.body || {});
      const current = await eyeStore.getIolRecords(orgId, patient.patientId);
      const doc = applyIolUpdate({ current, validated, patientId: patient.patientId, actor, now });
      const saved = await eyeStore.saveIolRecords(orgId, doc, validated.expectedRevision);
      await audit({ eventType: "eye.iol_updated", targetType: "patient", targetId: patient.patientId, patientId: patient.patientId, safePayload: { revision: doc.revision, recordCount: doc.records.length } });
      return ok({ iol: iolView(saved, patient.patientId) });
    }
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "files", "uploads"])) {
    requireAccess(context, EYE_DOCUMENT_ROLES, "File upload access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateCreateFileInput(input.body || {});
    const patient = await requirePatient(platformStore, orgId, validated.patientId);
    const fileId = createId("efile");
    const file = {
      fileId,
      orgId,
      patientId: patient.patientId,
      encounterId: validated.encounterId,
      kind: validated.kind,
      eye: validated.eye,
      takenOn: validated.takenOn,
      title: validated.title || validated.fileName,
      fileName: validated.fileName,
      contentType: validated.contentType,
      declaredSize: validated.size,
      size: 0,
      md5Hash: "",
      storagePath: `orgs/${orgId}/patients/${patient.patientId}/${fileId}`,
      status: "pending",
      archived: false,
      paper: validated.kind === "paper_chart" ? { summary: "", reviewedBy: null, reviewedAt: "" } : null,
      revision: 1,
      uploadedBy: actor,
      createdAt: now,
      updatedAt: now,
      schemaVersion: 1
    };
    const upload = await blobStore.createUploadUrl({ storagePath: file.storagePath, contentType: file.contentType, fileId });
    await eyeStore.createFile(orgId, file);
    return created({ file, upload });
  }

  if (parts.length >= 4 && matches(parts.slice(0, 3), ["v1", "eye", "files"]) && parts[3] !== "uploads") {
    const fileId = parts[3];
    const action = parts[4] || "";
    const current = await eyeStore.getFile(orgId, fileId);
    if (!current) throw notFoundError("file not found");

    if (action === "blob" && parts.length === 5 && typeof blobStore.acceptUpload === "function") {
      const token = String(url.searchParams.get("token") || "");
      if (method === "PUT") {
        await blobStore.acceptUpload({ fileId, token, contentType: headerValue(input.headers || {}, "content-type") || "", body: input.rawBody || Buffer.alloc(0) });
        return ok({ uploaded: true });
      }
      if (method === "GET") {
        const object = await blobStore.readForDownload({ fileId, token });
        return { statusCode: 200, raw: object.body, headers: { "content-type": object.contentType } };
      }
    }

    if (method === "POST" && action === "complete" && parts.length === 5) {
      requireAccess(context, EYE_DOCUMENT_ROLES, "File upload access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      if (current.status !== "pending") return ok({ file: current });
      const stored = await blobStore.describe(current.storagePath);
      if (!stored) throw badRequest("アップロードが完了していません。", "file");
      const detected = sniffContentType(stored.head);
      if (!detected || detected !== current.contentType) throw badRequest("ファイルの形式が申告と一致しません（PDF・JPEG・PNG・WebP のみ）。", "contentType");
      if (stored.size <= 0 || stored.size > MAX_FILE_BYTES) throw badRequest("ファイルのサイズが不正です。", "size");
      const file = { ...current, status: "stored", size: stored.size, md5Hash: stored.md5Hash || "", revision: current.revision + 1, updatedAt: now };
      await eyeStore.replaceFile(orgId, file, current.revision);
      await audit({ eventType: "eye.file_uploaded", targetType: "file", targetId: fileId, patientId: file.patientId, safePayload: { kind: file.kind, size: file.size } });
      return ok({ file });
    }

    if (current.status !== "stored") throw notFoundError("file not found");

    if (method === "GET" && action === "url" && parts.length === 5) {
      const download = await blobStore.createDownloadUrl({ storagePath: current.storagePath, fileId });
      await audit({ eventType: "eye.file_viewed", targetType: "file", targetId: fileId, patientId: current.patientId });
      return ok({ file: current, download });
    }

    if (method === "PATCH" && parts.length === 4) {
      requireAccess(context, EYE_DOCUMENT_ROLES, "File access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const validated = validateUpdateFileInput(input.body || {});
      if (current.archived) throw badRequest("削除済みのファイルは変更できません。", "file");
      const paper = current.paper && validated.summary !== undefined
        ? { ...current.paper, summary: validated.summary, reviewedBy: validated.summary === current.paper.summary ? current.paper.reviewedBy : null, reviewedAt: validated.summary === current.paper.summary ? current.paper.reviewedAt : "" }
        : current.paper;
      const file = {
        ...current,
        kind: validated.kind ?? current.kind,
        eye: validated.eye ?? current.eye,
        takenOn: validated.takenOn ?? current.takenOn,
        title: validated.title ?? current.title,
        paper: (validated.kind ?? current.kind) === "paper_chart" ? (paper || { summary: "", reviewedBy: null, reviewedAt: "" }) : paper,
        revision: current.revision + 1,
        updatedAt: now
      };
      await eyeStore.replaceFile(orgId, file, validated.expectedRevision);
      await audit({ eventType: "eye.file_updated", targetType: "file", targetId: fileId, patientId: file.patientId });
      return ok({ file });
    }

    if (method === "POST" && action === "review" && parts.length === 5) {
      requireAccess(context, EYE_FINALIZE_ROLES, "Only a doctor can review a paper chart summary");
      requirePlatformCsrf(input.headers || {}, context.session);
      const expectedRevision = requiredRevision(input.body);
      if (!current.paper?.summary?.trim()) throw badRequest("要約が空のため確認できません。", "summary");
      const file = { ...current, paper: { ...current.paper, reviewedBy: actor, reviewedAt: now }, revision: current.revision + 1, updatedAt: now };
      await eyeStore.replaceFile(orgId, file, expectedRevision);
      await audit({ eventType: "eye.paper_reviewed", targetType: "file", targetId: fileId, patientId: file.patientId });
      return ok({ file });
    }

    if (method === "POST" && action === "archive" && parts.length === 5) {
      requireAccess(context, EYE_FINALIZE_ROLES, "Only a doctor can remove a file");
      requirePlatformCsrf(input.headers || {}, context.session);
      const expectedRevision = requiredRevision(input.body);
      const reason = String(input.body?.reason || "").trim();
      if (!reason) throw badRequest("削除の理由を入力してください。", "reason");
      const file = { ...current, archived: true, archivedReason: reason, archivedBy: actor, archivedAt: now, revision: current.revision + 1, updatedAt: now };
      await eyeStore.replaceFile(orgId, file, expectedRevision);
      await audit({ eventType: "eye.file_archived", targetType: "file", targetId: fileId, patientId: file.patientId });
      return ok({ file });
    }
  }

  if (method === "GET" && (matches(parts, ["v1", "eye", "billing", "day"]) || matches(parts, ["v1", "eye", "billing", "day.csv"]))) {
    requireAccess(context, EYE_RECEPTION_ROLES, "Billing access is required");
    const date = String(url.searchParams.get("date") || today(input));
    if (!DATE_PATTERN.test(date)) throw badRequest("date must be YYYY-MM-DD", "date");
    const day = await billingDay(eyeStore, platformStore, orgId, date);
    if (parts[3] === "day.csv") {
      await audit({ eventType: "eye.billing_exported", targetType: "billing_day", targetId: date, safePayload: { encounterCount: day.encounters.length } });
      return { statusCode: 200, raw: Buffer.from(billingCsv(day.encounters), "utf8"), headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="eye-billing-${date}.csv"` } };
    }
    return ok(day);
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "billing", "handoffs"])) {
    requireAccess(context, EYE_RECEPTION_ROLES, "Billing access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const date = String(input.body?.date || "");
    if (!DATE_PATTERN.test(date)) throw badRequest("date must be YYYY-MM-DD", "date");
    const requested = new Set(Array.isArray(input.body?.encounterIds) ? input.body.encounterIds.map(String) : []);
    if (requested.size === 0) throw badRequest("連携するカルテを選んでください。", "encounterIds");
    const day = await billingDay(eyeStore, platformStore, orgId, date);
    const selected = day.encounters.filter((item) => requested.has(item.encounterId));
    if (selected.length !== requested.size) throw badRequest("確定済みでないカルテ、または別の日のカルテが含まれています。", "encounterIds");
    const blocked = handoffBlockedMessage(selected);
    if (blocked) throw badRequest(blocked, "encounterIds");
    const dayAppointments = await eyeStore.listAppointmentsByDate(orgId, date);
    const { handoff, csv } = await createHandoff({ eyeStore, orgId, date, selected, dayAppointments, actor, now, audit });
    // 受付の状態は 1 人分の連携と同じ扱い（会計待なら会計済）。受付の更新に失敗しても連携は取り消さない。
    const appointments = [];
    for (const target of selected) {
      const settled = await settleAppointment({ eyeStore, orgId, dayAppointments, patientId: target.patientId, appointmentId: "", actor, now, audit });
      appointments.push({ encounterId: target.encounterId, appointmentMoved: settled.appointmentMoved, appointmentError: settled.appointmentError });
    }
    return created({ handoff, csv, fileName: handoff.fileName, appointments });
  }

  // 1 人分の会計連携（デジカルの受付一覧の［会計］）。その人のカルテだけの CSV を作り、
  // 受付が会計待なら会計済にする。受付の更新に失敗しても連携は取り消さず、appointmentError で知らせる。
  if (method === "POST" && matches(parts, ["v1", "eye", "billing", "send"])) {
    requireAccess(context, EYE_RECEPTION_ROLES, "Billing access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateBillingSendInput(input.body || {});
    const day = await billingDay(eyeStore, platformStore, orgId, validated.date);
    const target = day.encounters.find((item) => item.encounterId === validated.encounterId);
    if (!target) throw badRequest("確定済みでないカルテ、または別の日のカルテです。", "encounterId");
    const blocked = handoffBlockedMessage([target]);
    if (blocked) throw badRequest(blocked, "encounterId");
    const dayAppointments = await eyeStore.listAppointmentsByDate(orgId, validated.date);
    const { handoff, csv } = await createHandoff({ eyeStore, orgId, date: validated.date, selected: [target], dayAppointments, appointmentId: validated.appointmentId, actor, now, audit });
    const { appointment, appointmentMoved, appointmentError } = await settleAppointment({ eyeStore, orgId, dayAppointments, patientId: target.patientId, appointmentId: validated.appointmentId, actor, now, audit });
    return created({
      handoff,
      csv,
      fileName: handoff.fileName,
      appointment: appointment ? appointmentView(appointment, { billingState: "handed_off", displayStatus: appointmentDisplayStatus(appointment, "handed_off") }) : null,
      appointmentMoved,
      appointmentError
    });
  }

  // 連携した回の CSV を取り直す。保存した品目の写しから作り直し、そのとき渡した CSV と一致するときだけ返す。
  if (method === "GET" && parts.length === 5 && matches(parts.slice(0, 4), ["v1", "eye", "billing", "handoffs"]) && parts[4].endsWith(".csv")) {
    requireAccess(context, EYE_RECEPTION_ROLES, "Billing access is required");
    const handoffId = parts[4].slice(0, -4);
    const handoff = await eyeStore.getBillingHandoff(orgId, handoffId);
    if (!handoff) throw notFoundError("連携の記録が見つかりません。");
    if (!handoffListItem(handoff).hasSnapshot) throw conflictError("この連携は品目の記録を保存する前のものなので、CSV を作り直せません。");
    const csv = billingCsv(handoff.encounters);
    if (createHashHex(csv) !== handoff.csvSha256) throw conflictError("記録から作り直した CSV が、連携したときのものと一致しません。");
    await audit({ eventType: "eye.billing_handoff_redownloaded", targetType: "billing_handoff", targetId: handoffId, safePayload: { date: handoff.date, encounterCount: handoff.encounters.length } });
    const fallback = `eye-billing-${handoff.date}-${handoffId.slice(-6)}.csv`;
    return { statusCode: 200, raw: Buffer.from(csv, "utf8"), headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": csvDisposition(handoff.fileName || fallback, fallback) } };
  }

  // 連携を取り消す（会計連携の行のメニュー）。そのカルテの最後の連携だけを取り消し、記録は消さずに取り消しの印を残す。
  // カルテは未連携に戻り、受付が会計済なら会計待に戻す。レセコン側の取り消しは利用者が行う。
  if (method === "POST" && parts.length === 6 && matches(parts.slice(0, 4), ["v1", "eye", "billing", "handoffs"]) && parts[5] === "cancel") {
    requireAccess(context, EYE_RECEPTION_ROLES, "Billing access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateBillingSendInput(input.body || {});
    const handoff = await eyeStore.getBillingHandoff(orgId, parts[4]);
    if (!handoff || handoff.date !== validated.date) throw notFoundError("連携の記録が見つかりません。");
    const entry = handoff.encounters.find((item) => item.encounterId === validated.encounterId);
    if (!entry || isHandoffCancelled(handoff, validated.encounterId)) throw badRequest("この連携にはこのカルテが含まれていないか、もう取り消しています。", "encounterId");
    const latest = latestHandoffOf(validated.encounterId, await eyeStore.listBillingHandoffsByDate(orgId, handoff.date));
    if (latest?.handoffId !== handoff.handoffId) throw conflictError("このカルテはこのあとにも連携しています。最後の連携だけを取り消せます。");
    const saved = await eyeStore.replaceBillingHandoff(orgId, {
      ...handoff,
      cancellations: [...(handoff.cancellations || []), { encounterId: validated.encounterId, at: now, by: actor }]
    });
    await audit({ eventType: "eye.billing_handoff_cancelled", targetType: "billing_handoff", targetId: handoff.handoffId, safePayload: { date: handoff.date, encounterId: validated.encounterId } });
    const encounter = await requireEncounter(eyeStore, orgId, validated.encounterId);
    const dayAppointments = await eyeStore.listAppointmentsByDate(orgId, handoff.date);
    const reverted = await settleAppointment({ eyeStore, orgId, dayAppointments, patientId: encounter.patientId, appointmentId: validated.appointmentId, from: "done", to: "checkout", actor, now, audit });
    return ok({ handoff: handoffListItem(saved), appointmentMoved: reverted.appointmentMoved, appointmentError: reverted.appointmentError });
  }

  if (method === "GET" && matches(parts, ["v1", "eye", "drug-presets"])) {
    return ok({ drugPresets: await eyeStore.listDrugPresets(orgId) });
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "drug-presets"])) {
    requireAccess(context, EYE_SETTINGS_ROLES, "Eye settings access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateDrugPresetInput(input.body || {});
    const drugPreset = await eyeStore.upsertDrugPreset(orgId, {
      ...validated,
      presetId: validated.presetId || createId("edp")
    });
    await audit({ eventType: "eye.drug_preset_saved", targetType: "drug_preset", targetId: drugPreset.presetId });
    return ok({ drugPreset });
  }

  // セット（とフォルダ）は管理者と医師が作る・直す。医師はカルテ画面から「現在のカルテからセットを作成」できる。
  if (method === "GET" && matches(parts, ["v1", "eye", "order-sets"])) {
    const [orderSets, setFolders] = await Promise.all([Promise.resolve(eyeStore.listOrderSets(orgId)).then(withoutRegularOrders).then(sortSets),Promise.resolve(eyeStore.listSetFolders(orgId)).then(sortSets)]);
    // ?sort=usage はカルテ用（よく使う順）
    return ok({ orderSets: url.searchParams.get("sort") === "usage" ? byUsage(orderSets) : orderSets, setFolders });
  }

  // セット・定型文を使った回数（カルテで使うたびに 1 つ増やす）。よく使う順に並べるためだけに使う。
  if (method === "POST" && parts.length === 5 && parts[4] === "used" && (matches(parts.slice(0, 3), ["v1", "eye", "order-sets"]) || matches(parts.slice(0, 3), ["v1", "eye", "phrases"]))) {
    requireAccess(context, EYE_WRITE_ROLES, "Eye chart write access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const isSet = parts[2] === "order-sets";
    const list = isSet ? await eyeStore.listOrderSets(orgId) : await eyeStore.listPhrases(orgId);
    const current = list.find((item) => (isSet ? item.setId : item.phraseId) === parts[3]);
    if (!current) throw notFoundError(isSet ? "set not found" : "phrase not found");
    const usage = { usageCount: (Number(current.usageCount) || 0) + 1, lastUsedAt: now };
    if (isSet) await eyeStore.upsertOrderSet(orgId, { setId: current.setId, ...usage });
    else await eyeStore.upsertPhrase(orgId, { phraseId: current.phraseId, ...usage });
    return ok(usage);
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "order-sets"])) {
    requireAccess(context, EYE_SET_ROLES, "Set management requires a doctor or administrator");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateOrderSetInput(input.body || {});
    if (validated.folderId) await requireSetFolder(eyeStore, orgId, validated.folderId);
    // 送らなかった項目は元の値が残る。送って空にした項目（フォルダから出す・病名や主訴所見を消す）は空にする。
    const cleared = Object.fromEntries(Object.entries(SET_CLEARABLE_FIELDS)
      .filter(([field]) => Object.hasOwn(input.body || {}, field) && validated[field] === undefined)
      .map(([field, empty]) => [field, empty()]));
    const orderSet = await eyeStore.upsertOrderSet(orgId, { ...validated, ...cleared, setId: validated.setId || createId("eset") });
    await audit({ eventType: "eye.order_set_saved", targetType: "order_set", targetId: orderSet.setId });
    return ok({ orderSet });
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "order-sets", "from-encounter"])) {
    requireAccess(context, EYE_SET_ROLES, "Set management requires a doctor or administrator");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateSetFromEncounterInput(input.body || {});
    const encounter = await requireEncounter(eyeStore, orgId, validated.encounterId);
    const existingSets = withoutRegularOrders(await eyeStore.listOrderSets(orgId));
    const existing = validated.setId ? existingSets.find((item) => item.setId === validated.setId) : null;
    if (validated.setId && !existing) throw notFoundError("set not found");
    const folderId = validated.folderId !== undefined ? validated.folderId : existing?.folderId || "";
    if (folderId) await requireSetFolder(eyeStore, orgId, folderId);
    const name = validated.name || existing?.name || "";
    if (!name) throw badRequest("name is required", "name");
    // 新しいセットは同じフォルダの先頭に入れる（デジカルと同じ）。上書きは元の位置のまま。
    const siblings = existingSets.filter((item) => (item.folderId || "") === folderId && item.setId !== existing?.setId);
    const sortOrder = existing?.sortOrder ?? (siblings.length ? Math.min(...siblings.map((item) => item.sortOrder ?? 0)) - 1 : 0);
    // 上書き（現在のカルテで上書き）では、写さなかった項目は元のセットの値を残す。
    const kept = existing ? Object.fromEntries(SET_PARTS.filter((part) => existing[part] !== undefined).map((part) => [part, existing[part]])) : {};
    const orderSet = await eyeStore.upsertOrderSet(orgId, {
      ...validateOrderSetInput({
        ...kept,
        ...setContentFromEncounter(encounter.content || {}, validated.include),
        name,
        description: validated.description || existing?.description || "",
        folderId,
        sortOrder,
        active: existing ? existing.active !== false : true
      }),
      setId: existing?.setId || createId("eset")
    });
    await audit({ eventType: "eye.order_set_saved", targetType: "order_set", targetId: orderSet.setId, patientId: encounter.patientId, safePayload: { fromEncounterId: encounter.encounterId, overwrite: Boolean(existing) } });
    return existing ? ok({ orderSet }) : created({ orderSet });
  }

  if (method === "GET" && matches(parts, ["v1", "eye", "set-folders"])) {
    return ok({ setFolders: await Promise.resolve(eyeStore.listSetFolders(orgId)).then(sortSets) });
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "set-folders"])) {
    requireAccess(context, EYE_SET_ROLES, "Set management requires a doctor or administrator");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validateSetFolderInput(input.body || {});
    const folders = await eyeStore.listSetFolders(orgId);
    const folderId = validated.folderId || createId("esf");
    if (validated.parentId) {
      if (!folders.some((item) => item.folderId === validated.parentId)) throw badRequest("parent folder not found", "parentId");
      // 親をたどって自分に戻る（輪になる）指定は受け付けない
      const parents = new Map(folders.map((item) => [item.folderId, item.parentId || ""]));
      parents.set(folderId, validated.parentId);
      const seen = new Set();
      for (let cursor = validated.parentId; cursor; cursor = parents.get(cursor) || "") {
        if (cursor === folderId || seen.has(cursor)) throw badRequest("folders cannot form a cycle", "parentId");
        seen.add(cursor);
      }
    }
    const setFolder = await eyeStore.upsertSetFolder(orgId, { ...validated, folderId });
    await audit({ eventType: "eye.set_folder_saved", targetType: "set_folder", targetId: folderId });
    return ok({ setFolder });
  }

  // 記載の型（医師ごとの主訴・所見のひな形。chart-templates.js）
  {
    const response = await handleChartTemplateRoute({
      method, parts, input, context, eyeStore, orgId, actor, now, audit,
      loadStaff: () => loadEyeStaff(platformStore, eyeStore, orgId),
      helpers: { ok, requireAccess, requireCsrf: requirePlatformCsrf, hasAccess: (roles) => hasProductAccess(context.session, EYE_PRODUCT_ID, roles), notFound: notFoundError, badRequest }
    });
    if (response) return response;
  }

  if (method === "POST" && matches(parts, ["v1", "eye", "phrases"])) {
    requireAccess(context, EYE_SETTINGS_ROLES, "Eye settings access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const validated = validatePhraseInput(input.body || {});
    const phrase = await eyeStore.upsertPhrase(orgId, { ...validated, phraseId: validated.phraseId || createId("ephr") });
    await audit({ eventType: "eye.phrase_saved", targetType: "phrase", targetId: phrase.phraseId });
    return ok({ phrase });
  }

  // 医療機関情報。紙に載せる医院の名前・住所・電話など。見るのは眼科の役割を持つ全員、直すのは管理者。
  // 返す facility は、基本の施設情報に入力した値を重ねたもの（紙に出る値）。
  if (matches(parts, ["v1", "eye", "facility-settings"]) && (method === "GET" || method === "PUT")) {
    if (method === "PUT") {
      requireAccess(context, EYE_SETTINGS_ROLES, "Eye settings access is required");
      requirePlatformCsrf(input.headers || {}, context.session);
      const { expectedRevision, values } = validateFacilitySettingsInput(input.body || {});
      const current = await eyeStore.getFacilitySettings(orgId);
      const saved = await eyeStore.saveFacilitySettings(orgId, buildFacilitySettings(current, values, { actor, now }), expectedRevision);
      const changedFields = Object.keys(values).filter((field) => (current?.[field] || "") !== values[field]);
      await audit({ eventType: "eye.facility_settings_saved", targetType: "facility_settings", targetId: orgId, safePayload: { changedFields } });
      const facilities = await platformStore.listFacilities(orgId);
      return ok({ facilitySettings: facilitySettingsView(saved), facility: effectiveFacility(pickFacility(facilities), saved), baseFacility: pickFacility(facilities) });
    }
    const [facilities, settings] = await Promise.all([platformStore.listFacilities(orgId), eyeStore.getFacilitySettings(orgId)]);
    return ok({ facilitySettings: facilitySettingsView(settings), facility: effectiveFacility(pickFacility(facilities), settings), baseFacility: pickFacility(facilities) });
  }

  // 施設管理の追加の設定（文書雛形・検査会社と院内検査項目・受付ラベルと患者マーク・診療時間・帳票設定・その他設定）。
  // 見るのは眼科の役割を持つ全員、直すのは管理者。PUT は項目ごとに { expectedRevision, value }。
  if (method === "GET" && matches(parts, ["v1", "eye", "clinic-config"])) {
    return ok({ clinicConfig: await loadClinicConfig(eyeStore, orgId) });
  }
  if (method === "GET" && parts.length === 4 && matches(parts.slice(0, 3), ["v1", "eye", "clinic-config"])) {
    assertClinicConfigSection(parts[3]);
    return ok({ section: parts[3], ...(await loadClinicConfig(eyeStore, orgId, [parts[3]]))[parts[3]] });
  }
  if (method === "PUT" && parts.length === 4 && matches(parts.slice(0, 3), ["v1", "eye", "clinic-config"])) {
    const section = parts[3];
    assertClinicConfigSection(section);
    requireAccess(context, EYE_SETTINGS_ROLES, "Eye settings access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const { expectedRevision, value } = validateClinicConfigInput(section, input.body || {}, { createId });
    const current = await eyeStore.getClinicConfig(orgId, section);
    const saved = await eyeStore.saveClinicConfig(orgId, section, buildClinicConfig(current, section, value, { actor, now }), expectedRevision);
    await audit({ eventType: "eye.clinic_config_saved", targetType: "clinic_config", targetId: section, safePayload: clinicConfigChangeSummary(section, current?.value, value) });
    return ok({ section, ...clinicConfigView(section, saved) });
  }

  // 経営データの集計（期間の予約・受付の件数と受診の一覧）。CSV は画面で作る。出力したことは操作記録に残す。
  if (method === "GET" && matches(parts, ["v1", "eye", "reports", "visits"])) {
    requireAccess(context, EYE_SETTINGS_ROLES, "Reports require an administrator");
    const range = validateReportRange(url.searchParams);
    const appointments = await eyeStore.listAppointmentsInRange(orgId, range.from, range.to);
    // 会計連携の残りは別に読む。読めなくても件数の集計は返し、画面で「取得できなかった」と出す（0 件と分ける）。
    const backlog = await Promise.resolve().then(() => loadBillingBacklog({ eyeStore, platformStore, orgId, from: range.from, to: range.to })).catch(() => null);
    const report = withBillingBacklog(buildVisitReport(appointments, range), backlog);
    await audit({ eventType: "eye.report_exported", targetType: "organization", targetId: orgId, safePayload: { from: range.from, to: range.to, visitCount: report.visits.length, includeMemo: range.includeMemo } });
    return ok({ report, generatedAt: now });
  }

  // 印刷用の氏名。眼科の役割を持つ職員の一覧と、紙に載せる氏名（未設定なら空）を返す。
  if (method === "GET" && matches(parts, ["v1", "eye", "staff-profiles"])) {
    requireAccess(context, EYE_SETTINGS_ROLES, "Eye settings access is required");
    return ok({ staff: await loadEyeStaff(platformStore, eyeStore, orgId) });
  }

  if (method === "PUT" && parts.length === 4 && matches(parts.slice(0, 3), ["v1", "eye", "staff-profiles"])) {
    requireAccess(context, EYE_SETTINGS_ROLES, "Eye settings access is required");
    requirePlatformCsrf(input.headers || {}, context.session);
    const memberId = parts[3];
    const body = input.body || {};
    // 印刷用の氏名と、承認の印（承認者・承認が必要）。送られた項目だけを変える（印だけ・氏名だけの保存もできる）
    const flags = validateStaffApprovalFlags(body);
    const validated = body.printName === undefined && Object.keys(flags).length ? null : validateStaffProfileInput(body);
    const member = (await loadEyeStaff(platformStore, eyeStore, orgId)).find((item) => item.memberId === memberId);
    if (!member) throw notFoundError("staff member not found");
    // 承認者にできるのは医師（か管理者）の役割を持つ人だけ
    if (flags.approver === true && !member.eyeRoles.some((role) => EYE_FINALIZE_ROLES.includes(role))) throw badRequest("承認者にできるのは医師です。", "approver");
    const printName = validated ? validated.printName : member.printName;
    await eyeStore.saveStaffProfile(orgId, { memberId, printName, ...flags, updatedBy: actor });
    await audit({ eventType: "eye.staff_profile_saved", targetType: "staff_profile", targetId: memberId, ...(Object.keys(flags).length ? { safePayload: flags } : {}) });
    return ok({ staffProfile: { ...member, printName, ...flags, resolvedName: printableStaffName(member.displayName, printName) } });
  }

  if (method === "GET" && matches(parts, ["v1", "eye", "audit-logs"])) {
    requireAccess(context, EYE_SETTINGS_ROLES, "Eye settings access is required");
    const filters = auditLogFilters(url.searchParams);
    const page = await listAuditLogsFiltered(eyeStore, orgId, filters);
    const auditLogs = page.auditLogs;
    // 操作記録を人が読めるよう、対象患者の氏名と患者番号を添える（ID だけでは誰の記録か分からないため）。
    const patients = {};
    for (const patientId of new Set(auditLogs.map((log) => log.patientId).filter(Boolean))) {
      const patient = await Promise.resolve().then(() => platformStore.getPatient(orgId, patientId)).catch(() => null);
      if (patient) patients[patientId] = { displayName: patient.displayName, primaryPatientNumber: patient.primaryPatientNumber || "" };
    }
    // 担当はログイン ID だけでは誰か分かりにくいので、医院の職員の氏名を添える（担当の絞り込みの選択肢にも使う）。
    const actors = {};
    const members = await Promise.resolve().then(() => platformStore.listMembers(orgId)).catch(() => []);
    for (const member of members || []) {
      if (member?.memberId) actors[member.memberId] = { displayName: member.displayName || member.loginId || "", loginId: member.loginId || "" };
    }
    return ok({
      auditLogs,
      patients,
      actors,
      nextCursor: page.nextCursor,
      range: { from: filters.from || null, to: filters.to || null }
    });
  }

  return notFound("Route not found");
}

const AUDIT_PAGE_DEFAULT = 200;
const AUDIT_PAGE_MAX = 500;
const AUDIT_SCAN_BATCH = 300;
const AUDIT_SCAN_MAX = 3000;

// 期間は日本時間の日付(両端を含む)。種類・担当・患者は読み出した記録をこちらで絞る。
function auditLogFilters(params) {
  const from = params.get("from") || "";
  const to = params.get("to") || "";
  for (const [field, value] of [["from", from], ["to", to]]) {
    if (value && (!DATE_PATTERN.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)))) throw badRequest(`${field} must be YYYY-MM-DD`, field);
  }
  if (from && to && to < from) throw badRequest("to must be on or after from", "to");
  const category = params.get("category") || "";
  if (category && !AUDIT_CATEGORIES.includes(category)) throw badRequest("unknown audit category", "category");
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? AUDIT_PAGE_DEFAULT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_PAGE_MAX) throw badRequest(`limit must be 1-${AUDIT_PAGE_MAX}`, "limit");
  return {
    from,
    to,
    category,
    actor: String(params.get("actor") || "").slice(0, 200),
    patientId: String(params.get("patientId") || "").slice(0, 200),
    cursor: String(params.get("cursor") || "").slice(0, 200),
    limit
  };
}

async function listAuditLogsFiltered(eyeStore, orgId, filters) {
  const fromIso = filters.from ? new Date(`${filters.from}T00:00:00+09:00`).toISOString() : "";
  const toIso = filters.to ? new Date(Date.parse(`${filters.to}T00:00:00+09:00`) + 86400000).toISOString() : "";
  const matchesLog = (log) => (!filters.category || auditEventCategory(log.eventType) === filters.category)
    && (!filters.actor || log.actorMemberId === filters.actor)
    && (!filters.patientId || log.patientId === filters.patientId);
  const narrowed = Boolean(filters.category || filters.actor || filters.patientId);
  const batchSize = narrowed ? AUDIT_SCAN_BATCH : filters.limit;
  const auditLogs = [];
  let afterId = filters.cursor;
  let scanned = 0;
  let lastScannedId = "";
  let exhausted = false;
  while (auditLogs.length < filters.limit && scanned < AUDIT_SCAN_MAX) {
    const batch = await eyeStore.listAuditLogPage(orgId, { fromIso, toIso, afterId, limit: batchSize });
    scanned += batch.length;
    for (const log of batch) {
      lastScannedId = log.auditLogId;
      if (!matchesLog(log)) continue;
      auditLogs.push(log);
      if (auditLogs.length >= filters.limit) break;
    }
    if (batch.length < batchSize) {
      // 短い束 = 保存されている記録の終わり。束の途中でページが埋まったときだけ続きがある。
      exhausted = batch.length === 0 || lastScannedId === batch.at(-1).auditLogId;
      break;
    }
    afterId = lastScannedId;
  }
  // 最後に見た記録の次から続きを読む。読み切ったときは続きなし。
  return { auditLogs, nextCursor: exhausted || !lastScannedId ? null : lastScannedId };
}

const SEARCH_LIMIT = 50;
const WORKLIST_SCAN_LIMIT = 200;
const WORKLIST_ITEM_LIMIT = 50;

async function searchPatients(platformStore, orgId, { search, birthDate }) {
  if (birthDate) return platformStore.listPatients(orgId, { search, birthDate, limit: SEARCH_LIMIT });
  const variants = search ? patientSearchVariants(search) : [""];
  const byId = new Map();
  for (const variant of variants) {
    for (const patient of await platformStore.listPatients(orgId, { search: variant, limit: SEARCH_LIMIT })) {
      if (!byId.has(patient.patientId)) byId.set(patient.patientId, patient);
    }
  }
  return [...byId.values()].slice(0, SEARCH_LIMIT);
}

// 患者メモと、before（YYYY-MM-DD）より前のいちばん新しい受診日（来院した受付・カルテの日付）。
async function patientVisitDetails(eyeStore, orgId, patientId, before) {
  const [profile, appointments, encounters] = await Promise.all([
    eyeStore.getPatientProfile(orgId, patientId),
    eyeStore.listPatientAppointments(orgId, patientId),
    eyeStore.listPatientEncounters(orgId, patientId)
  ]);
  const dates = [
    ...appointments.filter((item) => item.checkedInAt || APPOINTMENT_ARRIVED_STATUSES.includes(item.status)).map((item) => item.date),
    ...encounters.map((item) => item.encounterDate)
  ].filter((value) => value && value < before);
  return {
    patientMemo: profile?.patientMemo || "",
    patientMemoRevision: Number.isInteger(profile?.revision) ? profile.revision : 0,
    lastVisitDate: dates.sort().at(-1) || ""
  };
}

function addIsoDays(iso, days) {
  const value = new Date(`${iso}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

async function buildWorklist(eyeStore, platformStore, orgId) {
  const [encounters, files, documents] = await Promise.all([
    eyeStore.listDraftEncounters(orgId, WORKLIST_SCAN_LIMIT),
    eyeStore.listUnreviewedPaperFiles(orgId, WORKLIST_SCAN_LIMIT),
    eyeStore.listDraftDocuments(orgId, WORKLIST_SCAN_LIMIT)
  ]);
  const newestFirst = (left, right) => String(right.updatedAt || right.createdAt).localeCompare(String(left.updatedAt || left.createdAt));
  const draftEncounters = encounters.filter((item) => item.status === "draft").sort(newestFirst);
  const paperFiles = files
    .filter((item) => item.kind === "paper_chart" && item.status === "stored" && !item.archived && !item.paper?.reviewedBy)
    .sort(newestFirst);
  const draftDocuments = documents.filter((item) => item.status === "draft").sort(newestFirst);
  // 紙カルテには氏名の写しがないので、表示する分だけ患者を引く
  const names = new Map();
  for (const patientId of new Set(paperFiles.slice(0, WORKLIST_ITEM_LIMIT).map((item) => item.patientId))) {
    const patient = await platformStore.getPatient(orgId, patientId);
    if (patient) names.set(patientId, { displayName: patient.displayName, displayNameKana: patient.displayNameKana || "", status: patient.status });
  }
  const activePaperFiles = paperFiles.filter((item) => names.get(item.patientId)?.status !== "merged");
  // 同じ日に同じ患者のカルテが 2 枚以上あるときは「2枚目」と作った時刻を出す（確定済みの 1 枚目と見分ける）
  const sheets = new Map();
  for (const date of new Set(draftEncounters.slice(0, WORKLIST_ITEM_LIMIT).map((item) => item.encounterDate))) {
    const sameDay = (await eyeStore.listEncountersByDate(orgId, date)).filter((item) => item.status === "finalized" || item.status === "draft");
    for (const [encounterId, sheet] of sameDaySheets(sameDay)) sheets.set(encounterId, sheet);
  }
  return {
    draftEncounters: draftEncounters.slice(0, WORKLIST_ITEM_LIMIT).map((item) => ({
      ...(sheets.get(item.encounterId) ? { sheet: sheets.get(item.encounterId), createdAt: item.createdAt || null } : {}),
      encounterId: item.encounterId,
      patientId: item.patientId,
      patientName: item.patientSnapshot?.displayName || "",
      patientNameKana: item.patientSnapshot?.displayNameKana || "",
      encounterDate: item.encounterDate,
      amending: Boolean(item.amendment),
      updatedAt: item.updatedAt,
      updatedBy: item.updatedBy?.displayName || ""
    })),
    unreviewedPaperCharts: activePaperFiles.slice(0, WORKLIST_ITEM_LIMIT).map((item) => ({
      fileId: item.fileId,
      patientId: item.patientId,
      patientName: names.get(item.patientId)?.displayName || "",
      patientNameKana: names.get(item.patientId)?.displayNameKana || "",
      takenOn: item.takenOn || "",
      hasSummary: Boolean(item.paper?.summary?.trim()),
      updatedAt: item.updatedAt
    })),
    draftDocuments: draftDocuments.slice(0, WORKLIST_ITEM_LIMIT).map((item) => ({
      documentId: item.documentId,
      patientId: item.patientId,
      patientName: item.patientSnapshot?.displayName || "",
      patientNameKana: item.patientSnapshot?.displayNameKana || "",
      type: item.type,
      issueDate: item.issueDate || "",
      updatedAt: item.updatedAt
    })),
    counts: {
      draftEncounters: draftEncounters.length,
      unreviewedPaperCharts: activePaperFiles.length,
      draftDocuments: draftDocuments.length
    },
    // 取得の上限に達したとき（件数は「以上」の意味になる）
    truncated: encounters.length >= WORKLIST_SCAN_LIMIT || files.length >= WORKLIST_SCAN_LIMIT || documents.length >= WORKLIST_SCAN_LIMIT
  };
}

// 眼科の役割を持つ職員と、その印刷用の氏名。
// セットの保存で「送って空にした」ときに空へ戻す項目
const SET_CLEARABLE_FIELDS = Object.freeze({ folderId: () => "", diagnoses: () => [], findingsText: () => "" });

// 施設管理の追加の設定。項目ごとに { value, revision, updatedAt, updatedBy }。読めない・保存が無いときは既定の値。
async function loadClinicConfig(eyeStore, orgId, sections = CLINIC_CONFIG_SECTIONS) {
  const entries = await Promise.all(sections.map(async (section) => {
    const stored = await Promise.resolve().then(() => eyeStore.getClinicConfig?.(orgId, section) ?? null).catch(() => null);
    return [section, clinicConfigView(section, stored)];
  }));
  return Object.fromEntries(entries);
}

// 予約の時刻を予約枠の刻みにのせる。診療時間が未設定なら予約状況の表と同じ 30 分
async function assertBookingTime(eyeStore, orgId, time) {
  if (!time) return;
  const hours = (await loadClinicConfig(eyeStore, orgId, ["clinicHours"])).clinicHours.value;
  const configured = Object.values(hours?.days || {}).some((ranges) => Array.isArray(ranges) && ranges.length > 0);
  assertTimeOnSlotStep(time, configured ? hours.slotMinutes : 30);
}

async function loadFacilitySettings(eyeStore, orgId) {
  return Promise.resolve().then(() => eyeStore.getFacilitySettings?.(orgId) ?? null).catch(() => null);
}

// 承認の設定と、この人の承認の印。読めなくても止めない（承認を使わない扱い）。
async function loadApprovalContext(eyeStore, orgId, context) {
  const [config, staffProfile] = await Promise.all([
    loadClinicConfig(eyeStore, orgId, ["approval"]),
    Promise.resolve().then(() => eyeStore.getStaffProfile(orgId, context.session.memberId)).catch(() => null)
  ]);
  const approver = staffProfile?.approver === true;
  return {
    enabled: config.approval.value.enabled === true,
    approver,
    requiresApproval: staffProfile?.requiresApproval === true,
    canApprove: approver && hasProductAccess(context.session, EYE_PRODUCT_ID, EYE_FINALIZE_ROLES),
    staffProfile: staffProfile ? { approver, requiresApproval: staffProfile.requiresApproval === true } : null
  };
}

// 承認待ち（今の版が承認待ちの確定済みカルテ）。古い順（早く頼まれたものから）。
async function listAwaitingApproval(eyeStore, orgId) {
  const rows = typeof eyeStore.listApprovalPendingEncounters === "function" ? await eyeStore.listApprovalPendingEncounters(orgId, WORKLIST_SCAN_LIMIT) : [];
  return rows.filter(isAwaitingApproval).sort((left, right) => String(left.approval.requestedAt).localeCompare(String(right.approval.requestedAt)));
}

async function loadEyeStaff(platformStore, eyeStore, orgId) {
  const [members, profiles] = await Promise.all([
    Promise.resolve().then(() => platformStore.listMembers(orgId)),
    Promise.resolve().then(() => eyeStore.listStaffProfiles(orgId))
  ]);
  const byMember = new Map((profiles || []).map((item) => [item.memberId, item]));
  return (members || [])
    .filter((member) => member?.memberId && (member.productRoles?.[EYE_PRODUCT_ID] || []).length > 0)
    .map((member) => {
      const displayName = member.displayName || member.loginId || "";
      const stored = byMember.get(member.memberId);
      const printName = stored?.printName || "";
      return {
        approver: stored?.approver === true,
        requiresApproval: stored?.requiresApproval === true,
        memberId: member.memberId,
        loginId: member.loginId || "",
        displayName,
        eyeRoles: [...(member.productRoles?.[EYE_PRODUCT_ID] || [])],
        status: member.status || "active",
        printName,
        resolvedName: printableStaffName(displayName, printName)
      };
    });
}

let cachedVoiceEngine = null;
function defaultVoiceEngine() {
  if (!cachedVoiceEngine) cachedVoiceEngine = createVoiceEngineFromEnv();
  return cachedVoiceEngine;
}

async function requireEyeContext(input, platformStore) {
  return requireProductContext(input, {
    platformStore,
    productId: EYE_PRODUCT_ID,
    productLabel: "Eye EMR",
    allowedProductRoles: EYE_READ_ROLES
  });
}

function requireAccess(context, roles, message) {
  if (!hasProductAccess(context.session, EYE_PRODUCT_ID, roles)) {
    throw forbiddenError(message);
  }
}

async function requirePatient(platformStore, orgId, patientId) {
  const patient = await platformStore.getPatient(orgId, patientId);
  if (!patient || patient.status !== "active") throw notFoundError("patient not found");
  return patient;
}

async function requireSetFolder(eyeStore, orgId, folderId) {
  const folder = (await eyeStore.listSetFolders(orgId)).find((item) => item.folderId === folderId);
  if (!folder) throw badRequest("folder not found", "folderId");
  return folder;
}

// セットとフォルダの並び: sortOrder の小さい順、同じなら名前順（listNamed の名前順を保つ安定な並べ替え）。
function sortSets(list = []) {
  return [...list].sort((left, right) => (left.sortOrder ?? 0) - (right.sortOrder ?? 0));
}

// よく使う順（使った回数 → 最後に使った日時）。使っていないものは元の順のまま後ろに並ぶ（並べ替えは安定）。
function byUsage(list = []) {
  return [...list].sort((left, right) => (Number(right.usageCount) || 0) - (Number(left.usageCount) || 0) || String(right.lastUsedAt || "").localeCompare(String(left.lastUsedAt || "")));
}

const SET_PARTS = ["prescriptions", "orders", "diagnoses", "findingsText", "plan"];

// カルテの内容からセットの中身を作る（include で選んだ項目だけ）。オーダーは予定として、処方は引き継ぎの印を外して写す。
function setContentFromEncounter(content, include) {
  const parts = {};
  if (include.prescriptions) parts.prescriptions = (content.prescriptions || []).filter((row) => row.kind === COMMENT_KIND || String(row.name || "").trim()).map(({ carriedOver, ...row }) => row);
  if (include.orders) parts.orders = (content.orders || []).filter((row) => row.kind === COMMENT_KIND || row.status !== "cancelled").map(({ status, statusChangedAt, statusChangedBy, ...row }) => row);
  if (include.diagnoses) parts.diagnoses = (content.diagnoses || []).filter((row) => String(row.name || "").trim());
  if (include.findingsText) parts.findingsText = content.findingsText || "";
  if (include.plan) parts.plan = content.plan || "";
  return parts;
}

async function requireEncounter(eyeStore, orgId, encounterId) {
  const encounter = await eyeStore.getEncounter(orgId, encounterId);
  if (!encounter) throw notFoundError("encounter not found");
  return encounter;
}

// 患者1人分のデータ出力（他社電子カルテへの移行・開示請求用）。ファイル本体は含めず、一覧と保管場所を載せる。
async function exportPatient(eyeStore, orgId, patient) {
  const [encounters, documents, files, appointments, profile] = await Promise.all([
    eyeStore.listPatientEncounters(orgId, patient.patientId),
    eyeStore.listPatientDocuments(orgId, patient.patientId),
    eyeStore.listPatientFiles(orgId, patient.patientId),
    eyeStore.listPatientAppointments(orgId, patient.patientId),
    eyeStore.getPatientProfile(orgId, patient.patientId)
  ]);
  const iol = typeof eyeStore.getIolRecords === "function" ? await eyeStore.getIolRecords(orgId, patient.patientId) : null;
  const versions = [];
  for (const encounter of encounters) versions.push(...await eyeStore.listVersions(orgId, encounter.encounterId));
  return {
    format: "halunasu-eye-patient-v1",
    patient,
    profile,
    encounters,
    encounterVersions: versions,
    documents,
    files: files.filter((item) => item.status === "stored").map(({ storagePath, ...file }) => ({ ...file, storagePath })),
    appointments,
    ...(iol?.records?.length ? { iolRecords: iolView(iol, patient.patientId).records } : {})
  };
}

// 日ごとの会計連携の対象。確定済みカルテと、その日に確定した文書を集める。
async function billingDay(eyeStore, platformStore, orgId, date) {
  const [encounters, handoffs] = await Promise.all([
    eyeStore.listEncountersByDate(orgId, date),
    eyeStore.listBillingHandoffsByDate(orgId, date)
  ]);
  const finalized = encounters.filter((item) => item.status === "finalized");
  const documentsByPatient = new Map();
  for (const patientId of new Set(finalized.map((item) => item.patientId))) {
    const documents = (await eyeStore.listPatientDocuments(orgId, patientId))
      .filter((item) => item.status === "finalized" && japanDate(item.finalizedAt) <= date && item.issueDate === date);
    documentsByPatient.set(patientId, documents);
  }
  // レセコンとの突き合わせに使う患者番号は、カルテの写しではなく最新の患者情報から取る。
  const patients = new Map();
  const drafts = encounters.filter((item) => item.status === "draft");
  for (const patientId of documentsByPatient.keys()) patients.set(patientId, await platformStore.getPatient(orgId, patientId));
  // 未確定のカルテの患者番号は表示用なので、取れなくても一覧は出す
  for (const patientId of new Set(drafts.map((item) => item.patientId))) {
    if (!patients.has(patientId)) patients.set(patientId, await Promise.resolve().then(() => platformStore.getPatient(orgId, patientId)).catch(() => null));
  }
  const usedDocuments = new Set();
  // 同じ日の同じ患者の 2 枚目以降（「2枚目」と作った時刻を出す）
  const sheets = sameDaySheets(encounters.filter((item) => item.status === "finalized" || item.status === "draft"));
  const billing = finalized.map((encounter) => {
    const documents = (documentsByPatient.get(encounter.patientId) || []).filter((item) => !usedDocuments.has(item.documentId));
    for (const document of documents) usedDocuments.add(document.documentId);
    const current = patients.get(encounter.patientId);
    const built = buildBillingEncounter({
      ...encounter,
      patientSnapshot: { ...encounter.patientSnapshot, primaryPatientNumber: current?.primaryPatientNumber || "" }
    }, documents);
    // 承認待ち・差し戻しでも会計は止めない（一覧に「未承認」と出す）。患者番号・数量が空なら blockers で知らせ、連携は止める。
    return { ...built, patientId: encounter.patientId, createdAt: encounter.createdAt || null, sheet: sheets.get(encounter.encounterId) || null, blockers: handoffBlockers(built), handoff: handoffStatus(built, handoffs), approval: approvalBrief(encounter) };
  });
  // 再連携が必要なものには、修正の理由（その版を確定したときの理由）を添える。
  for (const item of billing) {
    if (item.handoff.state !== "changed" || !(item.version > 1)) continue;
    const version = await eyeStore.getVersion(orgId, `${item.encounterId}_v${item.version}`);
    item.amendmentReason = version?.amendmentReason || "";
  }
  return {
    date,
    encounters: billing,
    // 未確定のカルテ。修正中（連携済みのあとで医師が開いた）かどうかが分かるよう、最後の連携と修正の理由を付ける。
    drafts: drafts.map((item) => ({
      ...encounterSummary(item),
      patientSnapshot: { ...item.patientSnapshot, primaryPatientNumber: patients.get(item.patientId)?.primaryPatientNumber || item.patientSnapshot?.primaryPatientNumber || "" },
      amendmentReason: item.amendment?.reason || "",
      amendmentRequestedAt: item.amendment?.requestedAt || null,
      createdAt: item.createdAt || null,
      sheet: sheets.get(item.encounterId) || null,
      handoff: lastHandoffOf(item.encounterId, handoffs)
    })),
    handoffs: handoffs.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt))).map(handoffListItem)
  };
}

function lastHandoffOf(encounterId, handoffs) {
  const latest = latestHandoffOf(encounterId, handoffs);
  if (!latest) return { state: "pending" };
  const entry = latest.encounters.find((item) => item.encounterId === encounterId);
  return { state: "handed_off", handoffId: latest.handoffId, version: entry.version, at: latest.createdAt, by: latest.createdBy };
}

function createHashHex(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function loadProfile(eyeStore, orgId, patientId, encounters) {
  const saved = await eyeStore.getPatientProfile(orgId, patientId);
  // 患者メモより前に保存したプロファイルは patientMemo を持たない。空として返す。
  return saved ? { ...saved, patientMemo: saved.patientMemo || "" } : deriveProfileFromHistory({ orgId, patientId, encounters });
}

// カルテを確定して保存する（確定の API と診察終了で共通）。止める条件は finalizeEncounter が決める。
async function finalizeAndSave({ eyeStore, orgId, current, expectedRevision, actor, now, audit, context = null, amendmentReason = "" }) {
  const history = await eyeStore.listPatientEncounters(orgId, current.patientId);
  const profile = await loadProfile(eyeStore, orgId, current.patientId, history);
  const diagnoses = profile.derived && current.content.diagnoses?.length
    ? current.content.diagnoses
    : diagnosesForEncounter(profile, current.encounterDate);
  const finalized = finalizeEncounter(
    { ...current, content: { ...current.content, diagnoses } },
    { actor, now, profile, amendmentReason }
  );
  const { version, warnings } = finalized;
  // 承認（指導医）: 設定が有効で、確定した人が承認が必要なら、この版を承認待ちにする（approval.js）
  const approvalContext = context ? await loadApprovalContext(eyeStore, orgId, context) : { enabled: false, staffProfile: null };
  const requirement = approvalRequirement({ enabled: approvalContext.enabled, staffProfile: approvalContext.staffProfile, current });
  const encounter = applyFinalizeApproval(finalized.encounter, version, { requirement, actor, now });
  await eyeStore.replaceEncounter(orgId, encounter, expectedRevision, version);
  invalidateLearningCache(eyeStore, orgId);
  await audit({
    eventType: "eye.encounter_finalized",
    targetType: "encounter",
    targetId: encounter.encounterId,
    patientId: encounter.patientId,
    safePayload: { version: version.version, contentHash: version.contentHash, warningCodes: version.warningCodes }
  });
  if (requirement === "pending") {
    await audit({ eventType: "eye.encounter_approval_requested", targetType: "encounter", targetId: encounter.encounterId, patientId: encounter.patientId, safePayload: { version: version.version } });
  }
  return { encounter, version, warnings, profile };
}

// 受付の状態を変えて保存する（状態の API・診察終了・会計連携で共通）。
// その日にこの患者のカルテがある受付は取消にできない（デジカルと同じ）。同じ状態への変更は保存しない。
async function moveAppointmentStatus({ eyeStore, orgId, current, status, expectedRevision, actor, now, audit }) {
  if (status === "cancelled" && current.patientId && current.status !== "cancelled") {
    const encounters = await eyeStore.listEncountersByDate(orgId, current.date);
    if (encounters.some((item) => item.patientId === current.patientId)) {
      throw conflictError("この日のカルテがある受付は取り消せません。");
    }
  }
  const { appointment, assignQueueNumber, changed } = applyAppointmentStatus(current, status, { actor, now });
  if (!changed) return { appointment: current, changed: false };
  const saved = await eyeStore.replaceAppointment(orgId, appointment, expectedRevision, { assignQueueNumber });
  await audit({ eventType: "eye.appointment_status_changed", targetType: "appointment", targetId: saved.appointmentId, patientId: saved.patientId, safePayload: { from: current.status, to: saved.status } });
  return { appointment: saved, changed: true };
}

// 診察終了で動かす受付。指定があればそれ（同じ患者・同じ日に限る）、なければその日の有効な受付がちょうど 1 件のとき。
function closeTargetAppointment(dayAppointments, encounter, appointmentId) {
  if (appointmentId) {
    const appointment = dayAppointments.find((item) => item.appointmentId === appointmentId);
    if (!appointment || appointment.patientId !== encounter.patientId) {
      throw badRequest("appointment must belong to the same patient and date as the encounter", "appointmentId");
    }
    return { appointment, error: null };
  }
  const candidates = dayAppointments.filter((item) => item.patientId === encounter.patientId && isActiveAppointmentStatus(item.status));
  if (candidates.length === 1) return { appointment: candidates[0], error: null };
  return {
    appointment: null,
    error: candidates.length === 0
      ? { code: "no_appointment", message: "この日の受付がないため、受付の状態は変えていません。" }
      : { code: "multiple_appointments", message: "この日の受付が複数あるため、受付の状態は変えていません。", appointmentIds: candidates.map((item) => item.appointmentId) }
  };
}

// カルテの上部に出す受付（同じ患者・同じ日。有効な受付を診察中・診察待の順に優先し、無ければ取消以外の最後の受付）。
export function visitAppointmentOf(dayAppointments = [], encounter) {
  const mine = dayAppointments.filter((item) => item.patientId === encounter.patientId && item.status !== "cancelled");
  const rank = (item) => {
    const index = ["in_consult", "waiting_doctor", "in_exam", "in_treatment", "checked_in"].indexOf(item.status);
    return index < 0 ? (isActiveAppointmentStatus(item.status) ? 50 : 99) : index;
  };
  const appointment = [...mine].sort((left, right) => rank(left) - rank(right))[0];
  if (!appointment) return null;
  return {
    appointmentId: appointment.appointmentId,
    status: appointment.status,
    time: appointment.time || "",
    receptionMemo: appointment.note || ""
  };
}

// 担当医は、この医院の眼科で医師の役割を持つ有効な職員に限る。
async function requireDoctorMember(platformStore, orgId, memberId) {
  const member = await platformStore.getMember(orgId, memberId);
  const roles = member?.productRoles?.[EYE_PRODUCT_ID] || [];
  if (!member || (member.status && member.status !== "active") || !roles.includes("doctor")) {
    throw badRequest("doctorMemberId must be an active doctor of this clinic", "doctorMemberId");
  }
  return member;
}

// 患者ごとの会計連携の状態（その日）。連携の記録がない日は、品目を組み立てずに確定の有無だけで決める。
async function billingStatesByPatient(eyeStore, platformStore, orgId, date, encounters) {
  const states = new Map();
  const add = (patientId, state) => states.set(patientId, [...(states.get(patientId) || []), state]);
  const handoffs = await eyeStore.listBillingHandoffsByDate(orgId, date);
  if (handoffs.length === 0) {
    for (const encounter of encounters) add(encounter.patientId, encounter.status === "finalized" ? "pending" : "draft");
  } else {
    const day = await billingDay(eyeStore, platformStore, orgId, date);
    const finalizedPatients = new Map(encounters.map((item) => [item.encounterId, item.patientId]));
    for (const item of day.encounters) add(finalizedPatients.get(item.encounterId) || item.patient?.patientId, item.handoff.state);
    for (const item of day.drafts) add(item.patientId, "draft");
  }
  return new Map([...states].map(([patientId, list]) => [patientId, summarizeBillingState(list)]));
}

// 会計連携の記録を作る（まとめての連携と 1 人分の連携で共通）。
async function createHandoff({ eyeStore, orgId, date, selected, dayAppointments = [], appointmentId = "", actor, now, audit }) {
  const csv = billingCsv(selected);
  const handoffId = createId("ebh");
  const fileName = billingFileName({
    date,
    handoffId,
    again: selected.some((item) => item.handoff && item.handoff.state !== "pending"),
    entries: selected.map((item) => ({
      queueNumber: queueNumberOf(dayAppointments, item.patientId, appointmentId),
      patientNumber: item.patient?.primaryPatientNumber || "",
      version: item.version
    }))
  });
  const handoff = {
    handoffId,
    orgId,
    date,
    fileName,
    encounters: selected.map(handoffSnapshotOf),
    csvSha256: createHashHex(csv),
    createdBy: actor,
    createdAt: now
  };
  await eyeStore.createBillingHandoff(orgId, handoff);
  await audit({ eventType: "eye.billing_handed_off", targetType: "billing_handoff", targetId: handoff.handoffId, safePayload: { date, encounterCount: selected.length } });
  return { handoff, csv };
}

// ファイル名に使う受付番号。指定の受付、なければその患者のこの日の受付（取消・不在を除く）で番号のあるもの。
function queueNumberOf(dayAppointments, patientId, appointmentId = "") {
  const mine = dayAppointments.filter((item) => item.patientId === patientId);
  const chosen = (appointmentId && mine.find((item) => item.appointmentId === appointmentId))
    || mine.find((item) => item.status === "checkout" && item.queueNumber)
    || mine.find((item) => item.queueNumber && !["cancelled", "absent", "no_show"].includes(item.status));
  return chosen?.queueNumber || "";
}

// 連携に合わせて受付の状態を動かす（既定は 会計待 → 会計済、取り消しは 会計済 → 会計待）。
// 受付の指定があればそれ、なければその患者の from の受付がちょうど 1 件のとき。失敗しても連携は取り消さず appointmentError で知らせる。
async function settleAppointment({ eyeStore, orgId, dayAppointments, patientId, appointmentId = "", from = "checkout", to = "done", actor, now, audit }) {
  let appointment = null;
  let appointmentMoved = false;
  let appointmentError = null;
  if (appointmentId) {
    appointment = dayAppointments.find((item) => item.appointmentId === appointmentId && item.patientId === patientId) || null;
    if (!appointment) appointmentError = { code: "appointment_not_found", message: "この患者のこの日の受付が見つかりません。" };
  } else {
    const candidates = dayAppointments.filter((item) => item.patientId === patientId && item.status === from);
    appointment = candidates.length === 1 ? candidates[0] : null;
    if (candidates.length > 1) appointmentError = { code: "multiple_appointments", message: `${from === "checkout" ? "会計待" : "会計済"}の受付が複数あるため、受付の状態は変えていません。` };
  }
  if (appointment && appointment.status === from) {
    try {
      const saved = await moveAppointmentStatus({ eyeStore, orgId, current: appointment, status: to, expectedRevision: appointment.revision, actor, now, audit });
      appointment = saved.appointment;
      appointmentMoved = saved.changed;
    } catch (error) {
      appointmentError = { code: toErrorCode(error.name || "Error"), message: error.message || "受付の状態を変えられませんでした。" };
    }
  }
  return { appointment, appointmentMoved, appointmentError };
}

async function requireAppointment(eyeStore, orgId, appointmentId) {
  const appointment = await eyeStore.getAppointment(orgId, appointmentId);
  if (!appointment) throw notFoundError("appointment not found");
  return appointment;
}

async function resolveCopySource(eyeStore, orgId, patientId, validated) {
  if (validated.content || validated.visitType === "initial") return null;
  const history = await eyeStore.listPatientEncounters(orgId, patientId);
  if (validated.copyFromEncounterId) {
    const source = history.find((encounter) => encounter.encounterId === validated.copyFromEncounterId);
    if (!source || source.status !== "finalized") throw badRequest("copy source must be a finalized encounter of the same patient", "copyFromEncounterId");
    return source;
  }
  return history.filter((encounter) => encounter.status === "finalized" && encounter.encounterDate <= validated.encounterDate).at(-1) || null;
}

// 次回の診療予定を立てたカルテ: この受診日以前に確定した、いちばん新しいカルテ。
async function resolvePlanSource(eyeStore, orgId, patientId, encounterDate) {
  const history = await eyeStore.listPatientEncounters(orgId, patientId);
  const finalized = history.filter((encounter) => encounter.status === "finalized" && encounter.encounterDate <= encounterDate);
  return previousFinalizedEncounter(finalized, { encounterId: "", encounterDate }) || null;
}

function patientInput(body = {}) {
  const allowed = ["displayName", "displayNameKana", "birthDate", "sex", "primaryPatientNumber", "contact", "notes"];
  return Object.fromEntries(allowed.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
}

function requiredRevision(body = {}) {
  const expectedRevision = Number(body?.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw badRequest("expectedRevision must be a positive integer", "expectedRevision");
  }
  return expectedRevision;
}

function actorOf(context) {
  return {
    memberId: context.session.memberId,
    loginId: context.session.loginId,
    displayName: context.member?.displayName || context.session.loginId
  };
}

function versionSummary(version) {
  return {
    versionId: version.versionId,
    version: version.version,
    contentHash: version.contentHash,
    amendmentReason: version.amendmentReason,
    // 確定したときに出ていた確認事項のコード（修正の確定で、前の版で確認済みの警告を畳むのに使う）
    warningCodes: version.warningCodes || [],
    finalizedBy: version.finalizedBy,
    finalizedAt: version.finalizedAt
  };
}

function contextView(context) {
  return {
    orgId: context.session.orgId,
    memberId: context.session.memberId,
    organizationCode: context.session.organizationCode,
    loginId: context.session.loginId,
    displayName: context.member?.displayName || context.session.loginId,
    globalRoles: context.session.globalRoles || [],
    productRoles: context.session.productRoles || {},
    eyeRoles: context.session.productRoles?.[EYE_PRODUCT_ID] || [],
    canWrite: hasProductAccess(context.session, EYE_PRODUCT_ID, EYE_WRITE_ROLES),
    canRegisterPatients: hasProductAccess(context.session, EYE_PRODUCT_ID, PATIENT_WRITE_ROLES),
    canFinalize: hasProductAccess(context.session, EYE_PRODUCT_ID, EYE_FINALIZE_ROLES),
    canManageSettings: hasProductAccess(context.session, EYE_PRODUCT_ID, EYE_SETTINGS_ROLES),
    canReceive: hasProductAccess(context.session, EYE_PRODUCT_ID, EYE_RECEPTION_ROLES),
    canEditProfile: hasProductAccess(context.session, EYE_PRODUCT_ID, EYE_PROFILE_ROLES),
    canEditDiagnoses: hasProductAccess(context.session, EYE_PRODUCT_ID, EYE_FINALIZE_ROLES),
    canWriteDocuments: hasProductAccess(context.session, EYE_PRODUCT_ID, EYE_DOCUMENT_ROLES),
    canManageSets: hasProductAccess(context.session, EYE_PRODUCT_ID, EYE_SET_ROLES)
  };
}

function timestamp(input) {
  const value = typeof input.now === "function" ? input.now() : input.now;
  return (value instanceof Date ? value : new Date()).toISOString();
}

function examProgress(exam = {}) {
  const sides = [exam.od || {}, exam.os || {}];
  return {
    va: sides.some((side) => Boolean(side.vaUncorrected || side.vaCorrected)),
    iop: sides.some((side) => Number.isFinite(side.iop))
  };
}

// 診療日は日本時間で決める。
function today(input) {
  const value = typeof input.now === "function" ? input.now() : input.now;
  return japanDate(value instanceof Date ? value : new Date());
}

async function readJsonBody(req, maxBytes) {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return undefined;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error("Request body is too large");
      error.name = "PayloadTooLargeError";
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const rawBody = Buffer.concat(chunks).toString("utf8").trim();
  if (!rawBody) return {};
  try {
    return JSON.parse(rawBody);
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
}

async function readRawBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error("File is too large");
      error.name = "PayloadTooLargeError";
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sendRaw(res, response) {
  res.writeHead(response.statusCode, {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-disposition": "inline",
    ...response.headers
  });
  res.end(response.raw);
}

function sendJson(res, statusCode, body, headers = {}) {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers
  });
  res.end(JSON.stringify(body));
}

function ok(body, headers = {}) {
  return { statusCode: 200, body, headers };
}

function created(body, headers = {}) {
  return { statusCode: 201, body, headers };
}

function noContent(headers = {}) {
  return { statusCode: 204, body: {}, headers };
}

function notFound(message) {
  return { statusCode: 404, body: { error: "not_found", message } };
}

function notFoundError(message) {
  const error = new Error(message);
  error.name = "NotFoundError";
  error.statusCode = 404;
  return error;
}

function conflictError(message) {
  const error = new Error(message);
  error.name = "ConflictError";
  error.statusCode = 409;
  return error;
}

function badRequest(message, field) {
  const error = new Error(message);
  error.name = "BadRequestError";
  error.statusCode = 400;
  error.field = field;
  return error;
}

function errorResponse(error) {
  const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
  return {
    statusCode,
    body: {
      error: statusCode === 500 ? "internal_error" : (publicAuthErrorCode(error) || toErrorCode(error.name)),
      message: statusCode === 500 ? "Internal server error" : error.message,
      field: error.field,
      details: statusCode === 500 ? undefined : error.details
    }
  };
}

function withCors(input, response) {
  return { ...response, headers: { ...corsHeaders(input), ...response.headers } };
}

function corsHeaders(input) {
  const origin = headerValue(input.headers || {}, "origin");
  if (!origin || !isAllowedOrigin(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, x-csrf-token",
    "vary": "Origin"
  };
}

function isAllowedOrigin(origin) {
  return [
    "https://eye.halunasu.com",
    "https://eye.stg.halunasu.com",
    "https://halunasu-eye-stg.netlify.app",
    "https://halunasu-eye-prod.netlify.app"
  ].includes(origin)
    || String(process.env.HALUNASU_ALLOWED_WEB_ORIGINS || "").split(",").map((value) => value.trim()).includes(origin)
    || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/u.test(origin);
}

function headerValue(headers, name) {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  const value = key ? headers[key] : undefined;
  return Array.isArray(value) ? value.join("; ") : value;
}

function matches(parts, expected) {
  return parts.length === expected.length && expected.every((part, index) => part === parts[index]);
}

function toErrorCode(name) {
  return String(name || "Error")
    .replace(/Error$/u, "")
    .replace(/([a-z])([A-Z])/gu, "$1_$2")
    .toLowerCase() || "error";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.EYE_API_PORT || process.env.PORT || 8087);
  createEyeApiServer().listen(port, () => {
    console.log(`eye-api listening on :${port}`);
  });
}
