import { sortByDate } from "../../../../packages/eye-core/src/index.js";
import { createId } from "../ids.js";

export class MemoryEyeStore {
  constructor(options = {}) {
    this.now = options.now || (() => new Date());
    this.idFactory = options.idFactory || createId;
    this.encounters = new Map();
    this.versions = new Map();
    this.drugPresets = new Map();
    this.auditLogs = new Map();
    this.appointments = new Map();
    this.dailyCounters = new Map();
    this.patientProfiles = new Map();
    this.orderSets = new Map();
    this.setFolders = new Map();
    this.phrases = new Map();
    this.staffProfiles = new Map();
    this.facilitySettings = new Map();
    this.receptionSettings = new Map();
    this.patientMarks = new Map();
    this.clinicConfig = new Map();
    this.chartTemplates = new Map();
    this.documents = new Map();
    this.files = new Map();
    this.billingHandoffs = new Map();
    this.iolRecords = new Map();
    this.voiceConsents = new Map();
    this.voiceSessions = new Map();
  }

  createBillingHandoff(orgId, handoff) {
    this.forOrg(this.billingHandoffs, orgId).set(handoff.handoffId, clone(handoff));
    return clone(handoff);
  }

  getBillingHandoff(orgId, handoffId) {
    return cloneOrNull(this.forOrg(this.billingHandoffs, orgId).get(handoffId));
  }

  listBillingHandoffsByDate(orgId, date) {
    return [...this.forOrg(this.billingHandoffs, orgId).values()].filter((item) => item.date === date).map(clone);
  }

  listBillingHandoffsInRange(orgId, from, to) {
    return [...this.forOrg(this.billingHandoffs, orgId).values()].filter((item) => item.date >= from && item.date <= to).map(clone);
  }

  replaceBillingHandoff(orgId, handoff) {
    const records = this.forOrg(this.billingHandoffs, orgId);
    if (!records.has(handoff.handoffId)) throw storeError("NotFoundError", 404, "billing handoff not found");
    records.set(handoff.handoffId, clone(handoff));
    return clone(handoff);
  }

  createFile(orgId, file) {
    const records = this.forOrg(this.files, orgId);
    if (records.has(file.fileId)) throw storeError("ConflictError", 409, "file already exists");
    records.set(file.fileId, clone(file));
    return clone(file);
  }

  getFile(orgId, fileId) {
    return cloneOrNull(this.forOrg(this.files, orgId).get(fileId));
  }

  listPatientFiles(orgId, patientId) {
    return [...this.forOrg(this.files, orgId).values()]
      .filter((item) => item.patientId === patientId)
      .sort((left, right) => String(right.takenOn).localeCompare(String(left.takenOn)) || String(right.createdAt).localeCompare(String(left.createdAt)))
      .map(clone);
  }

  replaceFile(orgId, file, expectedRevision) {
    const records = this.forOrg(this.files, orgId);
    const current = records.get(file.fileId);
    if (!current) throw storeError("NotFoundError", 404, "file not found");
    if (current.revision !== expectedRevision) throw storeError("ConflictError", 409, "file was updated by someone else; reload and try again");
    records.set(file.fileId, clone(file));
    return clone(file);
  }

  createDocument(orgId, document) {
    const records = this.forOrg(this.documents, orgId);
    if (records.has(document.documentId)) throw storeError("ConflictError", 409, "document already exists");
    records.set(document.documentId, clone(document));
    return clone(document);
  }

  getDocument(orgId, documentId) {
    return cloneOrNull(this.forOrg(this.documents, orgId).get(documentId));
  }

  listPatientDocuments(orgId, patientId) {
    return [...this.forOrg(this.documents, orgId).values()]
      .filter((item) => item.patientId === patientId)
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
      .map(clone);
  }

  listRecentDocuments(orgId, { limit = 300 } = {}) {
    return [...this.forOrg(this.documents, orgId).values()]
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
      .slice(0, limit)
      .map(clone);
  }

  replaceDocument(orgId, document, expectedRevision) {
    const records = this.forOrg(this.documents, orgId);
    const current = records.get(document.documentId);
    if (!current) throw storeError("NotFoundError", 404, "document not found");
    if (current.revision !== expectedRevision) throw storeError("ConflictError", 409, "document was updated by someone else; reload and try again");
    records.set(document.documentId, clone(document));
    return clone(document);
  }

