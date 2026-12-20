import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { BankAccess, BankMiscImages, BankQuestion, MATCH_VERSIONS, MatchVersion, QUESTION_POOLS, QuestionFields, QuestionSet, QuestionSetItem, SetSettings } from '../contracts/bank';
import { EditorData } from './legion-file.service';
import { bankMediaExtension, BankMediaMode, BankMediaStorage, FileBankMediaStorage, readStoredMedia, SqliteBankMediaStorage, StoredMedia } from './bank-media-storage';
import { safeMimeForFileName } from './media-validation';

export class BankError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const fail = (status: number, message: string): never => { throw new BankError(status, message); };
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max = 50000): string => typeof v === 'string' && v.length <= max ? v : fail(400, 'Invalid text');
const finite = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) ? v : fail(400, 'Invalid number');
const VALID_POOL_IDS = new Set(QUESTION_POOLS.map((p) => p.id));

export interface ValidationCache {
  ownQuestionIds: Set<string>;
  mediaRefs: Set<string>;
  mediaGeneration: number;
}

const MAX_YJS_STATE_BYTES = 16 * 1024 * 1024;
const PRUNE_INTERVAL_MS = 60_000;
const SQLITE_IN_CHUNK_SIZE = 500;

export interface MaterializedQuestion {
  id: string;
  pool: string;
  position: number;
  fields: QuestionFields;
}

export function questionFields(v: unknown): QuestionFields {
  if (!record(v)) return fail(400, 'Invalid question');
  const type = finite(v['type']);
  if (!Number.isInteger(type) || type < 0 || type > 3) return fail(400, 'Invalid question type');
  return {
    question: text(v['question']),
    answer: text(v['answer']),
    type,
    value: finite(v['value']),
    mediaSrcName: v['mediaSrcName'] === undefined ? '' : text(v['mediaSrcName'], 255),
    secondaryMediaSrcName: v['secondaryMediaSrcName'] === undefined ? '' : text(v['secondaryMediaSrcName'], 255),
  };
}

const DEFAULT_SET_NAME = 'Bộ câu hỏi mới';
const DEFAULT_MATCH_VERSION: MatchVersion = 26;
const isMatchVersion = (v: unknown): v is MatchVersion =>
  typeof v === 'number' && (MATCH_VERSIONS as readonly number[]).includes(v);

const BRAND_SLOTS = ['logo', 'logo-long', 'background', 'placeholder'] as const;

function miscImageNames(misc: BankMiscImages): string[] {
  const names: string[] = [];
  for (const key of BRAND_SLOTS) {
    const value = misc[key];
    if (typeof value === 'string' && value) names.push(value);
  }
  if (Array.isArray(misc.players)) {
    for (const value of misc.players) {
      if (typeof value === 'string' && value) names.push(value);
    }
  }
  return names;
}

export function setSettings(v: unknown): SetSettings {
  if (!record(v) || !Array.isArray(v['players']) || !Array.isArray(v['obstacleImages']) || !record(v['uiConfig'])) return fail(400, 'Invalid set settings');
  if (!isMatchVersion(v['matchVersion'])) return fail(400, 'Invalid format');
  if (v['players'].length > 4 || v['obstacleImages'].length > 5) return fail(400, 'Too many players or obstacle images');
  const ui = v['uiConfig'];
  const names = ui['miscImageSrcNames'];
  if (!record(names) || typeof ui['darkMode'] !== 'boolean') return fail(400, 'Invalid appearance');
  const miscImageSrcNames: BankMiscImages = {};
  for (const [key, value] of Object.entries(names)) {
    if (key === 'players') {
      if (value === undefined) continue;
      if (!Array.isArray(value) || value.length > 4) return fail(400, 'Invalid player images');
      const playerImages = value.map((p) => text(p, 255));
      if (playerImages.some((p) => p !== '')) miscImageSrcNames.players = playerImages;
      continue;
    }
    if (key === 'logo' || key === 'logo-long' || key === 'background' || key === 'placeholder') {
      if (value === undefined) continue;
      miscImageSrcNames[key] = text(value, 255);
      continue;
    }
    return fail(400, 'Invalid brand slot');
  }
  return {
    matchName: text(v['matchName'], 80),
    matchVersion: v['matchVersion'],
    players: v['players'].map((p) => text(p, 100)),
    obstacle: text(v['obstacle']),
    obstacleImages: v['obstacleImages'].map((p) => text(p, 255)),
    uiConfig: { darkMode: ui['darkMode'], pallette: finite(ui['pallette']), miscImageSrcNames },
  };
}

const defaults = (name: string): SetSettings => ({
  matchName: name,
  matchVersion: DEFAULT_MATCH_VERSION,
  players: ['Nguyễn Văn A', 'Trần Thị B', 'Phạm Văn C', 'Nguyễn Thị D'],
  obstacle: '',
  obstacleImages: ['', '', '', '', ''],
  uiConfig: { darkMode: true, pallette: 10, miscImageSrcNames: {} },
});

