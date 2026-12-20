import { randomUUID } from 'crypto';
import * as Y from 'yjs';
import {
  BankAccess,
  BankActivityEvent,
  BankActivityInput,
  BankActivityKind,
  BankPresence,
  BankPresenceState,
  BankTextSelection,
  BankYjsUpdateAck,
  COLLAB_SECTIONS,
  CollabSection,
  collabColorIndex,
} from '../contracts/bank';
import { BankDocHub } from '../services/bank-doc.hub';
import { QuestionBankStore } from '../services/question-bank.store';
import type { ApiDeps } from '../http';

const VALID_SECTIONS = new Set<string>(COLLAB_SECTIONS);
const VALID_ACTIVITY_KINDS = new Set<string>(['join', 'edit', 'add', 'delete', 'reorder', 'media', 'settings', 'replace']);
const MAX_STATE_VECTOR_BYTES = 64 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRESENCE_COALESCE_MS = 50;
const TYPING_EXPIRY_MS = 3000;
const TYPING_SWEEP_MS = 1500;

function createRateLimiter(maxEvents: number, windowMs: number): () => boolean {
  const timestamps: number[] = [];
  return () => {
    const now = Date.now();
    while (timestamps.length > 0 && now - timestamps[0] >= windowMs) {
      timestamps.shift();
    }
    if (timestamps.length >= maxEvents) return false;
    timestamps.push(now);
    return true;
  };
}

function parseSyncStep1(raw: unknown): { epoch?: number; sv: Uint8Array } | null {
  const direct = toUint8Array(raw);
  if (direct) return { sv: direct };
  if (isRecord(raw)) {
    const sv = toUint8Array(raw['sv']);
    if (!sv) return null;
    const epoch = typeof raw['epoch'] === 'number' && Number.isFinite(raw['epoch']) ? raw['epoch'] : undefined;
    return epoch !== undefined ? { epoch, sv } : { sv };
  }
  return null;
}

