import * as Y from 'yjs';
import {
  BankActivityEvent,
  BankYjsResetPayload,
  BankYjsUpdateAck,
  MAX_ACTIVITIES_PER_SET,
  QUESTION_POOLS,
  SetSettings,
} from '../contracts/bank';
import {
  BankError,
  MaterializedQuestion,
  questionFields,
  QuestionBankStore,
  setSettings,
  ValidationCache,
} from './question-bank.store';

const FLUSH_DEBOUNCE_MS = 250;
const FLUSH_MAX_WAIT_MS = 1000;
const MAX_CLIENT_UPDATE_BYTES = 256 * 1024;
const EDIT_DEDUP_WINDOW_MS = 8000;
const GENERIC_DEDUP_WINDOW_MS = 1500;
const MAX_QUESTION_MAP_ENTRIES = 2500;
const VALID_POOL_IDS = new Set(QUESTION_POOLS.map((p) => p.id));
const ALLOWED_BRAND_SLOTS = new Set(['logo', 'logo-long', 'background', 'placeholder']);

interface LiveDocEntry {
  doc: Y.Doc;
  shadow: Y.Doc;
  epoch: number;
  validationCache: ValidationCache;
  timer: NodeJS.Timeout | null;
  maxTimer: NodeJS.Timeout | null;
  dirty: boolean;
}

function readText(value: unknown): unknown {
  if (value instanceof Y.Text) return value.toString();
  return undefined;
}

function hydrateDoc(doc: Y.Doc, settings: SetSettings, questions: MaterializedQuestion[]): void {
  doc.transact(() => {
    const settingsMap = doc.getMap<unknown>('settings');
    const matchName = new Y.Text();
    matchName.insert(0, settings.matchName);
    settingsMap.set('matchName', matchName);
    settingsMap.set('matchVersion', settings.matchVersion);

    const players = new Y.Array<Y.Text>();
    for (let i = 0; i < 4; i++) {
      const playerText = new Y.Text();
      playerText.insert(0, settings.players[i] ?? '');
      players.push([playerText]);
    }
    settingsMap.set('players', players);

    const obstacle = new Y.Text();
    obstacle.insert(0, settings.obstacle);
    settingsMap.set('obstacle', obstacle);

    const obstacleImages = new Y.Array<string>();
    const paddedImages = Array.from({ length: 5 }, (_, i) => settings.obstacleImages[i] ?? '');
    obstacleImages.push(paddedImages);
    settingsMap.set('obstacleImages', obstacleImages);

    settingsMap.set('darkMode', settings.uiConfig.darkMode);
    settingsMap.set('pallette', settings.uiConfig.pallette);

    const misc = new Y.Map<string>();
    for (const key of ['logo', 'logo-long', 'background', 'placeholder'] as const) {
      const value = settings.uiConfig.miscImageSrcNames[key];
      if (typeof value === 'string') misc.set(key, value);
    }
    settingsMap.set('miscImageSrcNames', misc);

    const playerImages = new Y.Array<string>();
    const paddedPlayerImages = Array.from(
      { length: 4 },
      (_, i) => settings.uiConfig.miscImageSrcNames.players?.[i] ?? '',
    );
    playerImages.push(paddedPlayerImages);
    settingsMap.set('playerImages', playerImages);

    const questionsMap = doc.getMap<Y.Map<unknown>>('questions');
    const byPool = new Map<string, string[]>();
    for (const pool of QUESTION_POOLS) byPool.set(pool.id, []);

    for (const q of questions) {
      const qMap = new Y.Map<unknown>();
      const qText = new Y.Text();
      qText.insert(0, q.fields.question);
      const aText = new Y.Text();
      aText.insert(0, q.fields.answer);
      qMap.set('question', qText);
      qMap.set('answer', aText);
      qMap.set('type', q.fields.type);
      qMap.set('value', q.fields.value);
      qMap.set('mediaSrcName', q.fields.mediaSrcName);
      qMap.set('secondaryMediaSrcName', q.fields.secondaryMediaSrcName);
      questionsMap.set(q.id, qMap);
      byPool.get(q.pool)?.push(q.id);
    }

    const poolsMap = doc.getMap<Y.Array<string>>('pools');
    for (const pool of QUESTION_POOLS) {
      const arr = new Y.Array<string>();
      const ids = byPool.get(pool.id) ?? [];
      if (ids.length) arr.push(ids);
      poolsMap.set(pool.id, arr);
    }
  }, 'hydrate');
}

