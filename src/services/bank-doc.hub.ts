import * as Y from 'yjs';
import { BankActivityEvent, QUESTION_POOLS, SetSettings } from '../contracts/bank';
import { BankError, MaterializedQuestion, questionFields, QuestionBankStore, setSettings } from './question-bank.store';

const FLUSH_DEBOUNCE_MS = 250;
const MAX_CLIENT_UPDATE_BYTES = 128 * 1024;
const MAX_ACTIVITIES_PER_SET = 50;
const EDIT_DEDUP_WINDOW_MS = 8000;
const MAX_QUESTION_MAP_ENTRIES = 2500;
const VALID_POOL_IDS = new Set(QUESTION_POOLS.map((p) => p.id));

interface LiveDocEntry {
  doc: Y.Doc;
  timer: NodeJS.Timeout | null;
  dirty: boolean;
}

function readText(value: unknown): unknown {
  if (value instanceof Y.Text) return value.toString();
  if (typeof value === 'string') return value;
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

function ensureDocShape(doc: Y.Doc): void {
  const poolsMap = doc.getMap<Y.Array<string>>('pools');
  const settingsMap = doc.getMap<unknown>('settings');
  const missingPools = QUESTION_POOLS.filter((pool) => !(poolsMap.get(pool.id) instanceof Y.Array));
  const missingPlayerImages = !(settingsMap.get('playerImages') instanceof Y.Array);
  if (!missingPools.length && !missingPlayerImages) return;
  doc.transact(() => {
    for (const pool of missingPools) poolsMap.set(pool.id, new Y.Array<string>());
    if (missingPlayerImages) {
      const playerImages = new Y.Array<string>();
      playerImages.push(['', '', '', '']);
      settingsMap.set('playerImages', playerImages);
    }
  }, 'hydrate');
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
    rawMisc.forEach((value, key) => { miscImageSrcNames[key] = value; });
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
  private readonly activities = new Map<string, BankActivityEvent[]>();

  constructor(private readonly bank: QuestionBankStore) {}

  getOrLoad(setId: string): Y.Doc {
    const existing = this.docs.get(setId);
    if (existing) return existing.doc;

    const state = this.bank.loadYjsState(setId);
    const doc = new Y.Doc();
    if (state) {
      Y.applyUpdate(doc, state, 'hydrate');
      ensureDocShape(doc);
    } else {
      const data = this.bank.loadMaterialized(setId);
      if (!data) {
        doc.destroy();
        throw new BankError(404, 'Question set not found');
      }
      hydrateDoc(doc, data.settings, data.questions);
    }

    this.docs.set(setId, { doc, timer: null, dirty: false });
    return doc;
  }

  applyClientUpdate(setId: string, accountId: string, update: Uint8Array): { ok: true } | { ok: false; error: string } {
    try {
      this.bank.access(setId, accountId, true);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Access denied' };
    }

    if (update.byteLength === 0) return { ok: false, error: 'Empty update' };
    if (update.byteLength > MAX_CLIENT_UPDATE_BYTES) return { ok: false, error: 'Update exceeds size limit' };

    let liveDoc: Y.Doc;
    try {
      liveDoc = this.getOrLoad(setId);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Question set not found' };
    }

    const scratch = new Y.Doc();
    try {
      Y.applyUpdate(scratch, Y.encodeStateAsUpdate(liveDoc));
      Y.applyUpdate(scratch, update);
      const { settings, questions } = extractDoc(scratch);
      this.bank.validateMaterializedDoc(setId, settings, questions);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Invalid document update' };
    } finally {
      scratch.destroy();
    }

    Y.applyUpdate(liveDoc, update, 'client');
    const entry = this.docs.get(setId)!;
    entry.dirty = true;
    this.scheduleFlush(setId, entry);
    return { ok: true };
  }

  private scheduleFlush(setId: string, entry: LiveDocEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      try {
        this.flush(setId);
      } catch (error) {
        console.error('Failed to flush bank Y.Doc', setId, error);
      }
    }, FLUSH_DEBOUNCE_MS);
    entry.timer.unref();
  }

  flush(setId: string): void {
    const entry = this.docs.get(setId);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (!entry.dirty) return;
    const { settings, questions } = extractDoc(entry.doc);
    const yjsState = Y.encodeStateAsUpdate(entry.doc);
    this.bank.saveMaterializedDoc(setId, yjsState, settings, questions);
    entry.dirty = false;
  }

  reset(setId: string): Uint8Array | null {
    const entry = this.docs.get(setId);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.doc.destroy();
      this.docs.delete(setId);
    }
    if (!this.bank.loadMaterialized(setId)) {
      this.activities.delete(setId);
      return null;
    }
    const freshDoc = this.getOrLoad(setId);
    return Y.encodeStateAsUpdate(freshDoc);
  }

  releaseIfUnused(setId: string, activeCount: number): void {
    if (activeCount > 0) return;
    const entry = this.docs.get(setId);
    if (!entry) return;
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
    if (entry.timer) clearTimeout(entry.timer);
    entry.doc.destroy();
    this.docs.delete(setId);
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
        if (prev.kind === 'edit' && prev.accountId === event.accountId && prev.anchorId === event.anchorId) {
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
