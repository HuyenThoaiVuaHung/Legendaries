/**
 * Room lifecycle and room administration (hosted mode only).
 *
 * POST   /api/rooms                  — a logged-in host creates a room
 *                                      (rate-limited per IP, capped per
 *                                      account and per server).
 * POST   /api/rooms/:id/enter        — the owning host gets an admin session.
 * POST   /api/rooms/join             — code [+ secret [+ username]] → session.
 *                                      No secret: spectator. Player secret
 *                                      + username: claims a free seat; a held
 *                                      seat is reclaimable only by the session
 *                                      that holds it. A wrong secret is a 401
 *                                      (counted by the join limiter).
 * DELETE /api/rooms/current          — an admin closes the room.
 * POST   /api/rooms/current/secrets  — rotate one role's secret; that role's
 *                                      sessions are revoked (except the caller).
 * DELETE /api/rooms/current/seats/:i — free a seat; its player is logged out.
 * POST   /api/rooms/current/transfer — the owner hands the room to another host.
 * POST   /api/rooms/current/save-to-bank — the owner saves the current match.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { Request, Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  API_PATHS,
  ApiError,
  CreateRoomResponse,
  CreateRoomLinkRequest,
  RoomLink,
  JoinRoomRequest,
  RoomSettingsRequest,
  JoinRoomResponse,
  Role,
  RoomInfo,
  RotateSecretRequest,
  RotateSecretRole,
  SyncFromBankResponse,
  TokenPayload,
  TransferRoomRequest,
} from '../contracts/api';
import { ROUND_KINDS } from '../contracts/game';
import { applyRuleOverrides, PLAYER_COUNT, rulesForMatchVersion } from '../game.rules';
import { Room } from '../rooms/room';
import { DEFAULT_ROOM_ID } from '../rooms/room.registry';
import { BankError, QuestionBankStore } from '../services/question-bank.store';
import { QuotaError, UnsupportedMediaError } from '../services/legion-file.service';
import { emitRoundUpdate } from '../services/round-view';
import { publicConfig } from './config.routes';
import { bankError } from './bank.routes';
import { AccountStore } from '../services/account.store';
import { AuthedRequest, accountOf, identityOf, param, requireAccount, requireAuth, roomOf } from './middleware';
import type { ApiDeps } from './index';

const MS_PER_SECOND = 1000;
const ROOM_NAME_MAX_LENGTH = 80;
const MATCH_UPDATE_EVENT = 'update-match-data';

function parseRoomName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length >= 1 && trimmed.length <= ROOM_NAME_MAX_LENGTH ? trimmed : null;
}
const ROTATABLE_ROLES: readonly RotateSecretRole[] = ['admin', 'mc', 'player', 'spectator'];
const ROLE_OF_SECRET: Readonly<Record<RotateSecretRole, Role>> = {
  admin: Role.Admin,
  mc: Role.Mc,
  player: Role.Player,
  spectator: Role.Viewer,
};
/** Same shapes the registry generates (see room.registry.ts). */
const TYPEABLE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SECRET_LENGTH: Readonly<Record<'mc' | 'player' | 'spectator', number>> = { mc: 8, player: 6, spectator: 8 };
const ADMIN_SECRET_BYTES = 12;

