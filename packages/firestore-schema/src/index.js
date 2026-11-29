export const collections = Object.freeze({
  organizations: "organizations",
  organizationCodes: "organization_codes",
  loginIdentities: "login_identities",
  signupApplications: "signup_applications",
  signupEmailTokens: "signup_email_tokens",
  passwordSetupTokens: "password_setup_tokens",
  stripeEventReceipts: "stripe_event_receipts",
  rateLimits: "rate_limits",
  sidecarDeviceAuthorizations: "sidecar_device_authorizations",
  sidecarDeviceGrants: "sidecar_device_grants",
  members: "members",
  facilities: "facilities",
  departments: "departments",
  patients: "patients",
  patientIdentifierIndex: "patient_identifier_index",
  patientAliases: "aliases",
  productEntitlements: "product_entitlements",
  auditEvents: "audit_events",
  dataRequests: "data_requests",
  chartingEncounters: "charting_encounters",
  feeSettings: "fee_settings",
  feeBillingHistory: "fee_billing_history",
  feeSessions: "fee_sessions",
  feeExtractionSnapshots: "fee_extraction_snapshots",
  feeExtractionFeedbackEvents: "fee_extraction_feedback_events",
  feeStandingBillingProfiles: "fee_standing_billing_profiles",
  feePatientChargeContracts: "fee_patient_charge_contracts",
  feeMonthlyExclusionResolutions: "fee_monthly_exclusion_resolutions",
  feeCareEvidenceOutbox: "fee_care_evidence_outbox",
  sidecarCalculationDrafts: "sidecar_calculation_drafts",
  sidecarAdoptionGuards: "sidecar_adoption_guards",
  careFeeEpisodes: "care_fee_episodes",
  careFeeMonthlyClaims: "care_fee_monthly_claims",
  careFeeMonthlyRuns: "care_fee_monthly_runs",
  careFeeFacilitySettings: "care_fee_facility_settings",
  careFeeImportJobs: "care_fee_import_jobs",
  careFeeEvidenceReceipts: "care_fee_evidence_receipts",
  careFeeAuditLogs: "care_fee_audit_logs",
  eyeEncounters: "eye_encounters",
  eyeEncounterVersions: "eye_encounter_versions",
  eyeDrugPresets: "eye_drug_presets",
  eyeAuditLogs: "eye_audit_logs",
  eyeAppointments: "eye_appointments",
  eyePatientProfiles: "eye_patient_profiles",
  eyeOrderSets: "eye_order_sets",
  eyeSetFolders: "eye_set_folders",
  eyeDocuments: "eye_documents",
  eyeFiles: "eye_files",
  eyeBillingHandoffs: "eye_billing_handoffs",
  eyePhrases: "eye_phrases",
  eyeStaffProfiles: "eye_staff_profiles",
  eyeFacilitySettings: "eye_facility_settings",
  eyeClinicConfig: "eye_clinic_config",
  eyeIolRecords: "eye_iol_records",
  eyeDailyCounters: "eye_daily_counters",
  eyeReceptionSettings: "eye_reception_settings",
  eyePatientMarks: "eye_patient_marks",
  eyeChartTemplates: "eye_chart_templates",
  eyeVoiceConsents: "eye_voice_consents",
  eyeVoiceSessions: "eye_voice_sessions",
  referrals: "referrals"
});

export function organizationPath(orgId) {
  return joinPath(collections.organizations, segment(orgId, "orgId"));
}

export function organizationCodePath(organizationCode) {
  return joinPath(collections.organizationCodes, segment(organizationCode, "organizationCode"));
}

export function signupApplicationPath(applicationId) {
  return joinPath(collections.signupApplications, segment(applicationId, "applicationId"));
}

export function signupEmailTokenPath(token) {
  return joinPath(collections.signupEmailTokens, segment(token, "token"));
}

export function passwordSetupTokenPath(token) {
  return joinPath(collections.passwordSetupTokens, segment(token, "token"));
}

export function stripeEventReceiptPath(eventId) {
  return joinPath(collections.stripeEventReceipts, segment(eventId, "eventId"));
}

export function rateLimitPath(key) {
  return joinPath(collections.rateLimits, segment(key, "key"));
}

export function sidecarDeviceAuthorizationPath(deviceAuthId) {
  return joinPath(
    collections.sidecarDeviceAuthorizations,
    segment(deviceAuthId, "deviceAuthId")
  );
}

export function sidecarDeviceGrantPath(grantRecordId) {
  return joinPath(collections.sidecarDeviceGrants, segment(grantRecordId, "grantRecordId"));
}

export function loginIdentityKey(organizationCode, loginId) {
  return `${segment(organizationCode, "organizationCode")}:${segment(loginId, "loginId")}`;
}

export function loginIdentityPath(organizationCode, loginId) {
  return joinPath(collections.loginIdentities, loginIdentityKey(organizationCode, loginId));
}

