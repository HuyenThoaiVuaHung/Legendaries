/**
 * Match + round REST routes: match state, per-round data, KD control,
 * Excel workbook import, and .legion archive import/export.
 *
 * Every mutation persists through MatchStore and then emits the matching
 * socket push event (wire names preserved from the old monolith) so realtime
 * clients stay in sync.
 */
import { Request, Response, Router } from 'express';
import multer from 'multer';
import {
  API_PATHS,
  ApiError,
  Role,
  UPLOAD_FIELD,
  UpdateKdControlRequest,
  UpdateMatchPositionRequest,
  UpdatePlayerRequest,
} from '../contracts/api';
import {
  MATCH_POSITIONS,
  MatchPosition,
  Player,
  RoundData,
  RoundKind,
  ROUND_KINDS,
  VcnvRound,
} from '../contracts/game';
import { GameRules, PLAYER_COUNT, VCNV_ROW_COUNT } from '../game.rules';
import { LogLevel } from '../logger';
import { ExcelImportService } from '../services/excel-import.service';
import {
  ArchiveBusyError,
  ArchiveLimitError,
  QuotaError,
  UnsupportedMediaError,
} from '../services/legion-file.service';
import { buildLiveStateSnapshot, emitRoundUpdate, sanitizeRoundForRole } from '../services/round-view';
import { publicConfig } from './config.routes';
import { identityOf, param, requireAuth, roomOf } from './middleware';
import type { ApiDeps } from './index';

const KD_GAMEMODE_EVENT = 'update-kd-gamemode';
const MATCH_UPDATE_EVENT = 'update-match-data';

const KD_GAMEMODES: readonly string[] = ['S', 'M'];

/**
 * Old update-vcnv-data rule: the obstacle's value is derived from how many
 * of the five rows are revealed when the payload is written.
 */
function recomputeObstacleValue(vcnv: VcnvRound, rules: GameRules): void {
  const revealedCount = vcnv.questions
    .slice(0, VCNV_ROW_COUNT)
    .filter((question) => question.isShown).length;
  vcnv.obstacle.value =
    rules.obstacleValueByRevealedCount[revealedCount] ?? vcnv.obstacle.value;
}

function isRoundKind(value: string): value is RoundKind {
  return (ROUND_KINDS as readonly string[]).includes(value);
}

function badRequest(res: Response, message: string): void {
  const error: ApiError = { error: message };
  res.status(400).json(error);
}

function serverError(res: Response, err: unknown): void {
  const error: ApiError = { error: err instanceof Error ? err.message : String(err) };
  res.status(500).json(error);
}