function parseUpdatePayload(raw: unknown): { epoch?: number; update: Uint8Array } | null {
  const direct = toUint8Array(raw);
  if (direct) return { update: direct };
  if (isRecord(raw)) {
    const update = toUint8Array(raw['update']);
    if (!update) return null;
    const epoch = typeof raw['epoch'] === 'number' && Number.isFinite(raw['epoch']) ? raw['epoch'] : undefined;
    return epoch !== undefined ? { epoch, update } : { update };
  }
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function optionalString(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : undefined;
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
}

function sanitizePresenceState(raw: unknown): BankPresenceState | null {
  if (!isRecord(raw)) return null;
  const route = raw['route'];
  if (typeof route !== 'string' || !VALID_SECTIONS.has(route)) return null;

  const state: BankPresenceState = { route: route as CollabSection };
  const subTab = optionalString(raw['subTab'], 64);
  if (subTab !== undefined) state.subTab = subTab;
  const anchorId = optionalString(raw['anchorId'], 64);
  if (anchorId !== undefined) state.anchorId = anchorId;
  const field = optionalString(raw['field'], 64);
  if (field !== undefined) state.field = field;
  if (typeof raw['typing'] === 'boolean') state.typing = raw['typing'];
  const following = optionalString(raw['following'], 64);
  if (following !== undefined && UUID_PATTERN.test(following)) state.following = following;

  if (isRecord(raw['selection'])) {
    const anchor = raw['selection']['anchor'];
    const head = raw['selection']['head'];
    if (typeof anchor === 'string' && anchor.length <= 256 && typeof head === 'string' && head.length <= 256) {
      const selection: BankTextSelection = { anchor, head };
      state.selection = selection;
    }
  }
  return state;
}

function sanitizeActivityInput(raw: unknown): BankActivityInput | null {
  if (!isRecord(raw)) return null;
  const kind = raw['kind'];
  const route = raw['route'];
  if (typeof kind !== 'string' || !VALID_ACTIVITY_KINDS.has(kind)) return null;
  if (typeof route !== 'string' || !VALID_SECTIONS.has(route)) return null;
  if (typeof raw['summary'] !== 'string') return null;
  const summary = raw['summary'].trim().slice(0, 200);
  if (!summary) return null;

  const input: BankActivityInput = {
    kind: kind as BankActivityKind,
    summary,
    route: route as CollabSection,
  };
  const subTab = optionalString(raw['subTab'], 64);
  if (subTab !== undefined) input.subTab = subTab;
  const anchorId = optionalString(raw['anchorId'], 64);
  if (anchorId !== undefined) input.anchorId = anchorId;
  return input;
}

/** A separate account-authenticated namespace; game sockets never receive authoring data. */
export function registerBankSockets(deps: ApiDeps, bank: QuestionBankStore, hub: BankDocHub): void {
  const ns = deps.io.of('/bank');
  const counts = new Map<string, number>();
  const presenceTimers = new Map<string, NodeJS.Timeout>();

  const presence = (id: string, excludeSocketId?: string): void => {
    const existingTimer = presenceTimers.get(id);
    if (existingTimer) {
      clearTimeout(existingTimer);
      presenceTimers.delete(id);
    }
    const now = Date.now();
    const peers: BankPresence[] = [...ns.sockets.values()]
      .filter((s) => s.id !== excludeSocketId && s.data.setId === id && s.connected && s.data.presence)
      .map((s) => {
        const p = s.data.presence as BankPresence;
        if (p.typing && now - p.lastActiveAt > TYPING_EXPIRY_MS) {
          p.typing = false;
        }
        return p;
      });
    ns.to(id).emit('presence', peers);
  };

  const schedulePresence = (id: string): void => {
    if (presenceTimers.has(id)) return;
    const timer = setTimeout(() => {
      presenceTimers.delete(id);
      presence(id);
    }, PRESENCE_COALESCE_MS);
    timer.unref();
    presenceTimers.set(id, timer);
  };

  const typingSweep = setInterval(() => {
    const now = Date.now();
    const expiredRooms = new Set<string>();
    for (const socket of ns.sockets.values()) {
      const p = socket.data.presence as BankPresence | undefined;
      if (socket.connected && p?.typing && now - p.lastActiveAt > TYPING_EXPIRY_MS) {
        p.typing = false;
        if (typeof socket.data.setId === 'string') expiredRooms.add(socket.data.setId);
      }
    }
    for (const roomId of expiredRooms) schedulePresence(roomId);
  }, TYPING_SWEEP_MS);
  typingSweep.unref();

  hub.onFlushError = (id, err) => {
    ns.to(id).emit('yjs:error', err instanceof Error ? err.message : 'Lỗi lưu dữ liệu máy chủ.');
  };

  bank.beforeRead = (id) => hub.flush(id);
  bank.onDocReset = (id) => {
    const reset = hub.reset(id);
    if (reset) ns.to(id).emit('yjs:reset', reset);
  };

  deps.auth.sessions.onRevoke((revoked) => {
    for (const socket of ns.sockets.values()) {
      const sessionId = socket.data.sessionId;
      if (typeof sessionId === 'string' && revoked.has(sessionId)) {
        socket.emit('access-revoked');
        socket.disconnect(true);
      }
    }
  });

  bank.onChange = (id) => {
    let presenceChanged = false;
    for (const socket of ns.sockets.values()) {
      if (socket.data.setId !== id) continue;
      try {
        const nextAccess = bank.access(id, String(socket.data.accountId));
        if (socket.data.access !== nextAccess) {
          socket.data.access = nextAccess;
          if (socket.data.presence) (socket.data.presence as BankPresence).access = nextAccess;
          presenceChanged = true;
        }
      } catch {
        socket.emit('access-revoked');
        socket.disconnect(true);
      }
    }
    if (presenceChanged) presence(id);
    ns.to(id).emit('changed');
  };

  ns.use((socket, next) => {
    try {
      const token: unknown = socket.handshake.auth?.token;
      const id: unknown = socket.handshake.auth?.setId;
      const tabId: unknown = socket.handshake.auth?.tabId;
      if (typeof token !== 'string' || typeof id !== 'string' || typeof tabId !== 'string' || !UUID_PATTERN.test(tabId)) {
        throw new Error('Sign in to collaborate');
      }
      const identity = deps.auth.verifyAccount(token);
      if (!identity) throw new Error('Sign in to collaborate');
      const account = deps.accounts.get(identity.accountId);
      if (!account) throw new Error('Account not found');
      const access = bank.access(id, account.id);
      const hasSameTab = [...ns.sockets.values()].some(
        (s) => s.connected && s.data.setId === id && s.data.accountId === account.id && s.data.tabId === tabId,
      );
      if (!hasSameTab && (counts.get(account.id) ?? 0) >= 10) throw new Error('Too many editing tabs');
      socket.data.sessionId = identity.sessionId;
      socket.data.accountId = account.id;
      socket.data.username = account.username;
      socket.data.access = access;
      socket.data.colorIndex = collabColorIndex(account.id);
      socket.data.setId = id;
      socket.data.tabId = tabId;
      const rawRoute: unknown = socket.handshake.auth?.route;
      socket.data.initialRoute =
        typeof rawRoute === 'string' && VALID_SECTIONS.has(rawRoute)
          ? (rawRoute as CollabSection)
          : 'general';
      next();
    } catch (error) { next(error instanceof Error ? error : new Error('Cannot join set')); }
  });

  ns.on('connection', (socket) => {
    const accountId = String(socket.data.accountId);
    const username = String(socket.data.username);
    const sessionId = String(socket.data.sessionId);
    const id = String(socket.data.setId);
    const tabId = String(socket.data.tabId);
    const colorIndex = Number(socket.data.colorIndex);
    const access = socket.data.access as BankAccess;
    const initialRoute = (socket.data.initialRoute as CollabSection | undefined) ?? 'general';

    // Evict any stale/duplicate socket for the exact same (setId, accountId, tabId)
    let evictedDuplicate = false;
    for (const existing of [...ns.sockets.values()]) {
      if (
        existing.id !== socket.id &&
        existing.data.setId === id &&
        existing.data.accountId === accountId &&
        existing.data.tabId === tabId
      ) {
        evictedDuplicate = true;
        existing.disconnect(true);
      }
    }

    if (!evictedDuplicate && (counts.get(accountId) ?? 0) >= 10) { socket.disconnect(true); return; }

    let doc: Y.Doc;
    try {
      doc = hub.getOrLoad(id);
    } catch {
      socket.emit('access-revoked');
      socket.disconnect(true);
      return;
    }

    counts.set(accountId, (counts.get(accountId) ?? 0) + 1);

    const alreadyInRoom = [...ns.sockets.values()].some(
      (s) => s.id !== socket.id && s.connected && s.data.setId === id && s.data.accountId === accountId,
    );

    const initialPresence: BankPresence = {
      accountId,
      username,
      access,
      tabId,
      colorIndex,
      route: initialRoute,
      lastActiveAt: Date.now(),
    };
    socket.data.presence = initialPresence;

    void socket.join(id);

    if (!alreadyInRoom) {
      const joinEvent: BankActivityEvent = {
        id: randomUUID(),
        kind: 'join',
        summary: 'đã tham gia',
        route: initialRoute,
        accountId,
        username,
        colorIndex,
        ts: Date.now(),
      };
      if (hub.addActivity(id, joinEvent)) {
        socket.to(id).emit('activity:event', joinEvent);
      }
    }

    presence(id);
    socket.emit('activity:init', hub.getActivities(id));
    socket.emit('changed');
    socket.emit('yjs:sync-step1', { epoch: hub.getEpoch(id), sv: Y.encodeStateVector(doc) });

    const allowSyncStep1 = createRateLimiter(2, 1000);
    const allowActivity = createRateLimiter(5, 1000);

    const handleClientUpdate = (rawUpdate: unknown, ack?: unknown): void => {
      const reply = typeof ack === 'function' ? (ack as (res: BankYjsUpdateAck) => void) : undefined;
      const parsed = parseUpdatePayload(rawUpdate);
      if (!parsed) {
        reply?.({ ok: false, error: 'Invalid update payload', code: 'invalid' });
        socket.emit('yjs:error', 'Invalid update payload');
        return;
      }
      const res = hub.applyClientUpdate(id, accountId, parsed.update, parsed.epoch);
      if (res.ok) {
        deps.auth.sessions.touch(sessionId);
        socket.to(id).emit('yjs:update', parsed.update);
        reply?.({ ok: true, epoch: res.epoch });
      } else {
        reply?.(res);
        socket.emit('yjs:error', res.error);
      }
    };

    socket.on('yjs:sync-step1', (rawPayload: unknown) => {
      if (!allowSyncStep1()) return;
      const parsed = parseSyncStep1(rawPayload);
      if (!parsed || parsed.sv.byteLength > MAX_STATE_VECTOR_BYTES) return;
      try {
        const liveDoc = hub.getOrLoad(id);
        socket.emit('yjs:sync-step2', {
          epoch: hub.getEpoch(id),
          update: Y.encodeStateAsUpdate(liveDoc, parsed.sv),
        });
      } catch (error) {
        socket.emit('yjs:error', error instanceof Error ? error.message : 'Sync failed');
      }
    });

    socket.on('yjs:sync-step2', handleClientUpdate);
    socket.on('yjs:update', handleClientUpdate);

    let pendingPresence: BankPresence | null = null;
    let presenceFlushTimer: NodeJS.Timeout | null = null;
    const applyPresence = (next: BankPresence): void => {
      socket.data.presence = next;
      schedulePresence(id);
    };

    socket.on('presence:update', (raw: unknown) => {
      const state = sanitizePresenceState(raw);
      if (!state) return;
      deps.auth.sessions.touch(sessionId);
      const next: BankPresence = {
        ...state,
        accountId,
        username,
        access: socket.data.access as BankAccess,
        tabId,
        colorIndex,
        lastActiveAt: Date.now(),
      };
      if (!presenceFlushTimer) {
        applyPresence(next);
        presenceFlushTimer = setTimeout(() => {
          presenceFlushTimer = null;
          if (pendingPresence && socket.connected) {
            const latest = pendingPresence;
            pendingPresence = null;
            applyPresence(latest);
          }
        }, PRESENCE_COALESCE_MS);
        presenceFlushTimer.unref();
      } else {
        pendingPresence = next;
      }
    });

    socket.on('activity:push', (raw: unknown) => {
      if (!allowActivity()) return;
      try {
        bank.access(id, accountId, true);
      } catch {
        return;
      }
      deps.auth.sessions.touch(sessionId);
      const input = sanitizeActivityInput(raw);
      if (!input) return;
      const event: BankActivityEvent = {
        ...input,
        id: randomUUID(),
        accountId,
        username,
        colorIndex,
        ts: Date.now(),
      };
      if (hub.addActivity(id, event)) {
        ns.to(id).emit('activity:event', event);
      }
    });

    const check = setInterval(() => {
      try {
        if (!deps.auth.sessions.isAlive(sessionId)) throw new Error('Session expired');
        const currentAccess = bank.access(id, accountId);
        if (socket.data.access !== currentAccess) {
          socket.data.access = currentAccess;
          if (socket.data.presence) (socket.data.presence as BankPresence).access = currentAccess;
          presence(id);
        }
      } catch { socket.emit('access-revoked'); socket.disconnect(true); }
    }, 10000);
    check.unref();

    socket.once('disconnect', () => {
      clearInterval(check);
      if (presenceFlushTimer) {
        clearTimeout(presenceFlushTimer);
        presenceFlushTimer = null;
      }
      pendingPresence = null;
      const count = (counts.get(accountId) ?? 1) - 1;
      if (count > 0) counts.set(accountId, count); else counts.delete(accountId);
      const remainingInRoom = [...ns.sockets.values()].filter(
        (s) => s.id !== socket.id && s.connected && s.data.setId === id,
      ).length;
      if (remainingInRoom > 0) {
        presence(id, socket.id);
      } else {
        const roomTimer = presenceTimers.get(id);
        if (roomTimer) {
          clearTimeout(roomTimer);
          presenceTimers.delete(id);
        }
      }
      hub.releaseIfUnused(id, remainingInRoom);
    });
  });
}
