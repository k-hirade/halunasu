import {
  collections,
  eyeAppointmentPath,
  eyeAuditLogPath,
  eyeBillingHandoffPath,
  eyeDailyCounterPath,
  eyeDocumentPath,
  eyeFilePath,
  eyeDrugPresetPath,
  eyeEncounterPath,
  eyeEncounterVersionPath,
  eyeOrderSetPath,
  eyePatientProfilePath,
  eyePhrasePath,
  eyeSetFolderPath,
  eyeStaffProfilePath,
  eyeFacilitySettingsPath,
  eyePatientMarksPath,
  eyeReceptionSettingsPath,
  eyeClinicConfigPath,
  eyeChartTemplatePath,
  eyeIolRecordsPath,
  eyeVoiceConsentPath,
  eyeVoiceSessionPath,
  organizationPath
} from "../../../../packages/firestore-schema/src/index.js";
import { sortByDate } from "../../../../packages/eye-core/src/index.js";
import { createId } from "../ids.js";
import { sortAppointments, storeError } from "./memory-store.js";

export class FirestoreEyeStore {
  constructor(options = {}) {
    if (!options.db) throw new TypeError("db is required");
    this.db = options.db;
    this.now = options.now || (() => new Date());
    this.idFactory = options.idFactory || createId;
  }

  async createEncounter(orgId, encounter) {
    await this.doc(eyeEncounterPath(orgId, encounter.encounterId)).create(encounter);
    return encounter;
  }

  async getEncounter(orgId, encounterId) {
    return dataOrNull(await this.doc(eyeEncounterPath(orgId, encounterId)).get());
  }

  async listPatientEncounters(orgId, patientId) {
    const snapshot = await this.orgCollection(orgId, collections.eyeEncounters)
      .where("patientId", "==", patientId)
      .get();
    return sortByDate(docs(snapshot));
  }

  // 診察画面の「要対応」用。いずれも単一フィールドの等価条件なので、複合索引は不要。
  async listDraftEncounters(orgId, limit = 200) {
    const snapshot = await this.orgCollection(orgId, collections.eyeEncounters).where("status", "==", "draft").limit(limit).get();
    return docs(snapshot);
  }

  // 承認待ちのカルテ。単一フィールド（approval.status）の等価条件なので、複合索引は不要。
  async listApprovalPendingEncounters(orgId, limit = 200) {
    const snapshot = await this.orgCollection(orgId, collections.eyeEncounters).where("approval.status", "==", "pending").limit(limit).get();
    return docs(snapshot);
  }

  async listUnreviewedPaperFiles(orgId, limit = 200) {
    // 紙カルテの要約欄（paper）を持つファイルだけが paper.reviewedAt を持つ。未確認は ""。
    const snapshot = await this.orgCollection(orgId, collections.eyeFiles).where("paper.reviewedAt", "==", "").limit(limit).get();
    return docs(snapshot);
  }

  async listDraftDocuments(orgId, limit = 200) {
    const snapshot = await this.orgCollection(orgId, collections.eyeDocuments).where("status", "==", "draft").limit(limit).get();
    return docs(snapshot);
  }

  // 学習リスト用。finalizedAt だけの範囲条件と並べ替えなので、複合索引は不要。
  // 下書き（finalizedAt が ""）は範囲に入らない。修正中のものは呼ぶ側で状態を見て除く。
  async listRecentFinalizedEncounters(orgId, { sinceIso = "", limit = 500 } = {}) {
    const snapshot = await this.orgCollection(orgId, collections.eyeEncounters)
      .where("finalizedAt", ">=", sinceIso || "0")
      .orderBy("finalizedAt", "desc")
      .limit(limit)
      .get();
    return docs(snapshot);
  }

