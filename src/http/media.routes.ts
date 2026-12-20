/**
 * Media routes: authenticated uploads (POST /api/media/:kind) and public
 * downloads (GET /media/:kind/:name).
 *
 * Uploads are multipart (field "file"), held in memory, capped at
 * config.uploadLimitBytes, and restricted to image/audio/video mimetypes.
 * Storage and legacy-asset fallback resolution live in MediaStore.
 */
import { Request, RequestHandler, Response, Router } from 'express';
import multer from 'multer';
import { resolve } from 'path';
import {
  API_PATHS,
  ApiError,
  BRAND_ASSET_KEYS,
  BRAND_SLOTS,
  BrandSlot,
  BrandAssetKey,
  MediaUploadResponse,
  Role,
  UPLOAD_FIELD,
} from '../contracts/api';
import { RoundKind, ROUND_KINDS } from '../contracts/game';
import { VCNV_PIECE_COUNT } from '../game.rules';
import { Room } from '../rooms/room';
import { DEFAULT_ROOM_ID } from '../rooms/room.registry';
import { safeMimeForFileName, validateMediaFile } from '../services/media-validation';
import { publicConfig } from './config.routes';
import { bearerToken, identityOf, param, requireAuth, roomOf } from './middleware';
import type { ApiDeps } from './index';

/** Round kinds plus the catch-all bucket and per-room soundboard audio. */
const MEDIA_KINDS: readonly string[] = [...ROUND_KINDS, 'misc', 'soundboard'];
const UPLOAD_MEDIA_KINDS: readonly string[] = [...ROUND_KINDS, 'misc'];
const ROUND_KIND_SET = new Set<string>(ROUND_KINDS);

/** Fixed destinations keep overrides inside the recognised Legion brand set. */
const BRAND_ASSET_PATHS: Readonly<Record<BrandAssetKey, string>> = {
  logo: 'misc/logo.png',
  wordmark: 'misc/legion.png',
  placeholder: 'misc/placeholder.png',
  icon: 'misc/icon.png',
};

function badRequest(res: Response, message: string): void {
  const error: ApiError = { error: message };
  res.status(400).json(error);
}