function ensureDocShape(doc: Y.Doc): boolean {
  const poolsMap = doc.getMap<Y.Array<string>>('pools');
  const settingsMap = doc.getMap<unknown>('settings');
  const missingPools = QUESTION_POOLS.filter((pool) => !(poolsMap.get(pool.id) instanceof Y.Array));
  const missingPlayerImages = !(settingsMap.get('playerImages') instanceof Y.Array);
  if (!missingPools.length && !missingPlayerImages) return false;
  doc.transact(() => {
    for (const pool of missingPools) poolsMap.set(pool.id, new Y.Array<string>());
    if (missingPlayerImages) {
      const playerImages = new Y.Array<string>();
      playerImages.push(['', '', '', '']);
      settingsMap.set('playerImages', playerImages);
    }
  }, 'hydrate');
  return true;
}

export function extractDoc(doc: Y.Doc): { settings: SetSettings; questions: MaterializedQuestion[] } {
  const settingsMap = doc.getMap<unknown>('settings');
  const rawPlayers = settingsMap.get('players');
  const rawObstacleImages = settingsMap.get('obstacleImages');
  const rawMisc = settingsMap.get('miscImageSrcNames');
  const rawPlayerImages = settingsMap.get('playerImages');

  if (!(rawPlayers instanceof Y.Array)) throw new BankError(400, 'Invalid players list');
  if (!(rawObstacleImages instanceof Y.Array)) throw new BankError(400, 'Invalid obstacle images');

  const miscImageSrcNames: Record<string, unknown> = {};
  if (rawMisc instanceof Y.Map) {
    rawMisc.forEach((value, key) => {
      if (!ALLOWED_BRAND_SLOTS.has(key)) throw new BankError(400, 'Invalid brand slot');
      miscImageSrcNames[key] = value;
    });
  } else if (rawMisc !== undefined) {
    throw new BankError(400, 'Invalid appearance');
  }
  if (rawPlayerImages instanceof Y.Array) {
    const arr = rawPlayerImages.toArray();
    if (arr.length > 4 || arr.some((v) => typeof v !== 'string')) {
      throw new BankError(400, 'Invalid player images');
    }
    if (arr.some((v) => v !== '')) miscImageSrcNames['players'] = arr;
  } else if (rawPlayerImages !== undefined) {
    throw new BankError(400, 'Invalid player images');
  }

  const settings = setSettings({
    matchName: readText(settingsMap.get('matchName')),
    matchVersion: settingsMap.get('matchVersion'),
    players: rawPlayers.toArray().map(readText),
    obstacle: readText(settingsMap.get('obstacle')),
    obstacleImages: rawObstacleImages.toArray(),
    uiConfig: {
      darkMode: settingsMap.get('darkMode'),
      pallette: settingsMap.get('pallette'),
      miscImageSrcNames,
    },
  });

  const questionsMap = doc.getMap<Y.Map<unknown>>('questions');
  if (questionsMap.size > MAX_QUESTION_MAP_ENTRIES) {
    throw new BankError(413, 'Question limit reached');
  }

  const poolsMap = doc.getMap<Y.Array<string>>('pools');
  for (const key of poolsMap.keys()) {
    if (!VALID_POOL_IDS.has(key)) throw new BankError(400, 'Unknown question pool');
  }

  const seen = new Set<string>();
  const questions: MaterializedQuestion[] = [];
  for (const pool of QUESTION_POOLS) {
    const arr = poolsMap.get(pool.id);
    if (arr === undefined) continue;
    if (!(arr instanceof Y.Array)) throw new BankError(400, 'Invalid question pool');
    let position = 0;
    for (const rawId of arr.toArray()) {
      if (typeof rawId !== 'string' || !rawId || rawId.length > 64) {
        throw new BankError(400, 'Invalid question id');
      }
      if (seen.has(rawId)) continue;
      const qMap = questionsMap.get(rawId);
      if (qMap === undefined) continue;
      if (!(qMap instanceof Y.Map)) throw new BankError(400, 'Invalid question');
      seen.add(rawId);
      const fields = questionFields({
        question: readText(qMap.get('question')),
        answer: readText(qMap.get('answer')),
        type: qMap.get('type'),
        value: qMap.get('value'),
        mediaSrcName: qMap.get('mediaSrcName'),
        secondaryMediaSrcName: qMap.get('secondaryMediaSrcName'),
      });
      questions.push({ id: rawId, pool: pool.id, position: position++, fields });
    }
  }

  return { settings, questions };
}