  upsertOrderSet(orgId, item) {
    return this.upsertNamed(this.orderSets, orgId, item, "setId");
  }

  listOrderSets(orgId) {
    return this.listNamed(this.orderSets, orgId);
  }

  upsertSetFolder(orgId, item) {
    return this.upsertNamed(this.setFolders, orgId, item, "folderId");
  }

  listSetFolders(orgId) {
    return this.listNamed(this.setFolders, orgId);
  }

  upsertPhrase(orgId, item) {
    return this.upsertNamed(this.phrases, orgId, item, "phraseId");
  }

  listPhrases(orgId) {
    return this.listNamed(this.phrases, orgId);
  }

  listStaffProfiles(orgId) {
    return [...this.forOrg(this.staffProfiles, orgId).values()].map(clone);
  }

  getStaffProfile(orgId, memberId) {
    return cloneOrNull(this.forOrg(this.staffProfiles, orgId).get(memberId));
  }

  saveStaffProfile(orgId, profile) {
    const records = this.forOrg(this.staffProfiles, orgId);
    const current = records.get(profile.memberId);
    const saved = { ...current, ...profile, orgId, createdAt: current?.createdAt || this.timestamp(), updatedAt: this.timestamp() };
    records.set(profile.memberId, clone(saved));
    return clone(saved);
  }

  getFacilitySettings(orgId) {
    return cloneOrNull(this.facilitySettings.get(orgId));
  }