export function createMediaRoutes(deps: ApiDeps): Router {
  const { auth, accounts, config } = deps;
  const router = Router();
  const adminOnly = requireAuth(auth, Role.Admin);
  const anyRole = requireAuth(auth);
  const serverAdminIds = new Set(config.serverAdminIds);
  // Hosted mode: server-wide branding belongs strictly to provisioned operator
  // account IDs, never to username registration order or room admins.
  const brandGuard: RequestHandler = config.multiRoom
    ? (req, res, next) => {
        const identity = auth.verifyAccount(bearerToken(req));
        const account = identity ? accounts.get(identity.accountId) : undefined;
        if (!account) {
          const error: ApiError = { error: 'Host login required' };
          res.status(401).json(error);
          return;
        }
        if (!serverAdminIds.has(account.id)) {
          const error: ApiError = { error: 'Only server admins can change server-wide branding' };
          res.status(403).json(error);
          return;
        }
        next();
      }
    : adminOnly;
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.uploadLimitBytes },
  });

  const validateUpload = (req: import('express').Request, res: Response): Express.Multer.File | null => {
    const file = req.file;
    if (!file) {
      badRequest(res, `Missing multipart field "${UPLOAD_FIELD}"`);
      return null;
    }
    if (!validateMediaFile(file.originalname, file.buffer, { claimedMime: file.mimetype })) {
      const error: ApiError = { error: `Unsupported or invalid media file: ${file.originalname}` };
      res.status(415).json(error);
      return null;
    }
    return file;
  };

  const validateBrandAssetUpload = (
    req: import('express').Request,
    res: Response,
  ): Express.Multer.File | null => {
    const file = req.file;
    if (!file) {
      badRequest(res, `Missing multipart field "${UPLOAD_FIELD}"`);
      return null;
    }
    if (!validateMediaFile(file.originalname, file.buffer, { pngOnly: true, claimedMime: file.mimetype })) {
      const error: ApiError = { error: 'Ảnh phải là PNG.' };
      res.status(415).json(error);
      return null;
    }
    return file;
  };

  const handleMulterError = (err: unknown, res: Response): boolean => {
    if (!err) return false;
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      const error: ApiError = { error: 'File too large' };
      res.status(413).json(error);
    } else {
      badRequest(res, err instanceof Error ? err.message : String(err));
    }
    return true;
  };

  const mediaUrl = (room: Room, kind: RoundKind | 'misc', fileName: string): string => {
    const path =
      room.id === DEFAULT_ROOM_ID
        ? API_PATHS.mediaFile(kind, fileName)
        : API_PATHS.roomMediaFile(room.id, kind, fileName);
    return config.mediaOrigin ? `${config.mediaOrigin}${path}` : path;
  };

  const exceedsQuota = (room: Room, file: Express.Multer.File, res: Response): boolean => {
    if (file.buffer.length <= room.quotaRemaining(config.roomMediaQuotaBytes)) return false;
    const error: ApiError = { error: 'Room storage is full' };
    res.status(413).json(error);
    return true;
  };

  router.post('/api/media/:kind', adminOnly, (req, res, next) => {
    const room = roomOf(req);
    const kind = param(req, 'kind');
    if (kind === 'obstacle-piece') {
      next('route');
      return;
    }
    if (!UPLOAD_MEDIA_KINDS.includes(kind)) {
      badRequest(res, `Unknown media kind: ${kind}`);
      return;
    }
    upload.single(UPLOAD_FIELD)(req, res, (err: unknown) => {
      if (handleMulterError(err, res)) return;
      if (req.file && exceedsQuota(room, req.file, res)) return;
      const file = validateUpload(req, res);
      if (!file) return;
      const saved = room.media.save(kind, file.originalname, file.buffer);
      const response: MediaUploadResponse = {
        fileName: saved.fileName,
        url: mediaUrl(room, kind as RoundKind | 'misc', saved.fileName),
      };
      res.json(response);
    });
  });

  router.post('/api/brand/:slot', adminOnly, (req, res) => {
    const slot = param(req, 'slot') as BrandSlot;
    if (!(BRAND_SLOTS as readonly string[]).includes(slot)) {
      badRequest(res, `Unknown brand slot: ${slot}`);
      return;
    }
    upload.single(UPLOAD_FIELD)(req, res, (err: unknown) => {
      if (handleMulterError(err, res)) return;
      const room = roomOf(req);
      if (req.file && exceedsQuota(room, req.file, res)) return;
      const file = validateBrandAssetUpload(req, res);
      if (!file) return;
      const ui = room.ui.get();
      ui.miscImageSrcNames[slot] = room.media.save('misc', file.originalname, file.buffer).fileName;
      room.ui.set(ui);
      const result = publicConfig(room, config);
      room.channel.emit('update-config', result);
      res.json(result);
    });
  });

  router.delete('/api/brand/:slot', adminOnly, (req, res) => {
    const slot = param(req, 'slot') as BrandSlot;
    if (!(BRAND_SLOTS as readonly string[]).includes(slot)) {
      badRequest(res, `Unknown brand slot: ${slot}`);
      return;
    }
    const room = roomOf(req);
    const ui = room.ui.get();
    delete ui.miscImageSrcNames[slot];
    room.ui.set(ui);
    const result = publicConfig(room, config);
    room.channel.emit('update-config', result);
    res.json(result);
  });

  // Brand assets have server-owned destinations and override the bundled
  // defaults at /assets. PNG-only keeps URLs and declared content types stable.
  router.post('/api/assets/:key', brandGuard, (req, res) => {
    const room = roomOf(req);
    if (room.id !== DEFAULT_ROOM_ID) {
      const error: ApiError = { error: 'Brand assets can only be changed by the server admin' };
      res.status(403).json(error);
      return;
    }
    const key = param(req, 'key') as BrandAssetKey;
    if (!(BRAND_ASSET_KEYS as readonly string[]).includes(key)) {
      badRequest(res, `Unknown brand asset: ${req.params.key}`);
      return;
    }
    upload.single(UPLOAD_FIELD)(req, res, (err: unknown) => {
      if (handleMulterError(err, res)) return;
      const file = validateBrandAssetUpload(req, res);
      if (!file) return;
      const fileName = room.media.saveBrandAsset(BRAND_ASSET_PATHS[key], file.buffer);
      const response: MediaUploadResponse = { fileName, url: `/assets/${fileName}` };
      res.json(response);
    });
  });

  // Obstacle pieces are uploaded to the protected store and never exposed by
  // the public /media route below.
  router.post('/api/media/obstacle-piece', adminOnly, (req, res) => {
    const room = roomOf(req);
    upload.single(UPLOAD_FIELD)(req, res, (err: unknown) => {
      if (handleMulterError(err, res)) return;
      if (req.file && exceedsQuota(room, req.file, res)) return;
      const file = validateUpload(req, res);
      if (!file) return;
      const fileName = room.media.saveObstaclePiece(file.originalname, file.buffer);
      const response: MediaUploadResponse = {
        fileName,
        url: `/api/media/obstacle/${fileName}`,
      };
      res.json(response);
    });
  });

  const applySafeMediaHeaders = (res: Response, mime: string): void => {
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  };

  // Reveal-gated obstacle piece: piece i is served only once VCNV row i is
  // open, so players cannot reassemble the hidden obstacle early. Admin and MC
  // (the control/broadcast screens) may always fetch every piece.
  router.get('/api/media/obstacle/:index', anyRole, (req, res) => {
    const room = roomOf(req);
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0 || index >= VCNV_PIECE_COUNT) {
      badRequest(res, `Obstacle piece index out of range: ${req.params.index}`);
      return;
    }
    const role = identityOf(req).roleId;
    const privileged = role === Role.Admin || role === Role.Mc;
    const round = room.store.round('vcnv').get();
    if (!privileged && round.questions[index]?.isOpen !== true) {
      const error: ApiError = { error: 'Obstacle piece not yet revealed' };
      res.status(403).json(error);
      return;
    }
    const fileName = round.obstacle.imagePieceFiles?.[index];
    const path = fileName ? room.media.resolveObstaclePiece(fileName) : undefined;
    const mime = path ? safeMimeForFileName(path) : null;
    if (path === undefined || mime === null) {
      const error: ApiError = { error: 'Obstacle piece not found' };
      res.status(404).json(error);
      return;
    }
    applySafeMediaHeaders(res, mime);
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path);
  });

  // ------------------------------------------------ Encrypted eager preload

  router.get(API_PATHS.preloadManifest, anyRole, async (req, res) => {
    const room = roomOf(req);
    await room.vault.ensureReady();
    res.setHeader('Cache-Control', 'no-store');
    res.json(room.vault.getManifest());
  });

  router.get('/api/match/preload/:assetId', anyRole, (req, res) => {
    const room = roomOf(req);
    const bundle = room.vault.resolveEncryptedBundle(param(req, 'assetId'));
    if (!bundle) {
      const error: ApiError = { error: 'Preload asset not found' };
      res.status(404).json(error);
      return;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'private, max-age=3600, immutable');
    res.sendFile(bundle.path);
  });

  const isStaffMediaRequest = (req: Request, room: Room): boolean => {
    const bearer = auth.verifyToken(bearerToken(req));
    if (
      bearer &&
      (bearer.roleId === Role.Admin || bearer.roleId === Role.Mc) &&
      (bearer.roomId ?? DEFAULT_ROOM_ID) === room.id
    ) {
      return true;
    }
    const rawTicket = req.query?.['ticket'];
    if (typeof rawTicket === 'string' && rawTicket.length > 0) {
      const verified = auth.verifyRoomMediaTicket(rawTicket, room.id);
      if (verified && (verified.roleId === Role.Admin || verified.roleId === Role.Mc)) {
        return true;
      }
    }
    return false;
  };

  const serveMedia = (req: Request, res: Response, room: Room): void => {
    const kind = param(req, 'kind');
    const name = param(req, 'name');
    // Only the public kinds may be served here; the protected obstacle store
    // and encrypted vault are never reachable through this route.
    if (!MEDIA_KINDS.includes(kind)) {
      const error: ApiError = { error: 'Media not found' };
      res.status(404).json(error);
      return;
    }
    const path = room.media.resolve(kind, name);
    const mime = path ? safeMimeForFileName(path) : null;
    if (path === undefined || mime === null) {
      const error: ApiError = { error: 'Media not found' };
      res.status(404).json(error);
      return;
    }
    if (ROUND_KIND_SET.has(kind)) {
      const staff = isStaffMediaRequest(req, room);
      if (!staff && !room.vault.isRawRoundMediaAllowedForPublic(kind as RoundKind, name)) {
        const error: ApiError = { error: 'Media not yet revealed' };
        res.status(403).json(error);
        return;
      }
      if (!staff) {
        res.setHeader('Cache-Control', 'no-store');
      }
    }
    applySafeMediaHeaders(res, mime);
    res.sendFile(resolve(path));
  };

  router.get('/media/:kind/:name', (req, res) => {
    serveMedia(req, res, deps.rooms.defaultRoom());
  });

  router.get('/rooms/:roomId/media/:kind/:name', (req, res) => {
    const room = deps.rooms.get(param(req, 'roomId'));
    if (!room || room.id === DEFAULT_ROOM_ID) {
      const error: ApiError = { error: 'Media not found' };
      res.status(404).json(error);
      return;
    }
    serveMedia(req, res, room);
  });

  return router;
}