/** Constant-time string equality (hashing first equalizes the lengths). */
function secretMatches(given: string, expected: string): boolean {
  const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

function newSecret(role: RotateSecretRole): string {
  if (role === 'admin') return randomBytes(ADMIN_SECRET_BYTES).toString('base64url');
  let out = '';
  for (let i = 0; i < SECRET_LENGTH[role]; i++) {
    out += TYPEABLE_ALPHABET[randomInt(TYPEABLE_ALPHABET.length)];
  }
  return out;
}

function fail(res: Response, status: number, message: string): void {
  const error: ApiError = { error: message };
  res.status(status).json(error);
}

/** Created rooms only: the default room has no meta, secrets, or seats. */
function createdRoomOf(req: Request, res: Response): (Room & { meta: NonNullable<Room['meta']> }) | null {
  const room = roomOf(req);
  if (room.id === DEFAULT_ROOM_ID || !room.meta) {
    fail(res, 400, 'Not available for the default room');
    return null;
  }
  return room as Room & { meta: NonNullable<Room['meta']> };
}

export function createRoomRoutes(deps: ApiDeps, accounts: AccountStore, bank: QuestionBankStore): Router {
  const { rooms, auth, config, log } = deps;
  const router = Router();
  const adminOnly = requireAuth(auth, Role.Admin);
  const hostOnly = requireAccount(auth);

  const limiter = (limit: number, windowSeconds: number, message: string) =>
    rateLimit({
      windowMs: windowSeconds * MS_PER_SECOND,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: message },
    });
  const createLimiter = limiter(
    config.roomCreateRateLimit,
    config.roomCreateRateWindowSeconds,
    'Too many rooms created, try again later',
  );
  const joinLimiter = limiter(
    config.roomJoinRateLimit,
    config.roomJoinRateWindowSeconds,
    'Too many join attempts, try again later',
  );

  router.post(API_PATHS.rooms, hostOnly, createLimiter, async (req, res) => {
    const { accountId } = accountOf(req);
    if (rooms.ownedBy(accountId).length >= config.maxRoomsPerAccount) {
      fail(res, 409, `A host may own at most ${config.maxRoomsPerAccount} rooms`);
      return;
    }
    const room = rooms.create(accountId);
    if (!room?.meta) {
      fail(res, 503, 'Server is at its room limit');
      return;
    }
    const bankItemId = req.body?.bankItemId;
    if (bankItemId !== undefined) {
      try {
        if (typeof bankItemId !== 'string') throw new BankError(400, 'Invalid question set');
        bank.access(bankItemId, accountId, true);
        const maxMediaBytes = room.quotaRemaining(config.roomMediaQuotaBytes);
        const files = bank.files(bankItemId, accountId, maxMediaBytes);
        const editorData = bank.editorData(bankItemId, accountId);
        applyRuleOverrides(room.rules, rulesForMatchVersion(editorData.matchData.matchVersion));
        room.meta.sourceBankItemId = bankItemId;
        rooms.saveMeta(room);
        room.legionFiles.importData(editorData, files, { maxMediaBytes });
        room.store.round('vcnv').update((vcnv) => {
          vcnv.obstacle.value = room.rules.obstacleValueByRevealedCount[0] ?? vcnv.obstacle.value;
        });
        void room.vault.scheduleRebuild();
      } catch (err) {
        rooms.remove(room.id);
        if (err instanceof QuotaError) {
          fail(res, 413, 'Room storage is full');
          return;
        }
        if (err instanceof BankError) {
          fail(res, err.status, err.message);
          return;
        }
        fail(res, 400, err instanceof Error ? err.message : String(err));
        return;
      }
    }
    const adminToken = auth.issueToken({ roleId: Role.Admin, roomId: room.id, accountId });
    const verified = auth.verifyToken(adminToken);
    const response: CreateRoomResponse = {
      roomId: room.id,
      code: room.meta.code,
      ownerAccountId: accountId,
      secrets: room.meta.secrets,
      token: adminToken,
      roleId: Role.Admin,
      ...(verified
        ? { mediaTicket: auth.signRoomMediaTicket(room.id, verified.sessionId, Role.Admin) }
        : {}),
    };
    res.status(201).json(response);
  });

  router.patch('/api/rooms/:roomId', hostOnly, (req, res) => {
    const { accountId } = accountOf(req);
    const room = rooms.get(param(req, 'roomId'));
    if (!room?.meta || room.meta.ownerAccountId !== accountId) {
      fail(res, 404, 'No such room');
      return;
    }
    const name = parseRoomName(req.body?.name);
    if (!name) {
      fail(res, 400, `Room name must be 1-${ROOM_NAME_MAX_LENGTH} characters`);
      return;
    }
    const match = room.store.updateMatch((m) => {
      m.matchName = name;
    });
    room.channel.emit(MATCH_UPDATE_EVENT, match);
    res.json({
      roomId: room.id,
      code: room.meta.code,
      name: match.matchName,
      createdAt: room.meta.createdAt,
    });
  });

  router.post('/api/rooms/:roomId/enter', hostOnly, (req, res) => {
    const { accountId } = accountOf(req);
    const room = rooms.get(param(req, 'roomId'));
    if (!room?.meta || room.meta.ownerAccountId !== accountId) {
      fail(res, 404, 'No such room');
      return;
    }
    const enterToken = auth.issueToken({ roleId: Role.Admin, roomId: room.id, accountId });
    const verified = auth.verifyToken(enterToken);
    const response: JoinRoomResponse = {
      token: enterToken,
      roleId: Role.Admin,
      roomId: room.id,
      ...(verified
        ? { mediaTicket: auth.signRoomMediaTicket(room.id, verified.sessionId, Role.Admin) }
        : {}),
    };
    res.json(response);
  });

  router.get(API_PATHS.publicRooms, (_req, res) => {
    res.json(rooms.publicList());
  });

  router.post(API_PATHS.joinRoom, joinLimiter, (req, res) => {
    const body = (req.body ?? {}) as JoinRoomRequest;
    const room = typeof body.code === 'string' ? rooms.byCode(body.code) : undefined;
    if (!room?.meta) {
      fail(res, 404, 'No room with that code');
      return;
    }
    const { secrets } = room.meta;
    const secret = typeof body.secret === 'string' ? body.secret.trim() : '';

    let payload: TokenPayload;
    if (secret === '') {
      if (room.meta.spectatorMode === 'secret') {
        fail(res, 401, 'This room needs a spectator secret');
        return;
      }
      if (room.meta.spectatorMode === 'off') {
        fail(res, 403, 'Spectators are disabled');
        return;
      }
      payload = { roleId: Role.Viewer, roomId: room.id };
    } else if (secretMatches(secret, secrets.spectator)) {
      if (room.meta.spectatorMode === 'off') {
        fail(res, 403, 'Spectators are disabled');
        return;
      }
      payload = { roleId: Role.Viewer, roomId: room.id };
    } else if (secretMatches(secret, secrets.admin)) {
      payload = { roleId: Role.Admin, roomId: room.id };
    } else if (secretMatches(secret, secrets.mc)) {
      payload = { roleId: Role.Mc, roomId: room.id };
    } else {
      const seat = secrets.players.findIndex((code) => secretMatches(secret, code));
      if (seat === -1) {
        fail(res, 401, 'Wrong secret');
        return;
      }
      rooms.revokeSessions(room.id, (record) => record.roleId === Role.Player && record.index === seat);
      payload = { roleId: Role.Player, index: seat, roomId: room.id };
    }

    const joinToken = auth.issueToken(payload);
    const verified = auth.verifyToken(joinToken);
    const response: JoinRoomResponse = {
      token: joinToken,
      roleId: payload.roleId,
      roomId: room.id,
    };
    if (payload.index !== undefined) response.index = payload.index;
    if (verified && (payload.roleId === Role.Admin || payload.roleId === Role.Mc)) {
      response.mediaTicket = auth.signRoomMediaTicket(room.id, verified.sessionId, payload.roleId);
    }
    res.json(response);
  });

  router.post(API_PATHS.joinLink, joinLimiter, (req, res) => {
    const token = req.body?.token;
    const hash = createHash('sha256').update(typeof token === 'string' ? token : '').digest();
    let found: { room: Room; link: RoomLink & { tokenHash: string } } | undefined;
    for (const room of rooms.list()) {
      for (const link of room.meta?.links ?? []) {
        const candidate = Buffer.from(link.tokenHash, 'hex');
        if (candidate.length === hash.length && timingSafeEqual(hash, candidate)) found = { room, link };
      }
    }
    if (!found || found.link.usedAt !== undefined ||
      (found.link.expiresAt !== undefined && Date.now() >= found.link.expiresAt)) {
      fail(res, 401, 'Invalid or expired link');
      return;
    }
    const { room, link } = found;
    const roleId = link.role === 'player' ? Role.Player : link.role === 'mc' ? Role.Mc : Role.Viewer;
    const payload: TokenPayload = { roleId, roomId: room.id };
    if (roleId === Role.Player) {
      if (typeof link.playerIndex !== 'number' || !Number.isInteger(link.playerIndex) || link.playerIndex < 0 || link.playerIndex >= PLAYER_COUNT) {
        fail(res, 401, 'Invalid or expired link');
        return;
      }
      rooms.revokeSessions(room.id, (record) => record.roleId === Role.Player && record.index === link.playerIndex);
      payload.index = link.playerIndex;
    }
    const tokenOut = auth.issueToken({ ...payload, linkId: link.id });
    const verified = auth.verifyToken(tokenOut);
    if (link.singleUse) {
      link.usedAt = Date.now();
      rooms.saveMeta(room);
    }
    const response: JoinRoomResponse = { token: tokenOut, roleId, roomId: room.id };
    if (payload.index !== undefined) response.index = payload.index;
    if (verified && roleId === Role.Mc) {
      response.mediaTicket = auth.signRoomMediaTicket(room.id, verified.sessionId, roleId);
    }
    res.json(response);
  });

  router.patch(API_PATHS.roomSettings, adminOnly, (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    const { spectatorMode: mode, listed, name } = (req.body ?? {}) as RoomSettingsRequest;
    const parsedName = name === undefined ? undefined : parseRoomName(name);
    if ((mode !== undefined && !['open', 'secret', 'off'].includes(mode)) ||
      (listed !== undefined && typeof listed !== 'boolean') ||
      (name !== undefined && parsedName === null) ||
      (mode === undefined && listed === undefined && name === undefined)) {
      fail(res, 400, 'Invalid room settings');
      return;
    }
    const previousMode = room.meta.spectatorMode;
    if (mode !== undefined) room.meta.spectatorMode = mode;
    if (listed !== undefined) room.meta.listed = listed;
    if (mode !== undefined || listed !== undefined) rooms.saveMeta(room);
    if (mode !== undefined && mode !== previousMode && (mode === 'off' || (mode === 'secret' && previousMode === 'open'))) {
      rooms.revokeSessions(room.id, (record) => record.roleId === Role.Viewer && record.linkId === undefined);
    }
    if (parsedName) {
      const match = room.store.updateMatch((m) => {
        m.matchName = parsedName;
      });
      room.channel.emit(MATCH_UPDATE_EVENT, match);
    }
    res.json({ spectatorMode: room.meta.spectatorMode, listed: room.meta.listed, name: room.store.getMatch().matchName });
  });

  router.post(API_PATHS.roomLinks, adminOnly, (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    const body = (req.body ?? {}) as CreateRoomLinkRequest;
    if (!['viewer', 'mc', 'player'].includes(body.role) || typeof body.label !== 'string' ||
      body.label.trim().length < 1 || body.label.length > 60 ||
      (body.role === 'player' && (!Number.isInteger(body.playerIndex) || body.playerIndex! < 0 || body.playerIndex! >= PLAYER_COUNT)) ||
      (body.view !== undefined && (typeof body.view !== 'string' || body.view.length > 32)) ||
      (body.singleUse !== undefined && typeof body.singleUse !== 'boolean') ||
      (body.expiresInSeconds !== undefined && (typeof body.expiresInSeconds !== 'number' || !Number.isFinite(body.expiresInSeconds) || body.expiresInSeconds <= 0))) {
      fail(res, 400, 'Invalid link settings');
      return;
    }
    const token = randomBytes(32).toString('base64url');
    const link: RoomLink & { tokenHash: string } = {
      id: randomUUID(), tokenHash: createHash('sha256').update(token).digest('hex'),
      role: body.role, label: body.label, createdAt: Date.now(), singleUse: body.singleUse ?? false,
    };
    if (body.role === 'player') link.playerIndex = body.playerIndex;
    if (body.view !== undefined) link.view = body.view;
    if (body.expiresInSeconds !== undefined) link.expiresAt = link.createdAt + body.expiresInSeconds * MS_PER_SECOND;
    room.meta.links.push(link);
    rooms.saveMeta(room);
    const { tokenHash: _hash, ...publicLink } = link;
    res.status(201).json({ link: publicLink, token, path: `/r/${room.meta.code}${link.view ? '/' + encodeURIComponent(link.view) : ''}#k=${token}` });
  });

  router.get(API_PATHS.roomLinks, adminOnly, (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    res.json(room.meta.links.map(({ tokenHash: _hash, ...link }) => link));
  });

  router.delete('/api/rooms/current/links/:id', adminOnly, (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    const id = param(req, 'id');
    const index = room.meta.links.findIndex((link) => link.id === id);
    if (index === -1) {
      fail(res, 404, 'No such link');
      return;
    }
    room.meta.links.splice(index, 1);
    rooms.saveMeta(room);
    rooms.revokeSessions(room.id, (record) => record.linkId === id);
    res.status(204).end();
  });

  router.post(API_PATHS.saveToBank, adminOnly, async (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    const accountId = (req as AuthedRequest).identity?.accountId;
    if (!accountId || accountId !== room.meta.ownerAccountId) {
      fail(res, 403, 'Only the room owner can save to the bank');
      return;
    }
    const { name, bankItemId } = req.body ?? {};
    if (bankItemId !== undefined && typeof bankItemId !== 'string') {
      fail(res, 404, 'No such bank item');
      return;
    }
    try {
      const item = bank.importData(accountId, room.legionFiles.exportData(), room.legionFiles.exportFiles(), bankItemId);
      if (name !== undefined) bank.rename(item.id, accountId, name);
      res.status(bankItemId ? 200 : 201).json(bank.item(item.id, accountId));
    } catch (err) {
      bankError(res, err);
    }
  });

  router.post(API_PATHS.syncFromBank, adminOnly, (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    const accountId = (req as AuthedRequest).identity?.accountId;
    if (!accountId || accountId !== room.meta.ownerAccountId) {
      fail(res, 403, 'Only the room owner can sync from the bank');
      return;
    }
    const rawId = req.body?.bankItemId;
    if (rawId !== undefined && typeof rawId !== 'string') {
      fail(res, 400, 'Invalid question set');
      return;
    }
    const targetId = (typeof rawId === 'string' && rawId.trim() !== '')
      ? rawId.trim()
      : room.meta.sourceBankItemId;
    if (!targetId) {
      fail(res, 400, 'Select a question set to sync from');
      return;
    }
    try {
      bank.access(targetId, accountId, true);
      const maxMediaBytes = room.quotaRemaining(config.roomMediaQuotaBytes);
      const files = bank.files(targetId, accountId, maxMediaBytes);
      const editorData = bank.editorData(targetId, accountId);
      const result = room.legionFiles.importData(editorData, files, {
        maxMediaBytes,
        preserveMatchState: true,
      });
      room.store.round('vcnv').update((vcnv) => {
        vcnv.obstacle.value = room.rules.obstacleValueByRevealedCount[0] ?? vcnv.obstacle.value;
      });
      room.session.kdCurrentQuestion = null;
      room.session.kdCurrentQuestionNo = 0;
      room.session.vcnvCurrentQuestionId = null;
      room.session.vcnvHighlightedQuestionId = null;
      room.session.vdCurrentQuestion = undefined;
      room.session.chpCurrentQuestion = null;
      room.meta.sourceBankItemId = targetId;
      rooms.saveMeta(room);
      room.vault.stopVideoSchedulers();
      void room.vault.scheduleRebuild();

      room.channel.emit('update-config', publicConfig(room, config));
      room.channel.emit(MATCH_UPDATE_EVENT, room.store.getMatch());
      for (const kind of ROUND_KINDS) {
        emitRoundUpdate(room, kind, room.store.round(kind).get());
      }
      const response: SyncFromBankResponse = {
        ...result,
        sourceBankItemId: targetId,
      };
      res.json(response);
    } catch (err) {
      if (err instanceof QuotaError) {
        fail(res, 413, 'Room storage is full');
        return;
      }
      if (err instanceof UnsupportedMediaError) {
        fail(res, 415, err.message);
        return;
      }
      if (err instanceof BankError) {
        fail(res, err.status, err.message);
        return;
      }
      fail(res, 400, err instanceof Error ? err.message : String(err));
    }
  });

  router.get(API_PATHS.currentRoom, requireAuth(auth), (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    const info: RoomInfo = {
      roomId: room.id,
      code: room.meta.code,
      name: room.store.getMatch().matchName,
      expiresAt: room.expiresAt(config.roomIdleTtlSeconds * MS_PER_SECOND, config.roomMaxTtlSeconds * MS_PER_SECOND),
      spectatorMode: room.meta.spectatorMode,
      listed: room.meta.listed,
      ownerAccountId: room.meta.ownerAccountId,
      mediaBytes: room.media.usageBytes(),
      mediaQuotaBytes: config.roomMediaQuotaBytes,
      ...(room.meta.sourceBankItemId ? { sourceBankItemId: room.meta.sourceBankItemId } : {}),
    };
    if (identityOf(req).roleId === Role.Admin) info.secrets = room.meta.secrets;
    res.json(info);
  });

  router.delete(API_PATHS.currentRoom, adminOnly, (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    const callerAccount = (req as AuthedRequest).identity?.accountId;
    if (!callerAccount || callerAccount !== room.meta.ownerAccountId) {
      fail(res, 403, 'Only the room owner can close it');
      return;
    }
    rooms.remove(room.id);
    res.status(204).end();
  });

  router.post(API_PATHS.rotateSecret, adminOnly, (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    const { role, playerIndex } = (req.body ?? {}) as RotateSecretRequest;
    if (!ROTATABLE_ROLES.includes(role)) {
      fail(res, 400, `role must be one of: ${ROTATABLE_ROLES.join(', ')}`);
      return;
    }
    const callerSession = (req as AuthedRequest).identity?.sessionId;
    if (role === 'player') {
      if (typeof playerIndex !== 'number' || !Number.isInteger(playerIndex) || playerIndex < 0 || playerIndex >= PLAYER_COUNT) {
        fail(res, 400, `playerIndex must be 0-${PLAYER_COUNT - 1}`);
        return;
      }
      room.meta.secrets.players[playerIndex] = newSecret('player');
      rooms.saveMeta(room);
      const revoked = rooms.revokeSessions(
        room.id,
        (record) => record.roleId === Role.Player && record.index === playerIndex,
        callerSession,
      );
      log(`Room ${room.id}: rotated player ${playerIndex} secret, revoked ${revoked} session(s)`);
      res.json(room.meta.secrets);
      return;
    }
    room.meta.secrets[role] = newSecret(role);
    rooms.saveMeta(room);
    const roleId = ROLE_OF_SECRET[role];
    const revoked = rooms.revokeSessions(
      room.id,
      (record) => record.roleId === roleId && !(role === 'admin' && record.accountId !== undefined),
      callerSession,
    );
    log(`Room ${room.id}: rotated ${role} secret, revoked ${revoked} session(s)`);
    res.json(room.meta.secrets);
  });

  router.post(API_PATHS.transferRoom, adminOnly, (req, res) => {
    const room = createdRoomOf(req, res);
    if (!room) return;
    const callerAccount = (req as AuthedRequest).identity?.accountId;
    if (callerAccount !== room.meta.ownerAccountId) {
      fail(res, 403, 'Only the room owner can transfer it');
      return;
    }
    const { username } = (req.body ?? {}) as TransferRoomRequest;
    const target = typeof username === 'string' ? accounts.byUsername(username) : undefined;
    if (!target) {
      fail(res, 404, 'No host with that username');
      return;
    }
    if (rooms.ownedBy(target.id).length >= config.maxRoomsPerAccount) {
      fail(res, 409, 'That host already owns the maximum number of rooms');
      return;
    }
    const previousOwner = room.meta.ownerAccountId;
    room.meta.ownerAccountId = target.id;
    rooms.saveMeta(room);
    rooms.revokeSessions(room.id, (record) => record.accountId === previousOwner);
    log(`Room ${room.id}: ownership transferred to ${target.username}`);
    res.status(204).end();
  });

  return router;
}
