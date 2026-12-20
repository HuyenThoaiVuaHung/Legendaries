/**
 * Credentials → server-side sessions, and bearer token → identity.
 *
 * Tokens are opaque (see SessionStore); nothing is decoded from them. A
 * session is either a room identity (roomId/role/seat, optionally entered by
 * a host account) or a bare account session used for host-only endpoints.
 *
 * The default room keeps the old verify-identity semantics: an unknown or
 * missing secret is never an error — it resolves to a Viewer identity.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { ServerConfig } from '../config';
import { Role, TokenPayload } from '../contracts/api';
import { SessionRecord, SessionStore } from './session.store';

/** A verified room identity, plus the session it came from. */
export interface RoomIdentity extends TokenPayload {
  sessionId: string;
  /** Set when a host entered the room from their account. */
  accountId?: string;
}

export interface AccountIdentity {
  sessionId: string;
  accountId: string;
}

const DEFAULT_BANK_MEDIA_TICKET_TTL_MS = 30 * 60 * 1000;
const BANK_MEDIA_TICKET_BUCKET_MS = 10 * 60 * 1000;

export class AuthService {
  private readonly mediaTicketSecret = randomBytes(32);

  constructor(
    private readonly config: ServerConfig,
    readonly sessions: SessionStore,
  ) {}

  /**
   * Default-room secret → identity. Player secrets map to Role.Player with
   * their 0-based player index; anything unknown is Viewer.
   */
  resolveRole(secret?: string): TokenPayload {
    if (secret !== undefined) {
      const playerIndex = this.config.playerSecrets.indexOf(secret);
      if (playerIndex !== -1) return { roleId: Role.Player, index: playerIndex };
      if (secret === this.config.adminSecret) return { roleId: Role.Admin };
      if (secret === this.config.mcSecret) return { roleId: Role.Mc };
    }
    return { roleId: Role.Viewer };
  }

  /** Start a room session; returns its bearer token. */
  issueToken(payload: TokenPayload & { accountId?: string; linkId?: string }): string {
    const session: Omit<SessionRecord, 'createdAt' | 'lastSeenAt'> = { roleId: payload.roleId };
    if (payload.index !== undefined) session.index = payload.index;
    if (payload.roomId !== undefined) session.roomId = payload.roomId;
    if (payload.accountId !== undefined) session.accountId = payload.accountId;
    if (payload.linkId !== undefined) session.linkId = payload.linkId;
    return this.sessions.create(session);
  }

  /** Start a bare host-account session; returns its bearer token. */
  issueAccountToken(accountId: string): string {
    return this.sessions.create({ accountId });
  }

  /** The room identity behind a token; null for unknown/expired/account-only. */
  verifyToken(token?: string): RoomIdentity | null {
    const session = this.sessions.get(token);
    if (!session || session.record.roleId === undefined) return null;
    const { roleId, index, roomId, accountId } = session.record;
    const identity: RoomIdentity = { roleId, sessionId: session.id };
    if (index !== undefined) identity.index = index;
    if (roomId !== undefined) identity.roomId = roomId;
    if (accountId !== undefined) identity.accountId = accountId;
    return identity;
  }

  /** The host account behind a bare account token; null otherwise. */
  verifyAccount(token?: string): AccountIdentity | null {
    const session = this.sessions.get(token);
    if (!session || session.record.accountId === undefined || session.record.roleId !== undefined) {
      return null;
    }
    return { sessionId: session.id, accountId: session.record.accountId };
  }

  /** Sign a short-lived HMAC-SHA256 ticket scoped to one account session and bank set. */
  signBankMediaTicket(
    accountId: string,
    sessionId: string,
    setId: string,
    ttlMs = DEFAULT_BANK_MEDIA_TICKET_TTL_MS,
  ): string {
    const now = Date.now();
    const e =
      ttlMs >= BANK_MEDIA_TICKET_BUCKET_MS
        ? Math.ceil((now + ttlMs) / BANK_MEDIA_TICKET_BUCKET_MS) * BANK_MEDIA_TICKET_BUCKET_MS
        : now + ttlMs;
    const payload = Buffer.from(
      JSON.stringify({ a: accountId, s: sessionId, b: setId, e }),
      'utf8',
    ).toString('base64url');
    const sig = createHmac('sha256', this.mediaTicketSecret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  /** Verify a bank media ticket for `expectedSetId`, ensuring expiry and live session. */
  verifyBankMediaTicket(
    ticket: string,
    expectedSetId: string,
  ): { accountId: string; sessionId: string } | null {
    if (typeof ticket !== 'string' || ticket.length === 0 || ticket.length > 1024) return null;
    const dot = ticket.indexOf('.');
    if (dot <= 0 || dot === ticket.length - 1 || ticket.indexOf('.', dot + 1) !== -1) return null;
    const payloadB64 = ticket.slice(0, dot);
    const sigB64 = ticket.slice(dot + 1);
    const expected = createHmac('sha256', this.mediaTicketSecret).update(payloadB64).digest();
    const given = Buffer.from(sigB64, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec['a'] !== 'string' || !rec['a'] ||
      typeof rec['s'] !== 'string' || !rec['s'] ||
      typeof rec['b'] !== 'string' || rec['b'] !== expectedSetId ||
      typeof rec['e'] !== 'number' || !Number.isFinite(rec['e']) || rec['e'] <= Date.now()
    ) {
      return null;
    }
    if (!this.sessions.isAlive(rec['s'])) return null;
    return { accountId: rec['a'], sessionId: rec['s'] };
  }

  /** Sign a short-lived HMAC-SHA256 ticket scoped to a live room session (staff media access). */
  signRoomMediaTicket(
    roomId: string,
    sessionId: string,
    roleId: Role,
    ttlMs = DEFAULT_BANK_MEDIA_TICKET_TTL_MS,
  ): string {
    const payload = Buffer.from(
      JSON.stringify({ r: roomId, s: sessionId, rl: roleId, e: Date.now() + ttlMs }),
      'utf8',
    ).toString('base64url');
    const sig = createHmac('sha256', this.mediaTicketSecret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  /** Verify a room media ticket for `expectedRoomId`, ensuring expiry and live session. */
  verifyRoomMediaTicket(
    ticket: string,
    expectedRoomId: string,
  ): { roomId: string; sessionId: string; roleId: Role } | null {
    if (typeof ticket !== 'string' || ticket.length === 0 || ticket.length > 1024) return null;
    const dot = ticket.indexOf('.');
    if (dot <= 0 || dot === ticket.length - 1 || ticket.indexOf('.', dot + 1) !== -1) return null;
    const payloadB64 = ticket.slice(0, dot);
    const sigB64 = ticket.slice(dot + 1);
    const expected = createHmac('sha256', this.mediaTicketSecret).update(payloadB64).digest();
    const given = Buffer.from(sigB64, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec['r'] !== 'string' || rec['r'] !== expectedRoomId ||
      typeof rec['s'] !== 'string' || !rec['s'] ||
      typeof rec['rl'] !== 'number' || !Number.isInteger(rec['rl']) ||
      typeof rec['e'] !== 'number' || !Number.isFinite(rec['e']) || rec['e'] <= Date.now()
    ) {
      return null;
    }
    if (!this.sessions.isAlive(rec['s'])) return null;
    return { roomId: rec['r'], sessionId: rec['s'], roleId: rec['rl'] as Role };
  }
}