const defaultQuestions = (): { pool: string; fields: QuestionFields }[] => [
  ...Array.from({ length: 5 }, () => ({ pool: 'vcnv', fields: { question: '', answer: '', type: 0, value: 10, mediaSrcName: '', secondaryMediaSrcName: '' } })),
  ...Array.from({ length: 4 }, () => ({ pool: 'tt', fields: { question: '', answer: '', type: 1, value: 40, mediaSrcName: '', secondaryMediaSrcName: '' } })),
];

/** Owns set metadata, Yjs CRDT snapshots, and dispatches media reads to the storage recorded on each file. */
export class QuestionBankStore {
  readonly db: DatabaseSync;
  private readonly mediaStores: Record<BankMediaMode, BankMediaStorage>;
  private readonly mediaGenerations = new Map<string, number>();
  private readonly lastPrunedAt = new Map<string, number>();
  onChange: (id: string) => void = () => undefined;
  beforeRead: (id: string) => void = () => undefined;
  onDocReset: (id: string) => void = () => undefined;

  constructor(root: string, readonly maxItems: number, readonly maxBytes: number, private readonly mediaMode: BankMediaMode = 'file', private readonly clock = Date.now) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, 'question-bank.sqlite'));
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS sets(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, settings TEXT NOT NULL, yjs_state BLOB, revision INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS questions(id TEXT PRIMARY KEY, set_id TEXT NOT NULL REFERENCES sets(id) ON DELETE CASCADE, pool TEXT NOT NULL, position INTEGER NOT NULL, fields TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS questions_set ON questions(set_id,pool,position);
      CREATE TABLE IF NOT EXISTS members(set_id TEXT NOT NULL REFERENCES sets(id) ON DELETE CASCADE, account_id TEXT NOT NULL, username TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('editor','viewer')), PRIMARY KEY(set_id,account_id));
      CREATE INDEX IF NOT EXISTS members_account ON members(account_id);
      CREATE TABLE IF NOT EXISTS sharing_links(set_id TEXT PRIMARY KEY REFERENCES sets(id) ON DELETE CASCADE, token TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('editor','viewer')));
      CREATE TABLE IF NOT EXISTS sharing_grants(set_id TEXT NOT NULL REFERENCES sharing_links(set_id) ON DELETE CASCADE, account_id TEXT NOT NULL, PRIMARY KEY(set_id,account_id));
      CREATE INDEX IF NOT EXISTS sharing_grants_account ON sharing_grants(account_id);
      CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY, set_id TEXT NOT NULL REFERENCES sets(id) ON DELETE CASCADE, kind TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL, UNIQUE(set_id,kind,name));`);
    this.transaction(() => {
      const mediaColumns = new Set(this.db.prepare('PRAGMA table_info(media)').all().map(column => column['name']));
      if (!mediaColumns.has('storage')) this.db.exec("ALTER TABLE media ADD COLUMN storage TEXT NOT NULL DEFAULT 'sqlite' CHECK(storage IN ('file','sqlite'))");
      if (!mediaColumns.has('size_bytes')) {
        this.db.exec('ALTER TABLE media ADD COLUMN size_bytes INTEGER NOT NULL DEFAULT 0; UPDATE media SET size_bytes=length(data)');
      }
      if (!mediaColumns.has('created_at')) {
        this.db.exec('ALTER TABLE media ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0');
      }
      const setColumns = new Set(this.db.prepare('PRAGMA table_info(sets)').all().map(column => column['name']));
      if (!setColumns.has('yjs_state')) this.db.exec('ALTER TABLE sets ADD COLUMN yjs_state BLOB');
      this.db.exec('PRAGMA user_version=5');
    });
    this.mediaStores = { file: new FileBankMediaStorage(join(root, 'media')), sqlite: new SqliteBankMediaStorage(this.db) };
  }

  close(): void { this.db.close(); }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private mediaTransaction(work: (media: { id: string; bytes: Buffer }[]) => void): void {
    const stored: string[] = [];
    try {
      this.transaction(() => {
        const media: { id: string; bytes: Buffer }[] = [];
        work(media);
        for (const { id, bytes } of media) {
          this.mediaStores[this.mediaMode].write(id, bytes);
          stored.push(id);
        }
      });
    } catch (error) {
      this.removeFiles(stored.map(id => ({ id, storage: this.mediaMode })));
      throw error;
    }
  }

  private mediaGeneration(setId: string): number {
    return this.mediaGenerations.get(setId) ?? 0;
  }

  private bumpMediaGeneration(setId: string): void {
    this.mediaGenerations.set(setId, this.mediaGeneration(setId) + 1);
  }

  createValidationCache(setId: string): ValidationCache {
    const rows = this.db.prepare('SELECT id FROM questions WHERE set_id=?').all(setId);
    const ownQuestionIds = new Set<string>(rows.map((r) => String(r['id'])));
    const mediaRows = this.db.prepare('SELECT kind,name FROM media WHERE set_id=?').all(setId);
    const mediaRefs = new Set<string>(mediaRows.map((r) => `${String(r['kind'])}\0${String(r['name'])}`));
    return { ownQuestionIds, mediaRefs, mediaGeneration: this.mediaGeneration(setId) };
  }

  private ownerOf(id: string): string {
    const row = this.db.prepare('SELECT owner_id FROM sets WHERE id=?').get(id);
    if (!row) return fail(404, 'Question set not found');
    return String(row['owner_id']);
  }

  access(id: string, accountId: string, editing = false): BankAccess {
    const row = this.db.prepare('SELECT owner_id FROM sets WHERE id=?').get(id);
    if (!row) return fail(404, 'Question set not found');
    if (row['owner_id'] === accountId) return 'owner';
    const member = this.db.prepare('SELECT access FROM members WHERE set_id=? AND account_id=?').get(id, accountId)
      ?? this.db.prepare('SELECT l.access FROM sharing_grants g JOIN sharing_links l USING(set_id) WHERE g.set_id=? AND g.account_id=?').get(id, accountId);
    if (!member || (member['access'] !== 'editor' && member['access'] !== 'viewer')) return fail(404, 'Question set not found');
    if (editing && member['access'] === 'viewer') return fail(403, 'View-only access');
    return member['access'];
  }

  link(id: string, accountId: string) {
    const role = this.access(id, accountId);
    const row = this.db.prepare('SELECT token,access FROM sharing_links WHERE set_id=?').get(id);
    if (!row) return { mode: 'restricted' as const };
    const access = row['access'] === 'editor' ? 'editor' as const : 'viewer' as const;
    return { mode: 'link' as const, access, ...(role === 'owner' ? { token: String(row['token']) } : {}) };
  }

  setLink(id: string, accountId: string, mode: unknown, access: unknown): void {
    if (this.access(id, accountId) !== 'owner') return fail(403, 'Only the owner can manage sharing');
    if (mode !== 'restricted' && (mode !== 'link' || (access !== 'viewer' && access !== 'editor'))) return fail(400, 'Invalid link access');
    this.transaction(() => {
      if (mode === 'restricted') this.db.prepare('DELETE FROM sharing_links WHERE set_id=?').run(id);
      else this.db.prepare('INSERT INTO sharing_links VALUES(?,?,?) ON CONFLICT(set_id) DO UPDATE SET access=excluded.access')
        .run(id, randomBytes(32).toString('base64url'), String(access));
    });
    this.onChange(id);
  }

  openLink(id: string, accountId: string, raw: unknown): void {
    if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return fail(404, 'Invite link not found');
    const row = this.db.prepare('SELECT token FROM sharing_links WHERE set_id=?').get(id);
    if (typeof row?.['token'] !== 'string' || !timingSafeEqual(Buffer.from(raw), Buffer.from(row['token']))) return fail(404, 'Invite link not found');
    const set = this.db.prepare('SELECT owner_id FROM sets WHERE id=?').get(id);
    if (set?.['owner_id'] !== accountId) {
      this.db.prepare('INSERT OR IGNORE INTO sharing_grants VALUES(?,?)').run(id, accountId);
    }
  }

  usage(accountId: string): number {
    return Number(this.db.prepare(`SELECT COALESCE(SUM(length(s.settings)+length(s.name)),0)+
      (SELECT COALESCE(SUM(length(q.fields)),0) FROM questions q JOIN sets s ON s.id=q.set_id WHERE s.owner_id=?)+
      (SELECT COALESCE(SUM(m.size_bytes),0) FROM media m JOIN sets s ON s.id=m.set_id WHERE s.owner_id=?) bytes
      FROM sets s WHERE s.owner_id=?`).get(accountId, accountId, accountId)?.['bytes'] ?? 0);
  }

  private quota(ownerId: string): void { if (this.usage(ownerId) > this.maxBytes) fail(413, 'Question bank storage is full'); }

  list(accountId: string): QuestionSetItem[] {
    return this.db.prepare(`SELECT s.id FROM sets s WHERE s.owner_id=?
      OR EXISTS (SELECT 1 FROM members m WHERE m.set_id=s.id AND m.account_id=?)
      OR EXISTS (SELECT 1 FROM sharing_grants g WHERE g.set_id=s.id AND g.account_id=?)
      ORDER BY s.updated_at DESC`).all(accountId, accountId, accountId)
      .map((r) => this.item(String(r['id']), accountId));
  }

  item(id: string, accountId: string): QuestionSetItem {
    this.beforeRead(id);
    const access = this.access(id, accountId);
    const row = this.db.prepare(`SELECT s.*, length(s.settings)+(SELECT COALESCE(SUM(length(fields)),0) FROM questions WHERE set_id=s.id)+(SELECT COALESCE(SUM(size_bytes),0) FROM media WHERE set_id=s.id) bytes FROM sets s WHERE id=?`).get(id)!;
    const settings: SetSettings = JSON.parse(String(row['settings']));
    return {
      id, name: String(row['name']), matchName: settings.matchName, ownerId: String(row['owner_id']), access,
      sizeBytes: Number(row['bytes']), createdAt: Number(row['created_at']), updatedAt: Number(row['updated_at']),
    };
  }

  create(accountId: string, rawName: unknown, settings?: SetSettings, questions?: { pool: string; fields: QuestionFields }[], files: { folder: string; name: string; data: Buffer }[] = [], replaceId?: string): QuestionSetItem {
    const name = rawName === undefined ? DEFAULT_SET_NAME : text(rawName, 80).trim();
    if (!name) return fail(400, 'Enter a name');
    const initialQuestions = questions ?? defaultQuestions();
    const id = replaceId ?? randomUUID();
    if (replaceId && this.access(id, accountId) !== 'owner') return fail(403, 'Only the owner can replace this set');
    const oldFiles = replaceId ? this.mediaIds(id) : [];
    this.mediaTransaction((written) => {
      const count = Number(this.db.prepare('SELECT COUNT(*) n FROM sets WHERE owner_id=?').get(accountId)?.['n']);
      if (!replaceId && count >= this.maxItems) fail(413, 'Question bank item limit reached');
      if (replaceId) {
        this.db.prepare('DELETE FROM questions WHERE set_id=?').run(id);
        this.db.prepare('DELETE FROM media WHERE set_id=?').run(id);
        this.db.prepare('UPDATE sets SET settings=?,yjs_state=NULL,revision=revision+1,updated_at=? WHERE id=?').run(JSON.stringify(settings ?? defaults(name)), this.clock(), id);
      } else {
        this.db.prepare('INSERT INTO sets(id,owner_id,name,settings,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(id, accountId, name, JSON.stringify(settings ?? defaults(name)), this.clock(), this.clock());
      }
      const positions = new Map<string, number>();
      for (const q of initialQuestions) {
        const position = positions.get(q.pool) ?? 0;
        this.insertQuestion(id, q.pool, position, q.fields);
        positions.set(q.pool, position + 1);
      }
      for (const file of files) {
        const mime = safeMimeForFileName(file.name) ?? 'application/octet-stream';
        const mediaId = this.addMedia(id, file.folder, file.name, mime, file.data.length);
        if (mediaId) written.push({ id: mediaId, bytes: file.data });
      }
      this.quota(accountId);
    });
    this.removeFiles(oldFiles);
    if (replaceId) {
      this.bumpMediaGeneration(id);
      this.onDocReset(id);
    }
    this.onChange(id);
    return this.item(id, accountId);
  }

  snapshot(id: string, accountId: string): QuestionSet {
    this.beforeRead(id);
    const item = this.item(id, accountId);
    const row = this.db.prepare('SELECT settings FROM sets WHERE id=?').get(id)!;
    const settings: SetSettings = JSON.parse(String(row['settings']));
    const questions = this.db.prepare('SELECT id,pool,position,fields FROM questions WHERE set_id=? ORDER BY pool,position,id').all(id).map((q): BankQuestion => ({
      ...questionFields(JSON.parse(String(q['fields']))), id: String(q['id']), pool: String(q['pool']), position: Number(q['position']),
    }));
    return {
      item, settings, questions,
      members: item.access === 'viewer'
        ? []
        : this.db.prepare('SELECT * FROM members WHERE set_id=?').all(id).map((m) => ({ accountId: String(m['account_id']), username: String(m['username']), access: m['access'] === 'editor' ? 'editor' : 'viewer' })),
    };
  }

  share(id: string, ownerId: string, accountId: string, username: string, access: unknown): void {
    if (this.access(id, ownerId) !== 'owner') return fail(403, 'Only the owner can share this set');
    if (accountId === ownerId) return fail(400, 'The owner already has access');
    if (access !== 'editor' && access !== 'viewer' && access !== null) return fail(400, 'Invalid access');
    this.transaction(() => {
      if (access === null) this.db.prepare('DELETE FROM members WHERE set_id=? AND account_id=?').run(id, accountId);
      else this.db.prepare('INSERT INTO members VALUES(?,?,?,?) ON CONFLICT(set_id,account_id) DO UPDATE SET access=excluded.access').run(id, accountId, username, access);
    });
    this.onChange(id);
  }

  rename(id: string, accountId: string, raw: unknown): QuestionSetItem {
    if (this.access(id, accountId) !== 'owner') return fail(403, 'Only the owner can rename this set');
    const name = text(raw, 80).trim();
    if (!name) return fail(400, 'Enter a name');
    this.db.prepare('UPDATE sets SET name=?,updated_at=? WHERE id=?').run(name, this.clock(), id);
    this.onChange(id);
    return this.item(id, accountId);
  }

  remove(id: string, accountId: string): void {
    if (this.access(id, accountId) !== 'owner') return fail(403, 'Only the owner can delete this set');
    const files = this.mediaIds(id);
    this.db.prepare('DELETE FROM sets WHERE id=?').run(id);
    this.removeFiles(files);
    this.mediaGenerations.delete(id);
    this.lastPrunedAt.delete(id);
    this.onDocReset(id);
    this.onChange(id);
  }

  loadYjsState(id: string): Uint8Array | null {
    const row = this.db.prepare('SELECT yjs_state FROM sets WHERE id=?').get(id);
    if (!row) return null;
    const raw = row['yjs_state'];
    return raw instanceof Uint8Array ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : null;
  }

  loadMaterialized(id: string): { settings: SetSettings; questions: MaterializedQuestion[] } | null {
    const row = this.db.prepare('SELECT settings FROM sets WHERE id=?').get(id);
    if (!row) return null;
    const settings: SetSettings = JSON.parse(String(row['settings']));
    const questions = this.db.prepare('SELECT id,pool,position,fields FROM questions WHERE set_id=? ORDER BY pool,position,id').all(id).map((q): MaterializedQuestion => ({
      id: String(q['id']),
      pool: String(q['pool']),
      position: Number(q['position']),
      fields: questionFields(JSON.parse(String(q['fields']))),
    }));
    return { settings, questions };
  }

  validateMaterializedDoc(
    id: string,
    rawSettings: SetSettings,
    rawQuestions: MaterializedQuestion[],
    cache?: ValidationCache,
  ): { settings: SetSettings; settingsJson: string; questions: (MaterializedQuestion & { fieldsJson: string })[]; ownerId: string } {
    const ownerId = this.ownerOf(id);
    const validSettings = setSettings(rawSettings);
    if (rawQuestions.length > 2000) fail(413, 'Question limit reached');

    const refs: { kind: string; name: string }[] = [
      ...validSettings.obstacleImages.map((name) => ({ kind: 'vcnv', name })),
      ...miscImageNames(validSettings.uiConfig.miscImageSrcNames).map((name) => ({ kind: 'misc', name })),
    ];
    let vcnvCount = 0;
    let ttCount = 0;
    let projectedQuestionChars = 0;
    const seenIds = new Set<string>();
    const validQuestions: (MaterializedQuestion & { fieldsJson: string })[] = [];

    for (const q of rawQuestions) {
      if (!VALID_POOL_IDS.has(q.pool)) fail(400, 'Unknown question pool');
      if (q.pool === 'vcnv' && ++vcnvCount > 5) fail(400, 'Question pool is full');
      if (q.pool === 'tt' && ++ttCount > 6) fail(400, 'Question pool is full');
      if (typeof q.id !== 'string' || !q.id || q.id.length > 64 || seenIds.has(q.id)) fail(400, 'Invalid question id');
      seenIds.add(q.id);
      const validFields = questionFields(q.fields);
      const kind = q.pool.split('-')[0];
      refs.push({ kind, name: validFields.mediaSrcName }, { kind, name: validFields.secondaryMediaSrcName });
      const fieldsJson = JSON.stringify(validFields);
      projectedQuestionChars += fieldsJson.length;
      validQuestions.push({ id: q.id, pool: q.pool, position: q.position, fields: validFields, fieldsJson });
    }

    this.validateReferences(id, refs, cache);

    const idsToCheck = cache
      ? validQuestions.map((q) => q.id).filter((qId) => !cache.ownQuestionIds.has(qId))
      : validQuestions.map((q) => q.id);
    for (let i = 0; i < idsToCheck.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = idsToCheck.slice(i, i + SQLITE_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(`SELECT id, set_id FROM questions WHERE id IN (${placeholders})`).all(...chunk);
      for (const row of rows) {
        if (String(row['set_id']) !== id) fail(400, 'Invalid question id');
        cache?.ownQuestionIds.add(String(row['id']));
      }
    }

    const settingsJson = JSON.stringify(validSettings);
    const currentSetChars = Number(
      this.db.prepare(`SELECT length(s.settings)+(SELECT COALESCE(SUM(length(q.fields)),0) FROM questions q WHERE q.set_id=s.id) bytes FROM sets s WHERE s.id=?`).get(id)?.['bytes'] ?? 0,
    );
    const projectedUsage = this.usage(ownerId) - currentSetChars + settingsJson.length + projectedQuestionChars;
    if (projectedUsage > this.maxBytes) fail(413, 'Question bank storage is full');

    return { settings: validSettings, settingsJson, questions: validQuestions, ownerId };
  }

  saveMaterializedDoc(id: string, yjsState: Uint8Array, settings: SetSettings, questions: MaterializedQuestion[]): void {
    if (yjsState.byteLength > MAX_YJS_STATE_BYTES) fail(413, 'Document history exceeds size limit');
    this.transaction(() => {
      const { settingsJson, questions: validQuestions, ownerId } = this.validateMaterializedDoc(id, settings, questions);
      this.db.prepare('UPDATE sets SET settings=?,yjs_state=?,revision=revision+1,updated_at=? WHERE id=?')
        .run(settingsJson, yjsState, this.clock(), id);

      const existingRows = this.db.prepare('SELECT id,pool,position,fields FROM questions WHERE set_id=?').all(id);
      const existingById = new Map<string, { pool: string; position: number; fields: string }>();
      for (const row of existingRows) {
        existingById.set(String(row['id']), {
          pool: String(row['pool']),
          position: Number(row['position']),
          fields: String(row['fields']),
        });
      }

      const incomingIds = new Set(validQuestions.map((q) => q.id));
      const deleteStmt = this.db.prepare('DELETE FROM questions WHERE id=? AND set_id=?');
      for (const existingId of existingById.keys()) {
        if (!incomingIds.has(existingId)) deleteStmt.run(existingId, id);
      }

      const updateStmt = this.db.prepare('UPDATE questions SET pool=?,position=?,fields=?,revision=revision+1 WHERE id=? AND set_id=?');
      const insertStmt = this.db.prepare('INSERT INTO questions(id,set_id,pool,position,fields,revision) VALUES(?,?,?,?,?,0)');
      for (const q of validQuestions) {
        const prev = existingById.get(q.id);
        if (!prev) {
          insertStmt.run(q.id, id, q.pool, q.position, q.fieldsJson);
        } else if (prev.pool !== q.pool || prev.position !== q.position || prev.fields !== q.fieldsJson) {
          updateStmt.run(q.pool, q.position, q.fieldsJson, q.id, id);
        }
      }

      this.quota(ownerId);
    });
    const now = this.clock();
    const lastPrune = this.lastPrunedAt.get(id) ?? 0;
    if (now - lastPrune >= PRUNE_INTERVAL_MS) {
      this.lastPrunedAt.set(id, now);
      this.pruneUnreferencedMedia(id);
    }
  }

  pruneUnreferencedMedia(setId: string, graceMs = 60_000): number {
    const removed: { id: string; storage: BankMediaMode }[] = [];
    this.transaction(() => {
      const data = this.loadMaterialized(setId);
      if (!data) return;

      const referenced = new Set<string>();
      const refKey = (kind: string, name: string): string => `${kind}\0${name}`;

      for (const name of data.settings.obstacleImages) {
        if (name) referenced.add(refKey('vcnv', name));
      }
      for (const name of miscImageNames(data.settings.uiConfig.miscImageSrcNames)) {
        referenced.add(refKey('misc', name));
      }
      for (const q of data.questions) {
        const kind = q.pool.split('-')[0];
        if (q.fields.mediaSrcName) referenced.add(refKey(kind, q.fields.mediaSrcName));
        if (q.fields.secondaryMediaSrcName) referenced.add(refKey(kind, q.fields.secondaryMediaSrcName));
      }

      const cutoff = this.clock() - graceMs;
      const rows = this.db.prepare(
        'SELECT id,kind,name,storage FROM media WHERE set_id=? AND created_at<=?',
      ).all(setId, cutoff);

      const deleteStmt = this.db.prepare('DELETE FROM media WHERE id=? AND set_id=?');
      for (const row of rows) {
        const kind = String(row['kind']);
        const name = String(row['name']);
        if (referenced.has(refKey(kind, name))) continue;
        const mediaId = String(row['id']);
        deleteStmt.run(mediaId, setId);
        removed.push({ id: mediaId, storage: row['storage'] === 'file' ? 'file' : 'sqlite' });
      }
    });
    if (removed.length > 0) {
      this.bumpMediaGeneration(setId);
      this.removeFiles(removed);
    }
    this.lastPrunedAt.set(setId, this.clock());
    return removed.length;
  }

  private insertQuestion(id: string, pool: string, position: number, fields: QuestionFields): string {
    if (!VALID_POOL_IDS.has(pool)) return fail(400, 'Unknown question pool');
    const questionId = randomUUID();
    this.db.prepare('INSERT INTO questions(id,set_id,pool,position,fields) VALUES(?,?,?,?,?)').run(questionId, id, pool, position, JSON.stringify(fields));
    return questionId;
  }

  private validateReferences(id: string, refs: { kind: string; name: string }[], cache?: ValidationCache): void {
    if (cache) {
      const currentGen = this.mediaGeneration(id);
      if (cache.mediaGeneration !== currentGen) {
        const mediaRows = this.db.prepare('SELECT kind,name FROM media WHERE set_id=?').all(id);
        cache.mediaRefs = new Set<string>(mediaRows.map((r) => `${String(r['kind'])}\0${String(r['name'])}`));
        cache.mediaGeneration = currentGen;
      }
    }
    const check = this.db.prepare('SELECT 1 FROM media WHERE set_id=? AND kind=? AND name=?');
    for (const { kind, name } of refs) {
      if (!name) continue;
      const key = `${kind}\0${name}`;
      if (cache?.mediaRefs.has(key)) continue;
      if (!check.get(id, kind, name)) fail(400, 'Upload the referenced media first');
      cache?.mediaRefs.add(key);
    }
  }

  private addMedia(setId: string, kind: string, name: string, mime: string, size: number): string | undefined {
    const id = randomUUID();
    const result = this.db.prepare(
      "INSERT INTO media(id,set_id,kind,name,mime,data,storage,size_bytes,created_at) VALUES(?,?,?,?,?,X'',?,?,?) ON CONFLICT(set_id,kind,name) DO NOTHING",
    ).run(id, setId, kind, name, mime, this.mediaMode, size, this.clock());
    return result.changes ? id : undefined;
  }

  private mediaIds(setId: string): { id: string; storage: BankMediaMode }[] {
    return this.db.prepare('SELECT id,storage FROM media WHERE set_id=?').all(setId)
      .map(row => ({ id: String(row['id']), storage: row['storage'] === 'file' ? 'file' : 'sqlite' }));
  }

  private removeFiles(files: { id: string; storage: BankMediaMode }[]): void {
    for (const { id, storage } of files) {
      try { this.mediaStores[storage].remove(id); }
      catch { console.warn('Could not remove bank media', id); }
    }
  }

  uploadMedia(id: string, accountId: string, kind: string, mime: string, bytes: Buffer): string {
    this.access(id, accountId, true);
    if (!['kd', 'vcnv', 'tt', 'vd', 'chp', 'misc'].includes(kind)) return fail(400, 'Unknown media kind');
    const extension = bankMediaExtension(mime, bytes);
    if (!extension) return fail(400, 'Unsupported media type or file content');
    const name = `${randomUUID()}.${extension}`;
    this.mediaTransaction((written) => {
      const ownerId = this.ownerOf(id);
      const mediaId = this.addMedia(id, kind, name, mime, bytes.length);
      if (!mediaId) throw new Error('Duplicate media name');
      this.quota(ownerId);
      written.push({ id: mediaId, bytes });
    });
    return name;
  }

  media(id: string, accountId: string, kind: string, name: string): { content: StoredMedia; mime: string } {
    this.access(id, accountId);
    const row = this.db.prepare('SELECT id,storage,mime FROM media WHERE set_id=? AND kind=? AND name=?').get(id, kind, name);
    if (!row) return fail(404, 'Media not found');
    return { content: this.mediaStores[row['storage'] === 'file' ? 'file' : 'sqlite'].open(String(row['id'])), mime: String(row['mime']) };
  }

  files(id: string, accountId: string, maxBytes = Infinity): { folder: 'kd' | 'vcnv' | 'tt' | 'vd' | 'chp' | 'misc'; name: string; data: Buffer }[] {
    this.beforeRead(id);
    this.access(id, accountId);
    const rows = this.db.prepare('SELECT id,storage,kind,name,size_bytes FROM media WHERE set_id=?').all(id);
    if (rows.reduce((total, row) => total + Number(row['size_bytes']), 0) > maxBytes) return fail(413, 'Room storage is full');
    return rows.map((r) => {
      const folder = r['kind'];
      if (folder !== 'kd' && folder !== 'vcnv' && folder !== 'tt' && folder !== 'vd' && folder !== 'chp' && folder !== 'misc') throw new Error('Invalid stored media kind');
      const content = this.mediaStores[r['storage'] === 'file' ? 'file' : 'sqlite'].open(String(r['id']));
      return { folder, name: String(r['name']), data: readStoredMedia(content) };
    });
  }

  editorData(id: string, accountId: string): EditorData {
    this.beforeRead(id);
    const doc = this.snapshot(id, accountId);
    const pool = (name: string) => doc.questions.filter((q) => q.pool === name).map(({ question, answer, type, value, mediaSrcName, secondaryMediaSrcName }) => ({ question, answer, type, value, mediaSrcName, secondaryMediaSrcName }));
    return {
      uid: id, dateModified: doc.item.updatedAt, uiConfig: doc.settings.uiConfig,
      matchData: { matchName: doc.settings.matchName, matchVersion: doc.settings.matchVersion, matchPos: 0, players: doc.settings.players.map((name) => ({ name, score: 0, isReady: false })) },
      questionBank: {
        kd: doc.settings.matchVersion === 23 ? { o23Questions: [0, 1, 2].map((i) => pool(`kd-single-${i}`)) } : { o24Questions: { multiplayer: pool('kd-multi'), singleplayer: [0, 1, 2, 3].map((i) => pool(`kd-single-${i}`)) } },
        vcnv: { cnv: doc.settings.obstacle, cnvMediaSrcNames: doc.settings.obstacleImages, questions: pool('vcnv') },
        tt: { questions: pool('tt') },
        vd: { questions: [0, 1, 2, 3].map((i) => pool(`vd-${i}`)) },
        chp: { questions: pool('chp') },
      },
    };
  }

  importData(accountId: string, raw: unknown, files: { folder: string; name: string; data: Buffer }[] = [], replaceId?: string): QuestionSetItem {
    if (!record(raw) || !record(raw['matchData']) || !record(raw['questionBank'])) return fail(400, 'Expected structured editor data');
    const match = raw['matchData'];
    const bank = raw['questionBank'];
    const ui = record(raw['uiConfig']) ? raw['uiConfig'] : defaults('').uiConfig;
    const rawMisc = record(ui['miscImageSrcNames']) ? ui['miscImageSrcNames'] : {};
    const miscImageSrcNames: BankMiscImages = {};
    for (const slot of BRAND_SLOTS) {
      if (typeof rawMisc[slot] === 'string' && rawMisc[slot]) miscImageSrcNames[slot] = rawMisc[slot];
    }
    if (Array.isArray(rawMisc['players'])) {
      const playerImages = rawMisc['players'].slice(0, 4).map((p: unknown) => (typeof p === 'string' ? p : ''));
      if (playerImages.some((p) => p !== '')) miscImageSrcNames.players = playerImages;
    }
    const rawName = typeof match['matchName'] === 'string' ? match['matchName'].trim() : '';
    const matchName = (rawName || 'Bộ câu hỏi đã nhập').slice(0, 80);
    const matchVersion: MatchVersion = isMatchVersion(match['matchVersion']) ? match['matchVersion'] : DEFAULT_MATCH_VERSION;
    const obstacle = record(bank['vcnv']) ? bank['vcnv'] : {};
    const settings = setSettings({
      matchName, matchVersion,
      players: Array.isArray(match['players']) ? match['players'].slice(0, 4).map((p: unknown) => record(p) ? String(p['name'] ?? '') : '') : [],
      obstacle: typeof obstacle['cnv'] === 'string' ? obstacle['cnv'] : '',
      obstacleImages: Array.isArray(obstacle['cnvMediaSrcNames']) ? obstacle['cnvMediaSrcNames'].slice(0, 5).map((p: unknown) => String(p ?? '')) : [],
      uiConfig: { darkMode: typeof ui['darkMode'] === 'boolean' ? ui['darkMode'] : true, pallette: typeof ui['pallette'] === 'number' && Number.isFinite(ui['pallette']) ? ui['pallette'] : 10, miscImageSrcNames },
    });
    const questions: { pool: string; fields: QuestionFields }[] = [];
    const add = (pool: string, values: unknown): void => {
      if (values === undefined) return;
      if (!Array.isArray(values)) return fail(400, 'Invalid question pool');
      for (const q of values) {
        if (!record(q)) return fail(400, 'Invalid question');
        questions.push({
          pool,
          fields: questionFields({
            question: typeof q['question'] === 'string' ? q['question'] : '',
            answer: typeof q['answer'] === 'string' ? q['answer'] : '',
            type: typeof q['type'] === 'number' && Number.isInteger(q['type']) ? q['type'] : 0,
            value: typeof q['value'] === 'number' && Number.isFinite(q['value']) ? q['value'] : 0,
            mediaSrcName: typeof q['mediaSrcName'] === 'string' ? q['mediaSrcName'] : '',
            secondaryMediaSrcName: typeof q['secondaryMediaSrcName'] === 'string' ? q['secondaryMediaSrcName'] : '',
          }),
        });
      }
    };
    const kd = record(bank['kd']) ? bank['kd'] : {};
    const o24 = record(kd['o24Questions']) ? kd['o24Questions'] : {};
    const o24Lower: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o24)) o24Lower[k.toLowerCase()] ??= v;
    const hasPoolQuestions = (v: unknown): boolean =>
      Array.isArray(v) && v.some((pool) => Array.isArray(pool) && pool.length > 0);
    const o23Singles = kd['o23Questions'];
    const o24Singles = o24Lower['singleplayer'];
    const singles =
      matchVersion === 23
        ? (hasPoolQuestions(o23Singles) ? o23Singles : (o24Singles ?? o23Singles))
        : (hasPoolQuestions(o24Singles)
            ? o24Singles
            : hasPoolQuestions(o23Singles)
              ? o23Singles
              : (o24Singles ?? o23Singles));
    if (singles !== undefined) {
      if (!Array.isArray(singles) || singles.length > 4) return fail(400, 'Invalid player pools');
      singles.forEach((pool, i) => add(`kd-single-${i}`, pool));
    }
    add('kd-multi', o24Lower['multiplayer']);
    for (const kind of ['vcnv', 'tt', 'chp']) { const round = bank[kind]; if (record(round)) add(kind, round['questions']); }
    const vd = bank['vd'];
    if (record(vd) && vd['questions'] !== undefined) {
      if (!Array.isArray(vd['questions']) || vd['questions'].length > 4) return fail(400, 'Invalid finishing pools');
      vd['questions'].forEach((pool, i) => add(`vd-${i}`, pool));
    }
    if (questions.length > 2000) return fail(413, 'Question limit reached');
    return this.create(accountId, settings.matchName, settings, questions, files, replaceId);
  }
}