export function createMatchRoutes(deps: ApiDeps): Router {
  const { auth, log, config } = deps;
  const router = Router();
  const adminOnly = requireAuth(auth, Role.Admin);
  const anyAuthed = requireAuth(auth);
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.uploadLimitBytes },
  });

  // -------------------------------------------------------------- match state

  router.get(API_PATHS.match, anyAuthed, (req, res) => {
    const room = roomOf(req);
    res.json(room.store.getMatch());
  });

  router.get(API_PATHS.matchLiveState, anyAuthed, (req, res) => {
    const room = roomOf(req);
    const identity = identityOf(req);
    res.json(buildLiveStateSnapshot(room, identity.roleId));
  });

  router.patch(API_PATHS.matchPosition, adminOnly, (req, res) => {
    const room = roomOf(req);
    const { position } = (req.body ?? {}) as UpdateMatchPositionRequest;
    if (!(MATCH_POSITIONS as readonly string[]).includes(position)) {
      badRequest(res, `Invalid match position: ${String(position)}`);
      return;
    }
    if (position === 'PNTS' && room.session.waitingScreenLocked) {
      room.session.waitingScreenLocked = false;
      room.channel.emit('waiting-screen-lock', false);
    }
    const previous = room.store.getMatch().position;
    if (previous !== position) {
      room.session.activeLoopSfx = null;
      room.session.activeTimedSfx = null;
      room.vault.stopVideoSchedulers();
      const now = Date.now();
      room.channel.emit('video-state', {
        target: 'tt',
        state: room.session.resetVideoPlayback('tt'),
        serverTime: now,
      });
      room.channel.emit('video-state', {
        target: 'vd',
        state: room.session.resetVideoPlayback('vd'),
        serverTime: now,
      });
    }
    const match = room.store.updateMatch((m) => {
      m.position = position as MatchPosition;
    });
    room.channel.emit(MATCH_UPDATE_EVENT, match);
    if (match.position === 'VCNV_A') {
      emitRoundUpdate(room, 'vcnv', room.store.round('vcnv').get());
    } else if (match.position === 'TT_A') {
      emitRoundUpdate(room, 'tt', room.store.round('tt').get());
    }
    res.json(match);
  });

  router.patch('/api/match/players/:index', adminOnly, (req, res) => {
    const room = roomOf(req);
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0 || index >= PLAYER_COUNT) {
      badRequest(res, `Invalid player index: ${req.params.index}`);
      return;
    }
    const { player } = (req.body ?? {}) as UpdatePlayerRequest;
    if (typeof player !== 'object' || player === null) {
      badRequest(res, 'Missing player payload');
      return;
    }
    const match = room.store.updateMatch((m) => {
      m.players[index] = player as Player;
    });
    room.channel.emit(MATCH_UPDATE_EVENT, match);
    res.json(match);
  });

  // --------------------------------------------------------------- round data

  router.get('/api/rounds/:kind', anyAuthed, (req, res) => {
    const room = roomOf(req);
    const kind = param(req, 'kind');
    if (!isRoundKind(kind)) {
      badRequest(res, `Unknown round kind: ${kind}`);
      return;
    }
    const data = room.store.round(kind).get();
    const identity = identityOf(req);
    res.json(
      sanitizeRoundForRole(
        kind,
        data as never,
        identity.roleId,
        room.store.getMatch().position,
        identity.index,
      ),
    );
  });

  router.put('/api/rounds/:kind', adminOnly, (req, res) => {
    const room = roomOf(req);
    const kind = param(req, 'kind');
    if (!isRoundKind(kind)) {
      badRequest(res, `Unknown round kind: ${kind}`);
      return;
    }
    const payload = req.body as RoundData | null | undefined;
    if (typeof payload !== 'object' || payload === null) {
      badRequest(res, 'Missing round payload');
      return;
    }
    if (kind === 'vcnv') {
      recomputeObstacleValue(payload as VcnvRound, room.rules);
    }
    const data = room.store.round(kind).set(payload);
    emitRoundUpdate(room, kind, data);
    void room.vault.scheduleRebuild();
    if (kind === 'vcnv' || kind === 'tt') {
      room.vault.emitRevealedKeys();
      if (kind === 'tt') room.vault.syncVideoScheduler('tt');
    }
    res.json(data);
  });

  router.patch('/api/rounds/kd', adminOnly, (req, res) => {
    const room = roomOf(req);
    const { gamemode, activePlayerIndex } = (req.body ?? {}) as UpdateKdControlRequest;
    if (gamemode === undefined && activePlayerIndex === undefined) {
      badRequest(res, 'Provide gamemode and/or activePlayerIndex');
      return;
    }
    if (gamemode !== undefined && !KD_GAMEMODES.includes(gamemode)) {
      badRequest(res, `Invalid gamemode: ${String(gamemode)}`);
      return;
    }
    if (
      activePlayerIndex !== undefined &&
      (!Number.isInteger(activePlayerIndex) ||
        activePlayerIndex < 0 ||
        activePlayerIndex >= PLAYER_COUNT)
    ) {
      badRequest(res, `Invalid activePlayerIndex: ${String(activePlayerIndex)}`);
      return;
    }
    const prev = room.store.round('kd').get();
    const changed =
      (gamemode !== undefined && gamemode !== prev.gamemode) ||
      (activePlayerIndex !== undefined && activePlayerIndex !== prev.activePlayerIndex);
    const data = room.store.round('kd').update((kd) => {
      if (gamemode !== undefined) kd.gamemode = gamemode;
      if (activePlayerIndex !== undefined) kd.activePlayerIndex = activePlayerIndex;
    });
    if (changed) {
      room.session.kdCurrentQuestionNo = 0;
      room.session.kdCurrentQuestion = null;
      room.session.kdTurnPlayerIndex = -1;
      if (data.gamemode === 'M') room.kdFlow.reset();
      room.channel.emit('update-number-question-kd', room.session.kdMaxQuestionCount, 0);
    }
    emitRoundUpdate(room, 'kd', data);
    if (gamemode !== undefined) room.channel.emit(KD_GAMEMODE_EVENT, gamemode);
    res.json(data);
  });

  // ------------------------------------------------------------------ imports

  router.post('/api/match/import-excel', adminOnly, (req, res) => {
    const room = roomOf(req);
    if (typeof req.body !== 'object' || req.body === null) {
      badRequest(res, 'Missing workbook payload');
      return;
    }
    try {
      const rounds = new ExcelImportService(room.store).import(req.body);
      for (const kind of ROUND_KINDS) {
        const data = room.store.round(kind).set(rounds[kind]);
        emitRoundUpdate(room, kind, data);
      }
      void room.vault.scheduleRebuild();
      res.json(rounds);
    } catch (err) {
      log(err, LogLevel.Error);
      badRequest(res, err instanceof Error ? err.message : String(err));
    }
  });

  router.post(
    API_PATHS.importLegion,
    adminOnly,
    (req: Request, res: Response) => {
      const room = roomOf(req);
      upload.single(UPLOAD_FIELD)(req, res, async (err: unknown) => {
        if (err) {
          handleUploadError(res, err);
          return;
        }
        const file = req.file;
        if (!file) {
          badRequest(res, `Missing multipart field "${UPLOAD_FIELD}"`);
          return;
        }
        try {
          const result = await room.legionFiles.importArchive(file.buffer, {
            maxMediaBytes: room.quotaRemaining(config.roomMediaQuotaBytes),
          });
          room.channel.emit('update-config', publicConfig(room, config));
          room.channel.emit(MATCH_UPDATE_EVENT, room.store.getMatch());
          for (const kind of ROUND_KINDS) {
            emitRoundUpdate(room, kind, room.store.round(kind).get());
          }
          room.vault.stopVideoSchedulers();
          void room.vault.scheduleRebuild();
          res.json(result);
        } catch (importErr) {
          if (importErr instanceof QuotaError) {
            const error: ApiError = { error: 'Room storage is full' };
            res.status(413).json(error);
            return;
          }
          if (importErr instanceof ArchiveLimitError) {
            const error: ApiError = { error: importErr.message };
            res.status(413).json(error);
            return;
          }
          if (importErr instanceof UnsupportedMediaError) {
            const error: ApiError = { error: importErr.message };
            res.status(415).json(error);
            return;
          }
          if (importErr instanceof ArchiveBusyError) {
            res.setHeader('Retry-After', '5');
            const error: ApiError = { error: importErr.message };
            res.status(429).json(error);
            return;
          }
          log(importErr, LogLevel.Error);
          badRequest(res, importErr instanceof Error ? importErr.message : String(importErr));
        }
      });
    },
  );

  router.get(API_PATHS.exportLegion, adminOnly, async (req, res) => {
    const room = roomOf(req);
    try {
      const archive = await room.legionFiles.exportArchive();
      const safeName = archive.fileName.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'match.legion';
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.send(archive.buffer);
    } catch (err) {
      log(err, LogLevel.Error);
      serverError(res, err);
    }
  });

  return router;
}

function handleUploadError(res: Response, err: unknown): void {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    const error: ApiError = { error: 'File too large' };
    res.status(413).json(error);
    return;
  }
  badRequest(res, err instanceof Error ? err.message : String(err));
}