  // 両端を含む期間のカルテ（経営データ集計の会計連携の残り）。encounterDate だけの範囲条件なので単一フィールドの自動索引で足りる。
  // 会計の品目を組み立てるのに要る欄だけを読む（所見・シェーマは読まない）。
  async listEncountersInRange(orgId, from, to) {
    const snapshot = await this.orgCollection(orgId, collections.eyeEncounters)
      .where("encounterDate", ">=", from)
      .where("encounterDate", "<=", to)
      .select("encounterId", "encounterDate", "status", "patientId", "patientSnapshot", "visitType", "versionCount", "createdAt", "finalizedAt", "content.orders", "content.prescriptions", "content.optical", "content.diagnoses")
      .get();
    return docs(snapshot).sort((left, right) => String(left.encounterDate).localeCompare(String(right.encounterDate)) || String(left.createdAt).localeCompare(String(right.createdAt)));
  }

  async listEncountersByDate(orgId, encounterDate) {
    const snapshot = await this.orgCollection(orgId, collections.eyeEncounters)
      .where("encounterDate", "==", encounterDate)
      .get();
    return docs(snapshot).sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
  }

  async replaceEncounter(orgId, encounter, expectedRevision, version = null) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeEncounterPath(orgId, encounter.encounterId));
      const current = dataOrNull(await transaction.get(ref));
      if (!current) throw storeError("NotFoundError", 404, "encounter not found");
      if (current.revision !== expectedRevision) {
        throw storeError("ConflictError", 409, "encounter was updated by someone else; reload and try again");
      }
      if (version) {
        const versionRef = this.doc(eyeEncounterVersionPath(orgId, version.versionId));
        if ((await transaction.get(versionRef)).exists) {
          throw storeError("ConflictError", 409, "version already exists");
        }
        transaction.create(versionRef, version);
      }
      transaction.set(ref, encounter);
      return encounter;
    });
  }

  async deleteDraftEncounter(orgId, encounterId, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeEncounterPath(orgId, encounterId));
      const current = dataOrNull(await transaction.get(ref));
      if (!current) throw storeError("NotFoundError", 404, "encounter not found");
      if (current.revision !== expectedRevision) {
        throw storeError("ConflictError", 409, "encounter was updated by someone else; reload and try again");
      }
      if (current.versionCount > 0) throw storeError("ConflictError", 409, "finalized encounters cannot be deleted");
      transaction.delete(ref);
      return current;
    });
  }

  async listVersions(orgId, encounterId) {
    const snapshot = await this.orgCollection(orgId, collections.eyeEncounterVersions)
      .where("encounterId", "==", encounterId)
      .get();
    return docs(snapshot).sort((left, right) => left.version - right.version);
  }

  async getVersion(orgId, versionId) {
    return dataOrNull(await this.doc(eyeEncounterVersionPath(orgId, versionId)).get());
  }

  async upsertDrugPreset(orgId, preset) {
    const ref = this.doc(eyeDrugPresetPath(orgId, preset.presetId));
    const current = dataOrNull(await ref.get());
    const saved = {
      ...current,
      ...preset,
      orgId,
      createdAt: current?.createdAt || this.timestamp(),
      updatedAt: this.timestamp()
    };
    await ref.set(saved);
    return saved;
  }

  async listDrugPresets(orgId) {
    return docs(await this.orgCollection(orgId, collections.eyeDrugPresets).get())
      .sort((left, right) => String(left.name).localeCompare(String(right.name), "ja"));
  }

  async createBillingHandoff(orgId, handoff) {
    await this.doc(eyeBillingHandoffPath(orgId, handoff.handoffId)).create(handoff);
    return handoff;
  }

  async getBillingHandoff(orgId, handoffId) {
    return dataOrNull(await this.doc(eyeBillingHandoffPath(orgId, handoffId)).get());
  }

  async listBillingHandoffsByDate(orgId, date) {
    return docs(await this.orgCollection(orgId, collections.eyeBillingHandoffs).where("date", "==", date).get());
  }

  // 両端を含む期間の連携の記録（date だけの範囲条件なので複合索引は要らない）
  async listBillingHandoffsInRange(orgId, from, to) {
    return docs(await this.orgCollection(orgId, collections.eyeBillingHandoffs).where("date", ">=", from).where("date", "<=", to).get());
  }

  // 連携の記録の書き換え（取り消しの印を足すだけ）。記録がなければ NotFound。
  async replaceBillingHandoff(orgId, handoff) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeBillingHandoffPath(orgId, handoff.handoffId));
      if (!dataOrNull(await transaction.get(ref))) throw storeError("NotFoundError", 404, "billing handoff not found");
      transaction.set(ref, handoff);
      return handoff;
    });
  }

  async createFile(orgId, file) {
    await this.doc(eyeFilePath(orgId, file.fileId)).create(file);
    return file;
  }

  async getFile(orgId, fileId) {
    return dataOrNull(await this.doc(eyeFilePath(orgId, fileId)).get());
  }

  async listPatientFiles(orgId, patientId) {
    const snapshot = await this.orgCollection(orgId, collections.eyeFiles).where("patientId", "==", patientId).get();
    return docs(snapshot).sort((left, right) => String(right.takenOn).localeCompare(String(left.takenOn)) || String(right.createdAt).localeCompare(String(left.createdAt)));
  }

  async replaceFile(orgId, file, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeFilePath(orgId, file.fileId));
      const current = dataOrNull(await transaction.get(ref));
      if (!current) throw storeError("NotFoundError", 404, "file not found");
      if (current.revision !== expectedRevision) throw storeError("ConflictError", 409, "file was updated by someone else; reload and try again");
      transaction.set(ref, file);
      return file;
    });
  }

  async createDocument(orgId, document) {
    await this.doc(eyeDocumentPath(orgId, document.documentId)).create(document);
    return document;
  }

  async getDocument(orgId, documentId) {
    return dataOrNull(await this.doc(eyeDocumentPath(orgId, documentId)).get());
  }

  async listPatientDocuments(orgId, patientId) {
    const snapshot = await this.orgCollection(orgId, collections.eyeDocuments).where("patientId", "==", patientId).get();
    return docs(snapshot).sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  }

  // 院内の新しい文書から順に（紹介先の候補の集計用）。単一項目の並べ替えなので複合インデックスは要らない。
  async listRecentDocuments(orgId, { limit = 300 } = {}) {
    const snapshot = await this.orgCollection(orgId, collections.eyeDocuments)
      .orderBy("createdAt", "desc")
      .limit(limit)
      .get();
    return docs(snapshot);
  }

  async replaceDocument(orgId, document, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeDocumentPath(orgId, document.documentId));
      const current = dataOrNull(await transaction.get(ref));
      if (!current) throw storeError("NotFoundError", 404, "document not found");
      if (current.revision !== expectedRevision) throw storeError("ConflictError", 409, "document was updated by someone else; reload and try again");
      transaction.set(ref, document);
      return document;
    });
  }

  async upsertOrderSet(orgId, item) {
    return this.upsertNamed(eyeOrderSetPath(orgId, item.setId), orgId, item);
  }

  async listOrderSets(orgId) {
    return this.listNamed(orgId, collections.eyeOrderSets);
  }

  async upsertSetFolder(orgId, item) {
    return this.upsertNamed(eyeSetFolderPath(orgId, item.folderId), orgId, item);
  }

  async listSetFolders(orgId) {
    return this.listNamed(orgId, collections.eyeSetFolders);
  }

  async upsertPhrase(orgId, item) {
    return this.upsertNamed(eyePhrasePath(orgId, item.phraseId), orgId, item);
  }

  async listPhrases(orgId) {
    return this.listNamed(orgId, collections.eyePhrases);
  }

  async listStaffProfiles(orgId) {
    return docs(await this.orgCollection(orgId, collections.eyeStaffProfiles).get());
  }

  async getStaffProfile(orgId, memberId) {
    return dataOrNull(await this.doc(eyeStaffProfilePath(orgId, memberId)).get());
  }

  async saveStaffProfile(orgId, profile) {
    const ref = this.doc(eyeStaffProfilePath(orgId, profile.memberId));
    const current = dataOrNull(await ref.get());
    const saved = { ...current, ...profile, orgId, createdAt: current?.createdAt || this.timestamp(), updatedAt: this.timestamp() };
    await ref.set(saved);
    return saved;
  }

  async getFacilitySettings(orgId) {
    return dataOrNull(await this.doc(eyeFacilitySettingsPath(orgId)).get());
  }

  async saveFacilitySettings(orgId, settings, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeFacilitySettingsPath(orgId));
      const current = dataOrNull(await transaction.get(ref));
      if ((current?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "facility settings were updated by someone else; reload and try again");
      const saved = { ...settings, orgId };
      transaction.set(ref, saved);
      return saved;
    });
  }

  async getReceptionSettings(orgId) {
    return dataOrNull(await this.doc(eyeReceptionSettingsPath(orgId)).get());
  }

  async saveReceptionSettings(orgId, settings, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeReceptionSettingsPath(orgId));
      const current = dataOrNull(await transaction.get(ref));
      if ((current?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "reception settings were updated by someone else; reload and try again");
      const saved = { ...settings, orgId };
      transaction.set(ref, saved);
      return saved;
    });
  }

  async getPatientMarks(orgId, patientId) {
    return dataOrNull(await this.doc(eyePatientMarksPath(orgId, patientId)).get());
  }

  async savePatientMarks(orgId, record, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyePatientMarksPath(orgId, record.patientId));
      const current = dataOrNull(await transaction.get(ref));
      if ((current?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "patient marks were updated by someone else; reload and try again");
      const saved = { ...record, orgId };
      transaction.set(ref, saved);
      return saved;
    });
  }

  async getClinicConfig(orgId, section) {
    return dataOrNull(await this.doc(eyeClinicConfigPath(orgId, section)).get());
  }

  async saveClinicConfig(orgId, section, config, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeClinicConfigPath(orgId, section));
      const current = dataOrNull(await transaction.get(ref));
      if ((current?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "settings were updated by someone else; reload and try again");
      const saved = { ...config, section, orgId };
      transaction.set(ref, saved);
      return saved;
    });
  }

  async listChartTemplates(orgId) {
    return docs(await this.orgCollection(orgId, collections.eyeChartTemplates).get());
  }

  async getChartTemplate(orgId, memberId) {
    return dataOrNull(await this.doc(eyeChartTemplatePath(orgId, memberId)).get());
  }

  async saveChartTemplate(orgId, record, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeChartTemplatePath(orgId, record.memberId));
      const current = dataOrNull(await transaction.get(ref));
      if ((current?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "the chart template was updated by someone else; reload and try again");
      const saved = { ...record, orgId };
      transaction.set(ref, saved);
      return saved;
    });
  }

  async upsertNamed(path, orgId, item) {
    const ref = this.doc(path);
    const current = dataOrNull(await ref.get());
    const saved = { ...current, ...item, orgId, createdAt: current?.createdAt || this.timestamp(), updatedAt: this.timestamp() };
    await ref.set(saved);
    return saved;
  }

  async listNamed(orgId, collectionName) {
    return docs(await this.orgCollection(orgId, collectionName).get())
      .sort((left, right) => String(left.name || left.label || left.text).localeCompare(String(right.name || right.label || right.text), "ja"));
  }

  async getIolRecords(orgId, patientId) {
    return dataOrNull(await this.doc(eyeIolRecordsPath(orgId, patientId)).get());
  }

  async saveIolRecords(orgId, doc, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeIolRecordsPath(orgId, doc.patientId));
      const current = dataOrNull(await transaction.get(ref));
      if ((current?.revision || 0) !== expectedRevision) throw storeError("ConflictError", 409, "IOL records were updated by someone else; reload and try again");
      const saved = { ...doc, orgId };
      transaction.set(ref, saved);
      return saved;
    });
  }

  async getVoiceConsent(orgId, patientId) {
    return dataOrNull(await this.doc(eyeVoiceConsentPath(orgId, patientId)).get());
  }

  async saveVoiceConsent(orgId, consent) {
    const saved = { ...consent, orgId };
    await this.doc(eyeVoiceConsentPath(orgId, consent.patientId)).set(saved);
    return saved;
  }

  async createVoiceSession(orgId, session) {
    await this.doc(eyeVoiceSessionPath(orgId, session.sessionId)).create(session);
    return session;
  }

  async getVoiceSession(orgId, sessionId) {
    return dataOrNull(await this.doc(eyeVoiceSessionPath(orgId, sessionId)).get());
  }

  async replaceVoiceSession(orgId, session, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeVoiceSessionPath(orgId, session.sessionId));
      const current = dataOrNull(await transaction.get(ref));
      if (!current) throw storeError("NotFoundError", 404, "voice session not found");
      if (current.revision !== expectedRevision) throw storeError("ConflictError", 409, "voice session was updated by someone else; reload and try again");
      transaction.set(ref, session);
      return session;
    });
  }

  // 受診ごとの一覧。encounterId の等価条件だけで引き、新しい順はここで並べる（複合索引を増やさないため）。
  async listEncounterVoiceSessions(orgId, encounterId) {
    const snapshot = await this.orgCollection(orgId, collections.eyeVoiceSessions).where("encounterId", "==", encounterId).get();
    return docs(snapshot).sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  }

  // 月の上限の集計用。createdAt だけの範囲条件なので、単一項目の索引で足りる。
  async listVoiceSessionsSince(orgId, sinceIso) {
    const snapshot = await this.orgCollection(orgId, collections.eyeVoiceSessions).where("createdAt", ">=", sinceIso).get();
    return docs(snapshot);
  }

  async getPatientProfile(orgId, patientId) {
    return dataOrNull(await this.doc(eyePatientProfilePath(orgId, patientId)).get());
  }

  async savePatientProfile(orgId, profile, expectedRevision) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyePatientProfilePath(orgId, profile.patientId));
      const current = dataOrNull(await transaction.get(ref));
      if ((current?.revision || 0) !== expectedRevision) {
        throw storeError("ConflictError", 409, "patient profile was updated by someone else; reload and try again");
      }
      transaction.set(ref, profile);
      return profile;
    });
  }

  async createAppointment(orgId, appointment, { assignQueueNumber = false } = {}) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeAppointmentPath(orgId, appointment.appointmentId));
      if ((await transaction.get(ref)).exists) throw storeError("ConflictError", 409, "appointment already exists");
      const saved = assignQueueNumber
        ? { ...appointment, queueNumber: await this.reserveQueueNumber(transaction, orgId, appointment.date) }
        : appointment;
      transaction.create(ref, saved);
      return saved;
    });
  }

  async getAppointment(orgId, appointmentId) {
    return dataOrNull(await this.doc(eyeAppointmentPath(orgId, appointmentId)).get());
  }

  async listAppointmentsByDate(orgId, date) {
    const snapshot = await this.orgCollection(orgId, collections.eyeAppointments).where("date", "==", date).get();
    return sortAppointments(docs(snapshot));
  }

  // 両端を含む期間の予約。date だけの範囲条件なので単一フィールドの自動索引で足り、複合索引は要らない。
  // 医師での絞り込みは取り出したあとに行う（等価条件を足すと複合索引が要るため）。
  async listAppointmentsInRange(orgId, from, to) {
    const snapshot = await this.orgCollection(orgId, collections.eyeAppointments)
      .where("date", ">=", from)
      .where("date", "<=", to)
      .get();
    return sortAppointments(docs(snapshot));
  }

  async listPatientAppointments(orgId, patientId) {
    const snapshot = await this.orgCollection(orgId, collections.eyeAppointments).where("patientId", "==", patientId).get();
    return sortAppointments(docs(snapshot));
  }

  async replaceAppointment(orgId, appointment, expectedRevision, { assignQueueNumber = false } = {}) {
    return this.db.runTransaction(async (transaction) => {
      const ref = this.doc(eyeAppointmentPath(orgId, appointment.appointmentId));
      const current = dataOrNull(await transaction.get(ref));
      if (!current) throw storeError("NotFoundError", 404, "appointment not found");
      if (current.revision !== expectedRevision) {
        throw storeError("ConflictError", 409, "appointment was updated by someone else; reload and try again");
      }
      const saved = assignQueueNumber
        ? { ...appointment, queueNumber: await this.reserveQueueNumber(transaction, orgId, appointment.date) }
        : appointment;
      transaction.set(ref, saved);
      return saved;
    });
  }

  // トランザクション内の読み取りは書き込みより前に済ませる必要がある。
  async reserveQueueNumber(transaction, orgId, date) {
    const ref = this.doc(eyeDailyCounterPath(orgId, date));
    const current = dataOrNull(await transaction.get(ref));
    const next = Number(current?.lastQueueNumber || 0) + 1;
    transaction.set(ref, { date, orgId, lastQueueNumber: next, updatedAt: this.timestamp() });
    return next;
  }

  async recordAudit(orgId, entry) {
    const auditLogId = entry.auditLogId || this.idFactory("eal");
    const saved = { ...entry, auditLogId, orgId, createdAt: entry.createdAt || this.timestamp() };
    await this.doc(eyeAuditLogPath(orgId, auditLogId)).create(saved);
    return saved;
  }

  async listAuditLogs(orgId, limit = 200) {
    const snapshot = await this.orgCollection(orgId, collections.eyeAuditLogs)
      .orderBy("createdAt", "desc")
      .limit(limit)
      .get();
    return docs(snapshot);
  }

  // 期間(createdAt の範囲)は単一項目のインデックスで足りる。種類・担当・患者の絞り込みは呼び出し側で行う
  // (複合インデックスを増やさないため)。cursor は前のページの最後の記録 ID。
  async listAuditLogPage(orgId, { fromIso = "", toIso = "", afterId = "", limit = 200 } = {}) {
    let query = this.orgCollection(orgId, collections.eyeAuditLogs).orderBy("createdAt", "desc");
    if (fromIso) query = query.where("createdAt", ">=", fromIso);
    if (toIso) query = query.where("createdAt", "<", toIso);
    if (afterId) {
      const cursor = await this.doc(eyeAuditLogPath(orgId, afterId)).get();
      if (!cursor.exists) return [];
      query = query.startAfter(cursor);
    }
    return docs(await query.limit(limit).get());
  }

  doc(path) {
    return this.db.doc(path);
  }

  orgCollection(orgId, collectionName) {
    return this.db.doc(organizationPath(orgId)).collection(collectionName);
  }

  timestamp() {
    return this.now().toISOString();
  }
}

export async function createEyeFirestoreDb(options = {}) {
  const [{ initializeApp, getApps }, { getFirestore }] = await Promise.all([
    import("firebase-admin/app"),
    import("firebase-admin/firestore")
  ]);
  const projectId = options.projectId
    || process.env.EYE_GOOGLE_CLOUD_PROJECT
    || process.env.GOOGLE_CLOUD_PROJECT
    || "halunasu-eye-stg";
  const name = "halunasu-eye-api";
  const app = getApps().find((candidate) => candidate.name === name) || initializeApp({ projectId }, name);
  return getFirestore(app);
}

function docs(snapshot) {
  return snapshot.docs.map((doc) => doc.data());
}

function dataOrNull(snapshot) {
  return snapshot.exists ? snapshot.data() : null;
}
