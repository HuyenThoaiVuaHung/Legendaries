/**
 * Per-room custom soundboard routes.
 *
 * GET    /api/soundboard      — list the room's custom audio clips.
 * POST   /api/soundboard      — upload an audio clip (admin only).
 * PATCH  /api/soundboard/:id  — rename a clip (admin only).
 * DELETE /api/soundboard/:id  — remove a clip and its media file (admin only).
 */
import { Response, Router } from 'express';
import multer from 'multer';
import { API_PATHS, ApiError, Role, UPLOAD_FIELD } from '../contracts/api';
import { SoundboardClip, SoundboardStateUpdate } from '../contracts/game';
import { Room } from '../rooms/room';
import { validateMediaFile } from '../services/media-validation';
import { normalizeClipName, SoundboardClipRecord } from '../services/soundboard.store';
import { param, requireAuth, roomOf } from './middleware';
import type { ApiDeps } from './index';

const MAX_CLIPS_PER_ROOM = 50;
const SOUNDBOARD_CLIPS_EVENT = 'soundboard-clips';
const SOUNDBOARD_STATE_EVENT = 'soundboard-state';

function fail(res: Response, status: number, message: string): void {
  const error: ApiError = { error: message };
  res.status(status).json(error);
}

function toPublicClip(room: Room, record: SoundboardClipRecord): SoundboardClip {
  return {
    id: record.id,
    name: record.name,
    fileName: record.fileName,
    url: room.mediaUrl('soundboard', record.fileName),
    sizeBytes: record.sizeBytes,
    createdAt: record.createdAt,
  };
}

export function createSoundboardRoutes(deps: ApiDeps): Router {
  const { auth, config } = deps;
  const router = Router();
  const adminOnly = requireAuth(auth, Role.Admin);
  const anyAuthed = requireAuth(auth);
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.uploadLimitBytes },
  });

  const listClips = (room: Room): SoundboardClip[] =>
    room.soundboard.list().map((record) => toPublicClip(room, record));

  router.get(API_PATHS.soundboard, anyAuthed, (req, res) => {
    const room = roomOf(req);
    res.json(listClips(room));
  });

  router.post(API_PATHS.soundboard, adminOnly, (req, res) => {
    const room = roomOf(req);
    upload.single(UPLOAD_FIELD)(req, res, (err: unknown) => {
      if (err) {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          fail(res, 413, 'File too large');
          return;
        }
        fail(res, 400, err instanceof Error ? err.message : String(err));
        return;
      }
      const file = req.file;
      if (!file) {
        fail(res, 400, `Missing multipart field "${UPLOAD_FIELD}"`);
        return;
      }
      if (room.soundboard.list().length >= MAX_CLIPS_PER_ROOM) {
        fail(res, 409, `Soundboard is limited to ${MAX_CLIPS_PER_ROOM} clips per room`);
        return;
      }
      if (file.buffer.length > room.quotaRemaining(config.roomMediaQuotaBytes)) {
        fail(res, 413, 'Room storage is full');
        return;
      }
      const validated = validateMediaFile(file.originalname, file.buffer, {
        claimedMime: file.mimetype,
      });
      if (!validated || !validated.mime.startsWith('audio/')) {
        fail(res, 415, `Unsupported audio file: ${file.originalname}`);
        return;
      }
      const name = normalizeClipName(req.body?.name, file.originalname);
      if (!name) {
        fail(res, 400, 'Clip name is required');
        return;
      }
      const saved = room.media.save('soundboard', file.originalname, file.buffer);
      const record = room.soundboard.add({
        name,
        fileName: saved.fileName,
        sizeBytes: file.buffer.length,
      });
      const clip = toPublicClip(room, record);
      room.staffChannel.emit(SOUNDBOARD_CLIPS_EVENT, listClips(room));
      res.status(201).json(clip);
    });
  });

  router.patch('/api/soundboard/:id', adminOnly, (req, res) => {
    const room = roomOf(req);
    const id = param(req, 'id');
    const name = normalizeClipName(req.body?.name);
    if (!name) {
      fail(res, 400, 'Clip name must be 1-80 characters');
      return;
    }
    const updated = room.soundboard.rename(id, name);
    if (!updated) {
      fail(res, 404, 'No such soundboard clip');
      return;
    }
    const clip = toPublicClip(room, updated);
    room.staffChannel.emit(SOUNDBOARD_CLIPS_EVENT, listClips(room));
    res.json(clip);
  });

  router.delete('/api/soundboard/:id', adminOnly, (req, res) => {
    const room = roomOf(req);
    const id = param(req, 'id');
    const removed = room.soundboard.remove(id);
    if (!removed) {
      fail(res, 404, 'No such soundboard clip');
      return;
    }
    room.media.remove('soundboard', removed.fileName);
    if (room.session.soundboard.clipId === id) {
      const now = Date.now();
      const state = room.session.applySoundboardControl({ action: 'stop' }, undefined, now);
      const update: SoundboardStateUpdate = { state, serverTime: now };
      room.channel.emit(SOUNDBOARD_STATE_EVENT, update);
    }
    room.staffChannel.emit(SOUNDBOARD_CLIPS_EVENT, listClips(room));
    res.status(204).end();
  });

  return router;
}