  // 医療機関情報は医院ごとに 1 件。expectedRevision（まだ無いときは 0）が今の版と違えば 409。
  saveFacilitySettings(orgId, settings, expectedRevision) {
    const current = this.facilitySettings.get(orgId);
    if ((current?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "facility settings were updated by someone else; reload and try again");
    const saved = { ...settings, orgId };
    this.facilitySettings.set(orgId, clone(saved));
    return clone(saved);
  }

  // 受付の設定（ラベル・マークの定義）。医院ごとに 1 件。版が違えば 409。
  getReceptionSettings(orgId) {
    return cloneOrNull(this.receptionSettings.get(orgId));
  }

  saveReceptionSettings(orgId, settings, expectedRevision) {
    const current = this.receptionSettings.get(orgId);
    if ((current?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "reception settings were updated by someone else; reload and try again");
    const saved = { ...settings, orgId };
    this.receptionSettings.set(orgId, clone(saved));
    return clone(saved);
  }

  // 患者マーク。患者ごとに 1 件。版が違えば 409。
  getPatientMarks(orgId, patientId) {
    return cloneOrNull(this.forOrg(this.patientMarks, orgId).get(patientId));
  }

  savePatientMarks(orgId, record, expectedRevision) {
    const records = this.forOrg(this.patientMarks, orgId);
    if ((records.get(record.patientId)?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "patient marks were updated by someone else; reload and try again");
    const saved = { ...record, orgId };
    records.set(record.patientId, clone(saved));
    return clone(saved);
  }

  getClinicConfig(orgId, section) {
    return cloneOrNull(this.forOrg(this.clinicConfig, orgId).get(section));
  }

  // 施設管理の追加の設定。項目ごとに 1 件。expectedRevision（まだ無いときは 0）が今の版と違えば 409。
  saveClinicConfig(orgId, section, config, expectedRevision) {
    const records = this.forOrg(this.clinicConfig, orgId);
    const current = records.get(section);
    if ((current?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "settings were updated by someone else; reload and try again");
    const saved = { ...config, section, orgId };
    records.set(section, clone(saved));
    return clone(saved);
  }

  // 記載の型。医師ごとに 1 件。expectedRevision（まだ無いときは 0）が今の版と違えば 409。
  listChartTemplates(orgId) {
    return [...this.forOrg(this.chartTemplates, orgId).values()].map(clone);
  }

  getChartTemplate(orgId, memberId) {
    return cloneOrNull(this.forOrg(this.chartTemplates, orgId).get(memberId));
  }

  saveChartTemplate(orgId, record, expectedRevision) {
    const records = this.forOrg(this.chartTemplates, orgId);
    if ((records.get(record.memberId)?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "the chart template was updated by someone else; reload and try again");
    const saved = { ...record, orgId };
    records.set(record.memberId, clone(saved));
    return clone(saved);
  }

  upsertNamed(map, orgId, item, idKey) {
    const records = this.forOrg(map, orgId);
    const current = records.get(item[idKey]);
    const saved = { ...current, ...item, orgId, createdAt: current?.createdAt || this.timestamp(), updatedAt: this.timestamp() };
    records.set(item[idKey], clone(saved));
    return clone(saved);
  }

  listNamed(map, orgId) {
    return [...this.forOrg(map, orgId).values()]
      .sort((left, right) => String(left.name || left.label || left.text).localeCompare(String(right.name || right.label || right.text), "ja"))
      .map(clone);
  }

  // IOL の記録は患者ごとに 1 件。expectedRevision（まだ無いときは 0）が今の版と違えば 409。
  getIolRecords(orgId, patientId) {
    return cloneOrNull(this.forOrg(this.iolRecords, orgId).get(patientId));
  }

  saveIolRecords(orgId, doc, expectedRevision) {
    const records = this.forOrg(this.iolRecords, orgId);
    if ((records.get(doc.patientId)?.revision || 0) !== expectedRevision) {
      throw storeError("ConflictError", 409, "IOL records were updated by someone else; reload and try again");
    }
    records.set(doc.patientId, clone({ ...doc, orgId }));
    return clone({ ...doc, orgId });
  }

  // 音声の録音への同意（患者ごとに 1 件）
  getVoiceConsent(orgId, patientId) {
    return cloneOrNull(this.forOrg(this.voiceConsents, orgId).get(patientId));
  }

  saveVoiceConsent(orgId, consent) {
    this.forOrg(this.voiceConsents, orgId).set(consent.patientId, clone({ ...consent, orgId }));
    return clone({ ...consent, orgId });
  }

  // 音声 → 下書きの 1 回分。revision で同時の更新（終了と再実行など）を止める。
  createVoiceSession(orgId, session) {
    const records = this.forOrg(this.voiceSessions, orgId);
    if (records.has(session.sessionId)) throw storeError("ConflictError", 409, "voice session already exists");
    records.set(session.sessionId, clone(session));
    return clone(session);
  }

  getVoiceSession(orgId, sessionId) {
    return cloneOrNull(this.forOrg(this.voiceSessions, orgId).get(sessionId));
  }

  replaceVoiceSession(orgId, session, expectedRevision) {
    const records = this.forOrg(this.voiceSessions, orgId);
    const current = records.get(session.sessionId);
    if (!current) throw storeError("NotFoundError", 404, "voice session not found");
    if (current.revision !== expectedRevision) throw storeError("ConflictError", 409, "voice session was updated by someone else; reload and try again");
    records.set(session.sessionId, clone(session));
    return clone(session);
  }

  // 受診ごとの一覧（新しい順）
  listEncounterVoiceSessions(orgId, encounterId) {
    return [...this.forOrg(this.voiceSessions, orgId).values()]
      .filter((item) => item.encounterId === encounterId)
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
      .map(clone);
  }

  // 月の上限の集計用（createdAt がこの日時以降のもの）
  listVoiceSessionsSince(orgId, sinceIso) {
    return [...this.forOrg(this.voiceSessions, orgId).values()].filter((item) => String(item.createdAt) >= sinceIso).map(clone);
  }

  getPatientProfile(orgId, patientId) {
    return cloneOrNull(this.forOrg(this.patientProfiles, orgId).get(patientId));
  }

  savePatientProfile(orgId, profile, expectedRevision) {
    const records = this.forOrg(this.patientProfiles, orgId);
    const currentRevision = records.get(profile.patientId)?.revision || 0;
    if (currentRevision !== expectedRevision) {
      throw storeError("ConflictError", 409, "patient profile was updated by someone else; reload and try again");
    }
    records.set(profile.patientId, clone(profile));
    return clone(profile);
  }

  createEncounter(orgId, encounter) {
    const records = this.forOrg(this.encounters, orgId);
    if (records.has(encounter.encounterId)) throw storeError("ConflictError", 409, "encounter already exists");
    records.set(encounter.encounterId, clone(encounter));
    return clone(encounter);
  }

  getEncounter(orgId, encounterId) {
    return cloneOrNull(this.forOrg(this.encounters, orgId).get(encounterId));
  }

  listPatientEncounters(orgId, patientId) {
    return sortByDate([...this.forOrg(this.encounters, orgId).values()]
      .filter((encounter) => encounter.patientId === patientId))
      .map(clone);
  }

  // 診察画面の「要対応」用。患者をまたいで未確定のものを集める（件数に上限を付ける）
  listDraftEncounters(orgId, limit = 200) {
    return [...this.forOrg(this.encounters, orgId).values()]
      .filter((encounter) => encounter.status === "draft")
      .slice(0, limit)
      .map(clone);
  }

  // 承認待ちのカルテ（approval.status が pending）。確定済みかどうかは呼ぶ側で見る。
  listApprovalPendingEncounters(orgId, limit = 200) {
    return [...this.forOrg(this.encounters, orgId).values()]
      .filter((encounter) => encounter.approval?.status === "pending")
      .slice(0, limit)
      .map(clone);
  }

  listUnreviewedPaperFiles(orgId, limit = 200) {
    return [...this.forOrg(this.files, orgId).values()]
      .filter((file) => file.paper && file.paper.reviewedAt === "")
      .slice(0, limit)
      .map(clone);
  }

  listDraftDocuments(orgId, limit = 200) {
    return [...this.forOrg(this.documents, orgId).values()]
      .filter((document) => document.status === "draft")
      .slice(0, limit)
      .map(clone);
  }

  // 学習リスト用。確定日時が sinceIso 以降のカルテを新しい順に limit 件まで（修正中のものも含むので、呼ぶ側で状態を見る）。
  listRecentFinalizedEncounters(orgId, { sinceIso = "", limit = 500 } = {}) {
    return [...this.forOrg(this.encounters, orgId).values()]
      .filter((encounter) => encounter.finalizedAt && String(encounter.finalizedAt) >= sinceIso)
      .sort((left, right) => String(right.finalizedAt).localeCompare(String(left.finalizedAt)))
      .slice(0, limit)
      .map(clone);
  }

  // 両端を含む期間のカルテ（経営データ集計の会計連携の残り）
  listEncountersInRange(orgId, from, to) {
    return [...this.forOrg(this.encounters, orgId).values()]
      .filter((encounter) => encounter.encounterDate >= from && encounter.encounterDate <= to)
      .sort((left, right) => String(left.encounterDate).localeCompare(String(right.encounterDate)) || String(left.createdAt).localeCompare(String(right.createdAt)))
      .map(clone);
  }

  listEncountersByDate(orgId, encounterDate) {
    return [...this.forOrg(this.encounters, orgId).values()]
      .filter((encounter) => encounter.encounterDate === encounterDate)
      .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
      .map(clone);
  }

  replaceEncounter(orgId, encounter, expectedRevision, version = null) {
    const records = this.forOrg(this.encounters, orgId);
    const current = records.get(encounter.encounterId);
    if (!current) throw storeError("NotFoundError", 404, "encounter not found");
    if (current.revision !== expectedRevision) {
      throw storeError("ConflictError", 409, "encounter was updated by someone else; reload and try again");
    }
    if (version) {
      const versions = this.forOrg(this.versions, orgId);
      if (versions.has(version.versionId)) throw storeError("ConflictError", 409, "version already exists");
      versions.set(version.versionId, clone(version));
    }
    records.set(encounter.encounterId, clone(encounter));
    return clone(encounter);
  }

  deleteDraftEncounter(orgId, encounterId, expectedRevision) {
    const records = this.forOrg(this.encounters, orgId);
    const current = records.get(encounterId);
    if (!current) throw storeError("NotFoundError", 404, "encounter not found");
    if (current.revision !== expectedRevision) {
      throw storeError("ConflictError", 409, "encounter was updated by someone else; reload and try again");
    }
    if (current.versionCount > 0) throw storeError("ConflictError", 409, "finalized encounters cannot be deleted");
    records.delete(encounterId);
    return clone(current);
  }

  listVersions(orgId, encounterId) {
    return [...this.forOrg(this.versions, orgId).values()]
      .filter((version) => version.encounterId === encounterId)
      .sort((left, right) => left.version - right.version)
      .map(clone);
  }

  getVersion(orgId, versionId) {
    return cloneOrNull(this.forOrg(this.versions, orgId).get(versionId));
  }

  upsertDrugPreset(orgId, preset) {
    const records = this.forOrg(this.drugPresets, orgId);
    const current = records.get(preset.presetId);
    const saved = {
      ...current,
      ...preset,
      orgId,
      createdAt: current?.createdAt || this.timestamp(),
      updatedAt: this.timestamp()
    };
    records.set(preset.presetId, clone(saved));
    return clone(saved);
  }

  listDrugPresets(orgId) {
    return [...this.forOrg(this.drugPresets, orgId).values()]
      .sort((left, right) => String(left.name).localeCompare(String(right.name), "ja"))
      .map(clone);
  }

  createAppointment(orgId, appointment, { assignQueueNumber = false } = {}) {
    const records = this.forOrg(this.appointments, orgId);
    if (records.has(appointment.appointmentId)) throw storeError("ConflictError", 409, "appointment already exists");
    const saved = assignQueueNumber ? { ...appointment, queueNumber: this.nextQueueNumber(orgId, appointment.date) } : appointment;
    records.set(saved.appointmentId, clone(saved));
    return clone(saved);
  }

  getAppointment(orgId, appointmentId) {
    return cloneOrNull(this.forOrg(this.appointments, orgId).get(appointmentId));
  }

  listAppointmentsByDate(orgId, date) {
    return sortAppointments([...this.forOrg(this.appointments, orgId).values()].filter((item) => item.date === date)).map(clone);
  }

  listPatientAppointments(orgId, patientId) {
    return sortAppointments([...this.forOrg(this.appointments, orgId).values()].filter((item) => item.patientId === patientId)).map(clone);
  }

  // 両端を含む期間の予約（予約状況の週 × 時間）。
  listAppointmentsInRange(orgId, from, to) {
    return sortAppointments([...this.forOrg(this.appointments, orgId).values()].filter((item) => item.date >= from && item.date <= to)).map(clone);
  }

  replaceAppointment(orgId, appointment, expectedRevision, { assignQueueNumber = false } = {}) {
    const records = this.forOrg(this.appointments, orgId);
    const current = records.get(appointment.appointmentId);
    if (!current) throw storeError("NotFoundError", 404, "appointment not found");
    if (current.revision !== expectedRevision) {
      throw storeError("ConflictError", 409, "appointment was updated by someone else; reload and try again");
    }
    const saved = assignQueueNumber ? { ...appointment, queueNumber: this.nextQueueNumber(orgId, appointment.date) } : appointment;
    records.set(saved.appointmentId, clone(saved));
    return clone(saved);
  }

  nextQueueNumber(orgId, date) {
    const counters = this.forOrg(this.dailyCounters, orgId);
    const next = (counters.get(date) || 0) + 1;
    counters.set(date, next);
    return next;
  }

  recordAudit(orgId, entry) {
    const auditLogId = entry.auditLogId || this.idFactory("eal");
    const saved = { ...entry, auditLogId, orgId, createdAt: entry.createdAt || this.timestamp() };
    this.forOrg(this.auditLogs, orgId).set(auditLogId, clone(saved));
    return clone(saved);
  }

  listAuditLogs(orgId, limit = 200) {
    return [...this.forOrg(this.auditLogs, orgId).values()]
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
      .slice(0, limit)
      .map(clone);
  }

  // 新しい順。同じ時刻は ID の降順(Firestore の並びと同じ)。cursor の記録の次から返す。
  listAuditLogPage(orgId, { fromIso = "", toIso = "", afterId = "", limit = 200 } = {}) {
    const sorted = [...this.forOrg(this.auditLogs, orgId).values()]
      .filter((log) => (!fromIso || String(log.createdAt) >= fromIso) && (!toIso || String(log.createdAt) < toIso))
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)) || String(right.auditLogId).localeCompare(String(left.auditLogId)));
    const start = afterId ? sorted.findIndex((log) => log.auditLogId === afterId) + 1 : 0;
    return sorted.slice(start, start + limit).map(clone);
  }

  forOrg(map, orgId) {
    if (!map.has(orgId)) map.set(orgId, new Map());
    return map.get(orgId);
  }

  timestamp() {
    return this.now().toISOString();
  }
}

export function storeError(name, statusCode, message) {
  const error = new Error(message);
  error.name = name;
  error.statusCode = statusCode;
  return error;
}

export function sortAppointments(appointments) {
  return [...appointments].sort((left, right) => (
    String(left.date).localeCompare(String(right.date))
    || String(left.time || "99:99").localeCompare(String(right.time || "99:99"))
    || String(left.createdAt).localeCompare(String(right.createdAt))
  ));
}

function clone(value) {
  return structuredClone(value);
}

function cloneOrNull(value) {
  return value ? clone(value) : null;
}