export function organizationSubcollectionPath(orgId, collectionName) {
  return `${organizationPath(orgId)}/${segment(collectionName, "collectionName")}`;
}

export function memberPath(orgId, memberId) {
  return orgDocPath(orgId, collections.members, memberId, "memberId");
}

export function facilityPath(orgId, facilityId) {
  return orgDocPath(orgId, collections.facilities, facilityId, "facilityId");
}

export function departmentPath(orgId, departmentId) {
  return orgDocPath(orgId, collections.departments, departmentId, "departmentId");
}

export function patientPath(orgId, patientId) {
  return orgDocPath(orgId, collections.patients, patientId, "patientId");
}

export function patientIdentifierIndexPath(orgId, identifierIndexId) {
  return orgDocPath(
    orgId,
    collections.patientIdentifierIndex,
    identifierIndexId,
    "identifierIndexId"
  );
}

export function patientAliasPath(orgId, patientId, aliasId) {
  return [
    patientPath(orgId, patientId),
    collections.patientAliases,
    segment(aliasId, "aliasId")
  ].join("/");
}

export function productEntitlementPath(orgId, productId) {
  return orgDocPath(orgId, collections.productEntitlements, productId, "productId");
}

export function auditEventPath(orgId, eventId) {
  return orgDocPath(orgId, collections.auditEvents, eventId, "eventId");
}

export function dataRequestPath(orgId, requestId) {
  return orgDocPath(orgId, collections.dataRequests, requestId, "requestId");
}

export function chartingEncounterPath(orgId, encounterId) {
  return orgDocPath(orgId, collections.chartingEncounters, encounterId, "encounterId");
}

export function feeSessionPath(orgId, feeSessionId) {
  return orgDocPath(orgId, collections.feeSessions, feeSessionId, "feeSessionId");
}

export function feeExtractionSnapshotPath(orgId, snapshotId) {
  return orgDocPath(orgId, collections.feeExtractionSnapshots, snapshotId, "snapshotId");
}

export function feeExtractionFeedbackEventPath(orgId, eventId) {
  return orgDocPath(
    orgId,
    collections.feeExtractionFeedbackEvents,
    eventId,
    "eventId"
  );
}

export function feeStandingBillingProfilePath(orgId, standingFactId) {
  return orgDocPath(
    orgId,
    collections.feeStandingBillingProfiles,
    standingFactId,
    "standingFactId"
  );
}

export function feePatientChargeContractPath(orgId, patientChargeContractId) {
  return orgDocPath(
    orgId,
    collections.feePatientChargeContracts,
    patientChargeContractId,
    "patientChargeContractId"
  );
}

export function feeMonthlyExclusionResolutionPath(orgId, resolutionId) {
  return orgDocPath(
    orgId,
    collections.feeMonthlyExclusionResolutions,
    resolutionId,
    "resolutionId"
  );
}

export function feeCareEvidenceOutboxPath(orgId, eventId) {
  return orgDocPath(
    orgId,
    collections.feeCareEvidenceOutbox,
    eventId,
    "eventId"
  );
}

export function sidecarCalculationDraftPath(orgId, sidecarDraftId) {
  return orgDocPath(orgId, collections.sidecarCalculationDrafts, sidecarDraftId, "sidecarDraftId");
}

export function sidecarAdoptionGuardPath(orgId, fingerprint) {
  return orgDocPath(orgId, collections.sidecarAdoptionGuards, fingerprint, "fingerprint");
}

export function careFeeEpisodePath(orgId, episodeId) {
  return orgDocPath(orgId, collections.careFeeEpisodes, episodeId, "episodeId");
}

export function careFeeMonthlyClaimPath(orgId, claimId) {
  return orgDocPath(orgId, collections.careFeeMonthlyClaims, claimId, "claimId");
}

export function careFeeMonthlyRunPath(orgId, runId) {
  return orgDocPath(orgId, collections.careFeeMonthlyRuns, runId, "runId");
}

export function careFeeFacilitySettingsPath(orgId, facilityId) {
  return orgDocPath(orgId, collections.careFeeFacilitySettings, facilityId, "facilityId");
}

export function careFeeImportJobPath(orgId, importJobId) {
  return orgDocPath(orgId, collections.careFeeImportJobs, importJobId, "importJobId");
}

export function careFeeEvidenceReceiptPath(orgId, receiptId) {
  return orgDocPath(orgId, collections.careFeeEvidenceReceipts, receiptId, "receiptId");
}

export function careFeeAuditLogPath(orgId, auditLogId) {
  return orgDocPath(orgId, collections.careFeeAuditLogs, auditLogId, "auditLogId");
}

export function eyeEncounterPath(orgId, encounterId) {
  return orgDocPath(orgId, collections.eyeEncounters, encounterId, "encounterId");
}

export function eyeEncounterVersionPath(orgId, versionId) {
  return orgDocPath(orgId, collections.eyeEncounterVersions, versionId, "versionId");
}

