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

  const presence = (id: string, excludeSocketId?: string): void => {
    const peers: BankPresence[] = [...ns.sockets.values()]
      .filter((s) => s.id !== excludeSocketId && s.data.setId === id && s.connected && s.data.presence)
      .map((s) => s.data.presence as BankPresence);
    ns.to(id).emit('presence', peers);
  };

  bank.beforeRead = (id) => hub.flush(id);
  bank.onDocReset = (id) => {
    const state = hub.reset(id);
    if (state) ns.to(id).emit('yjs:reset', state);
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
      if (typeof token !== 'string' || typeof id !== 'string' || typeof tabId !== 'string' || !/^[0-9a-f-]{36}$/i.test(tabId)) {
        throw new Error('Sign in to collaborate');
      }
      const identity = deps.auth.verifyAccount(token);
      if (!identity) throw new Error('Sign in to collaborate');
      const account = deps.accounts.get(identity.accountId);
      if (!account) throw new Error('Account not found');
      const access = bank.access(id, account.id);
      if ((counts.get(account.id) ?? 0) >= 10) throw new Error('Too many editing tabs');
      socket.data.sessionId = identity.sessionId;
      socket.data.accountId = account.id;
      socket.data.username = account.username;
      socket.data.access = access;
      socket.data.colorIndex = collabColorIndex(account.id);
      socket.data.setId = id;
      socket.data.tabId = tabId;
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

    if ((counts.get(accountId) ?? 0) >= 10) { socket.disconnect(true); return; }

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
      route: 'general',
      lastActiveAt: Date.now(),
    };
    socket.data.presence = initialPresence;

    void socket.join(id);

    if (!alreadyInRoom) {
      const joinEvent: BankActivityEvent = {
        id: randomUUID(),
        kind: 'join',
        summary: 'đã tham gia',
        route: 'general',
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
    socket.emit('yjs:sync-step1', Y.encodeStateVector(doc));

    socket.on('yjs:sync-step1', (rawSv: unknown) => {
      const sv = toUint8Array(rawSv);
      if (!sv || sv.byteLength > MAX_STATE_VECTOR_BYTES) return;
      try {
        const liveDoc = hub.getOrLoad(id);
        socket.emit('yjs:sync-step2', Y.encodeStateAsUpdate(liveDoc, sv));
      } catch (error) {
        socket.emit('yjs:error', error instanceof Error ? error.message : 'Sync failed');
      }
    });

    socket.on('yjs:update', (rawUpdate: unknown, ack?: unknown) => {
      const reply = typeof ack === 'function' ? (ack as (res: { ok: boolean; error?: string }) => void) : undefined;
      const bytes = toUint8Array(rawUpdate);
      if (!bytes) {
        reply?.({ ok: false, error: 'Invalid update payload' });
        socket.emit('yjs:error', 'Invalid update payload');
        return;
      }
      const res = hub.applyClientUpdate(id, accountId, bytes);
      if (res.ok) {
        socket.to(id).emit('yjs:update', bytes);
        reply?.({ ok: true });
      } else {
        reply?.({ ok: false, error: res.error });
        socket.emit('yjs:error', res.error);
      }
    });

    socket.on('presence:update', (raw: unknown) => {
      const state = sanitizePresenceState(raw);
      if (!state) return;
      const next: BankPresence = {
        ...state,
        accountId,
        username,
        access: socket.data.access as BankAccess,
        tabId,
        colorIndex,
        lastActiveAt: Date.now(),
      };
      socket.data.presence = next;
      presence(id);
    });

    socket.on('activity:push', (raw: unknown) => {
      try {
        bank.access(id, accountId, true);
      } catch {
        return;
      }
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
      const count = (counts.get(accountId) ?? 1) - 1;
      if (count) counts.set(accountId, count); else counts.delete(accountId);
      presence(id, socket.id);
      const remainingInRoom = [...ns.sockets.values()].filter(
        (s) => s.id !== socket.id && s.connected && s.data.setId === id,
      ).length;
      hub.releaseIfUnused(id, remainingInRoom);
    });
  });
}
