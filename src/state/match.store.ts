import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import {
  MatchState,
  RoundDataMap,
  RoundKind,
  ROUND_KINDS,
} from '../contracts/game';
import { LogFn, LogLevel } from '../logger';
import {
  defaultMatchState,
  defaultRoundData,
  normalizeMatchState,
  normalizeRoundData,
} from './legacy.adapter';

/**
 * Typed accessor for one round's data. Handed out by MatchStore; the only
 * generic abstraction in the server (see PLAN: design rules).
 */
export interface RoundStore<K extends RoundKind> {
  get(): RoundDataMap[K];
  /** Mutate-and-persist: `update(d => { d.showResults = true; })`. */
  update(mutate: (data: RoundDataMap[K]) => void): RoundDataMap[K];
  set(data: RoundDataMap[K]): RoundDataMap[K];
}

/**
 * Single source of truth for persisted match data. Loads everything once,
 * serves reads from memory, and writes JSON through on every mutation —
 * replacing the old readFileSync-per-event pattern. Legacy-shaped files are
 * migrated to the canonical contracts on load via legacy.adapter.
 */
const SAVE_DEBOUNCE_MS = 250;
const SAVE_MAX_WAIT_MS = 1000;

interface PendingSave {
  timer: NodeJS.Timeout | null;
  maxTimer: NodeJS.Timeout | null;
  path: string;
  read: () => unknown;
}

export class MatchStore {
  private match: MatchState;
  private readonly rounds: { [K in RoundKind]: RoundDataMap[K] };
  private readonly pendingSaves = new Map<string, PendingSave>();

  constructor(
    private readonly matchFilePath: string,
    private readonly log: LogFn,
    /**
     * Fixed round-file location for room-owned stores. When set, the persisted
     * `roundFiles` paths are ignored, so a room can never read or write
     * another room's data. Omitted for the default room (legacy layout).
     */
    private readonly roundFileOf?: (kind: RoundKind) => string,
  ) {
    this.match = this.loadMatchFile();
    this.rounds = Object.fromEntries(
      ROUND_KINDS.map((kind) => [kind, this.loadRoundFile(kind)]),
    ) as { [K in RoundKind]: RoundDataMap[K] };
  }

  // ------------------------------------------------------------ match state

  getMatch(): MatchState {
    return this.match;
  }

  updateMatch(mutate: (match: MatchState) => void): MatchState {
    mutate(this.match);
    this.persistMatch();
    return this.match;
  }

  setMatch(match: MatchState): MatchState {
    this.match = match;
    this.saveNow('match');
    for (const kind of ROUND_KINDS) this.reloadRound(kind);
    return this.match;
  }

  /** Flush all pending debounced writes to disk immediately. */
  flush(): void {
    for (const key of [...this.pendingSaves.keys()]) {
      this.flushKey(key);
    }
  }

  /** Write match and all round files atomically right now. */
  saveNow(target?: 'match' | RoundKind): void {
    if (target === 'match' || target === undefined) {
      this.clearKey('match');
      this.writeJson(this.matchFilePath, this.match);
    }
    const kinds = target === undefined ? ROUND_KINDS : target === 'match' ? [] : [target];
    for (const kind of kinds) {
      this.clearKey(kind);
      this.writeJson(this.roundPath(kind), this.rounds[kind]);
    }
  }

  private reloadRound<K extends RoundKind>(kind: K): void {
    this.rounds[kind] = this.loadRoundFile(kind);
  }

  // ------------------------------------------------------------- round data

  round<K extends RoundKind>(kind: K): RoundStore<K> {
    return {
      get: () => this.rounds[kind],
      update: (mutate) => {
        mutate(this.rounds[kind]);
        this.persistRound(kind);
        return this.rounds[kind];
      },
      set: (data) => {
        this.rounds[kind] = data;
        this.persistRound(kind);
        return this.rounds[kind];
      },
    };
  }

  // ------------------------------------------------------------ persistence

  private loadMatchFile(): MatchState {
    if (!existsSync(this.matchFilePath)) {
      this.log(`No match file at ${this.matchFilePath}; creating a fresh one.`, LogLevel.Warn);
      const fresh = defaultMatchState();
      this.writeJson(this.matchFilePath, fresh);
      return fresh;
    }
    const raw = JSON.parse(readFileSync(this.matchFilePath, 'utf8'));
    const { state, migrated } = normalizeMatchState(raw);
    if (migrated) {
      this.log(`Migrated legacy match file ${this.matchFilePath} to canonical format.`);
      this.writeJson(this.matchFilePath, state);
    }
    return state;
  }

  private roundPath(kind: RoundKind): string {
    return this.roundFileOf?.(kind) ?? this.match.roundFiles[kind];
  }

  private loadRoundFile<K extends RoundKind>(kind: K): RoundDataMap[K] {
    const path = this.roundPath(kind);
    if (!existsSync(path)) {
      this.log(`No ${kind} round file at ${path}; creating defaults.`, LogLevel.Warn);
      const fresh = defaultRoundData(kind);
      this.writeJson(path, fresh);
      return fresh;
    }
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const { data, migrated } = normalizeRoundData(kind, raw);
    if (migrated) {
      this.log(`Migrated legacy ${kind} round file ${path} to canonical format.`);
      this.writeJson(path, data);
    }
    return data;
  }

  private persistMatch(): void {
    this.scheduleSave('match', this.matchFilePath, () => this.match);
  }

  private persistRound(kind: RoundKind): void {
    this.scheduleSave(kind, this.roundPath(kind), () => this.rounds[kind]);
  }

  private scheduleSave(key: string, path: string, read: () => unknown): void {
    let entry = this.pendingSaves.get(key);
    if (!entry) {
      entry = { timer: null, maxTimer: null, path, read };
      this.pendingSaves.set(key, entry);
    } else {
      entry.path = path;
      entry.read = read;
    }
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      this.flushKey(key);
    }, SAVE_DEBOUNCE_MS);
    entry.timer.unref();
    if (!entry.maxTimer) {
      entry.maxTimer = setTimeout(() => {
        this.flushKey(key);
      }, SAVE_MAX_WAIT_MS);
      entry.maxTimer.unref();
    }
  }

  private clearKey(key: string): void {
    const entry = this.pendingSaves.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.maxTimer) clearTimeout(entry.maxTimer);
    this.pendingSaves.delete(key);
  }

  private flushKey(key: string): void {
    const entry = this.pendingSaves.get(key);
    if (!entry) return;
    this.clearKey(key);
    try {
      this.writeJson(entry.path, entry.read());
    } catch (err) {
      this.log(`Failed to persist ${key} to ${entry.path}: ${String(err)}`, LogLevel.Error);
    }
  }

  private writeJson(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2));
    renameSync(tmp, path);
  }
}