export function eyeDrugPresetPath(orgId, presetId) {
  return orgDocPath(orgId, collections.eyeDrugPresets, presetId, "presetId");
}

export function eyeBillingHandoffPath(orgId, handoffId) {
  return orgDocPath(orgId, collections.eyeBillingHandoffs, handoffId, "handoffId");
}

export function eyeFilePath(orgId, fileId) {
  return orgDocPath(orgId, collections.eyeFiles, fileId, "fileId");
}

export function eyeDocumentPath(orgId, documentId) {
  return orgDocPath(orgId, collections.eyeDocuments, documentId, "documentId");
}

export function eyeOrderSetPath(orgId, setId) {
  return orgDocPath(orgId, collections.eyeOrderSets, setId, "setId");
}

export function eyeSetFolderPath(orgId, folderId) {
  return orgDocPath(orgId, collections.eyeSetFolders, folderId, "folderId");
}

export function eyePhrasePath(orgId, phraseId) {
  return orgDocPath(orgId, collections.eyePhrases, phraseId, "phraseId");
}

export function eyeStaffProfilePath(orgId, memberId) {
  return orgDocPath(orgId, collections.eyeStaffProfiles, memberId, "memberId");
}

// 医療機関情報（眼科カルテの設定）。医院ごとに 1 件。
export function eyeFacilitySettingsPath(orgId) {
  return orgDocPath(orgId, collections.eyeFacilitySettings, "default", "settingsId");
}

// 受付の設定（受付メモのラベル・患者マークの定義）。医院ごとに 1 件。
export function eyeReceptionSettingsPath(orgId) {
  return orgDocPath(orgId, collections.eyeReceptionSettings, "default", "settingsId");
}

// 患者マーク（車椅子・難聴など、受付一覧の行頭に出す印）。患者ごとに 1 件。
export function eyePatientMarksPath(orgId, patientId) {
  return orgDocPath(orgId, collections.eyePatientMarks, patientId, "patientId");
}

// 施設管理の追加の設定（文書雛形・検査会社・受付ラベルなど）。医院ごと・項目ごとに 1 件。
export function eyeClinicConfigPath(orgId, section) {
  return orgDocPath(orgId, collections.eyeClinicConfig, section, "section");
}

// 記載の型（医師ごとの主訴・所見のひな形）。医師ごとに 1 件。
export function eyeChartTemplatePath(orgId, memberId) {
  return orgDocPath(orgId, collections.eyeChartTemplates, memberId, "memberId");
}

export function eyePatientProfilePath(orgId, patientId) {
  return orgDocPath(orgId, collections.eyePatientProfiles, patientId, "patientId");
}

// IOL（眼内レンズ）の記録。患者ごとに 1 件（records の配列と revision）。
export function eyeIolRecordsPath(orgId, patientId) {
  return orgDocPath(orgId, collections.eyeIolRecords, patientId, "patientId");
}

// 音声の録音への同意。患者ごとに 1 件（撤回までは有効）。
export function eyeVoiceConsentPath(orgId, patientId) {
  return orgDocPath(orgId, collections.eyeVoiceConsents, patientId, "patientId");
}

// 音声 → 文字起こし → 下書きの 1 回分（音声本体は GCS の voice/ の下。取り込み・破棄で消す）。
export function eyeVoiceSessionPath(orgId, sessionId) {
  return orgDocPath(orgId, collections.eyeVoiceSessions, sessionId, "sessionId");
}

export function eyeAppointmentPath(orgId, appointmentId) {
  return orgDocPath(orgId, collections.eyeAppointments, appointmentId, "appointmentId");
}

export function eyeDailyCounterPath(orgId, date) {
  return orgDocPath(orgId, collections.eyeDailyCounters, date, "date");
}

export function eyeAuditLogPath(orgId, auditLogId) {
  return orgDocPath(orgId, collections.eyeAuditLogs, auditLogId, "auditLogId");
}

export function feeSettingsPath(orgId, facilityId = "default") {
  return orgDocPath(orgId, collections.feeSettings, facilityId || "default", "facilityId");
}

export function feeBillingHistoryPath(orgId, historyEventId) {
  return orgDocPath(orgId, collections.feeBillingHistory, historyEventId, "historyEventId");
}

export function referralPath(orgId, referralId) {
  return orgDocPath(orgId, collections.referrals, referralId, "referralId");
}

export function orgDocPath(orgId, collectionName, documentId, documentLabel = "documentId") {
  return [
    organizationPath(orgId),
    segment(collectionName, "collectionName"),
    segment(documentId, documentLabel)
  ].join("/");
}

export function joinPath(...parts) {
  return parts.map((part) => segment(part, "pathPart")).join("/");
}

export function segment(value, label) {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a string`);
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new TypeError(`${label} is required`);
  }

  if (trimmed.includes("/")) {
    throw new TypeError(`${label} must not contain "/"`);
  }

  return trimmed;
}