/** Manages live Y.Docs, debounced SQLite persistence, and per-set activity history. */
export class BankDocHub {
  private readonly docs = new Map<string, LiveDocEntry>();
  private readonly docEpochs = new Map<string, number>();
  private readonly activities = new Map<string, BankActivityEvent[]>();
  private epochCounter = Date.now();
  onFlushError?: (setId: string, error: unknown) => void;

  constructor(private readonly bank: QuestionBankStore) {}

  getEpoch(setId: string): number {
    const existing = this.docEpochs.get(setId);
    if (existing !== undefined) return existing;
    const next = ++this.epochCounter;
    this.docEpochs.set(setId, next);
    return next;
  }

  private bumpEpoch(setId: string): number {
    const next = ++this.epochCounter;
    this.docEpochs.set(setId, next);
    const entry = this.docs.get(setId);
    if (entry) entry.epoch = next;
    return next;
  }

  private clearTimers(entry: LiveDocEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.maxTimer) {
      clearTimeout(entry.maxTimer);
      entry.maxTimer = null;
    }
  }

  private currentReset(setId: string): BankYjsResetPayload | null {
    const entry = this.docs.get(setId);
    if (!entry) return null;
    return { epoch: entry.epoch, state: Y.encodeStateAsUpdate(entry.doc) };
  }

  getOrLoad(setId: string): Y.Doc {
    const existing = this.docs.get(setId);
    if (existing) return existing.doc;

    const state = this.bank.loadYjsState(setId);
    const doc = new Y.Doc();
    let needsPersist = false;
    if (state) {
      Y.applyUpdate(doc, state, 'hydrate');
      if (ensureDocShape(doc)) needsPersist = true;
    } else {
      const data = this.bank.loadMaterialized(setId);
      if (!data) {
        doc.destroy();
        throw new BankError(404, 'Question set not found');
      }
      hydrateDoc(doc, data.settings, data.questions);
      needsPersist = true;
    }

    const shadow = new Y.Doc();
    Y.applyUpdate(shadow, Y.encodeStateAsUpdate(doc), 'hydrate');
    const epoch = this.getEpoch(setId);
    const validationCache = this.bank.createValidationCache(setId);
    const entry: LiveDocEntry = {
      doc,
      shadow,
      epoch,
      validationCache,
      timer: null,
      maxTimer: null,
      dirty: needsPersist,
    };
    this.docs.set(setId, entry);
    if (needsPersist) {
      try {
        this.flush(setId);
      } catch (error) {
        this.clearTimers(entry);
        entry.doc.destroy();
        entry.shadow.destroy();
        this.docs.delete(setId);
        throw error;
      }
    }
    return doc;
  }

  applyClientUpdate(
    setId: string,
    accountId: string,
    update: Uint8Array,
    clientEpoch?: number,
  ): BankYjsUpdateAck {
    try {
      this.bank.access(setId, accountId, true);
    } catch (error) {
      const includeReset = error instanceof BankError && error.status === 403;
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Access denied',
        code: 'denied',
        reset: includeReset ? this.currentReset(setId) : null,
      };
    }

    if (update.byteLength === 0) {
      return {
        ok: false,
        error: 'Empty update',
        code: 'invalid',
        reset: this.currentReset(setId),
      };
    }
    if (update.byteLength > MAX_CLIENT_UPDATE_BYTES) {
      return {
        ok: false,
        error: 'Update exceeds size limit',
        code: 'invalid',
        reset: this.currentReset(setId),
      };
    }

    let liveDoc: Y.Doc;
    try {
      liveDoc = this.getOrLoad(setId);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Question set not found',
        code: 'invalid',
      };
    }

    const entry = this.docs.get(setId)!;
    if (clientEpoch !== undefined && clientEpoch !== entry.epoch) {
      return {
        ok: false,
        error: 'Tài liệu đã được đặt lại.',
        code: 'stale-epoch',
        reset: { epoch: entry.epoch, state: Y.encodeStateAsUpdate(entry.doc) },
      };
    }

    try {
      Y.applyUpdate(entry.shadow, update, 'client-validate');
      const { settings, questions } = extractDoc(entry.shadow);
      this.bank.validateMaterializedDoc(setId, settings, questions, entry.validationCache);
    } catch (error) {
      entry.shadow.destroy();
      const rebuilt = new Y.Doc();
      Y.applyUpdate(rebuilt, Y.encodeStateAsUpdate(entry.doc), 'hydrate');
      entry.shadow = rebuilt;
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Invalid document update',
        code: 'rejected',
        reset: { epoch: entry.epoch, state: Y.encodeStateAsUpdate(entry.doc) },
      };
    }

    Y.applyUpdate(liveDoc, update, 'client');
    entry.dirty = true;
    this.scheduleFlush(setId, entry);
    return { ok: true, epoch: entry.epoch };
  }

  private runScheduledFlush(setId: string): void {
    try {
      this.flush(setId);
    } catch (error) {
      console.error('Failed to flush bank Y.Doc', setId, error);
      this.onFlushError?.(setId, error);
    }
  }

  private scheduleFlush(setId: string, entry: LiveDocEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.runScheduledFlush(setId);
    }, FLUSH_DEBOUNCE_MS);
    entry.timer.unref();

    if (!entry.maxTimer) {
      entry.maxTimer = setTimeout(() => {
        entry.maxTimer = null;
        this.runScheduledFlush(setId);
      }, FLUSH_MAX_WAIT_MS);
      entry.maxTimer.unref();
    }
  }

  flush(setId: string): void {
    const entry = this.docs.get(setId);
    if (!entry) return;
    this.clearTimers(entry);
    if (!entry.dirty) return;
    const { settings, questions } = extractDoc(entry.doc);
    const yjsState = Y.encodeStateAsUpdate(entry.doc);
    this.bank.saveMaterializedDoc(setId, yjsState, settings, questions);
    entry.validationCache.ownQuestionIds = new Set(questions.map((q) => q.id));
    entry.dirty = false;
  }

  flushAll(): void {
    for (const setId of [...this.docs.keys()]) {
      try {
        this.flush(setId);
      } catch (error) {
        if (!(error instanceof BankError && error.status === 404)) {
          console.error('Failed to flush bank Y.Doc during shutdown', setId, error);
          this.onFlushError?.(setId, error);
        }
      }
    }
  }

  reset(setId: string): BankYjsResetPayload | null {
    const entry = this.docs.get(setId);
    if (entry) {
      this.clearTimers(entry);
      entry.doc.destroy();
      entry.shadow.destroy();
      this.docs.delete(setId);
    }
    if (!this.bank.loadMaterialized(setId)) {
      this.activities.delete(setId);
      this.docEpochs.delete(setId);
      return null;
    }
    const epoch = this.bumpEpoch(setId);
    const freshDoc = this.getOrLoad(setId);
    return { epoch, state: Y.encodeStateAsUpdate(freshDoc) };
  }

  releaseIfUnused(setId: string, activeCount: number): void {
    if (activeCount > 0) return;
    const entry = this.docs.get(setId);
    if (entry) {
      try {
        this.flush(setId);
      } catch (error) {
        if (!(error instanceof BankError && error.status === 404)) {
          console.error('Failed to flush bank Y.Doc on release', setId, error);
        }
      }
      try {
        this.bank.pruneUnreferencedMedia(setId);
      } catch (error) {
        console.error('Failed to prune bank media on release', setId, error);
      }
      this.clearTimers(entry);
      entry.doc.destroy();
      entry.shadow.destroy();
      this.docs.delete(setId);
    }
    this.activities.delete(setId);
  }

  addActivity(setId: string, event: BankActivityEvent): boolean {
    let list = this.activities.get(setId);
    if (!list) {
      list = [];
      this.activities.set(setId, list);
    }
    if (event.kind === 'edit') {
      for (let i = list.length - 1; i >= 0; i--) {
        const prev = list[i];
        if (event.ts - prev.ts >= EDIT_DEDUP_WINDOW_MS) break;
        if (prev.kind !== 'edit' || prev.accountId !== event.accountId) continue;
        if (event.anchorId !== undefined) {
          if (prev.anchorId === event.anchorId) return false;
        } else if (prev.anchorId === undefined && prev.route === event.route && prev.subTab === event.subTab) {
          return false;
        }
      }
    } else if (event.kind !== 'join' && event.kind !== 'replace') {
      for (let i = list.length - 1; i >= 0; i--) {
        const prev = list[i];
        if (event.ts - prev.ts >= GENERIC_DEDUP_WINDOW_MS) break;
        if (
          prev.kind === event.kind &&
          prev.accountId === event.accountId &&
          prev.route === event.route &&
          prev.anchorId === event.anchorId
        ) {
          return false;
        }
      }
    }
    list.push(event);
    if (list.length > MAX_ACTIVITIES_PER_SET) list.splice(0, list.length - MAX_ACTIVITIES_PER_SET);
    return true;
  }

  getActivities(setId: string): BankActivityEvent[] {
    return [...(this.activities.get(setId) ?? [])];
  }
}
