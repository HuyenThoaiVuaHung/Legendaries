import { Role } from '../contracts/api';
import {
  SeatPreloadReport,
  SoundboardControlAction,
  SoundboardControlCommand,
  SoundboardStateUpdate,
  VideoControlAction,
  VideoControlCommand,
  VideoStateUpdate,
  VideoTarget,
} from '../contracts/game';
import { buildLiveStateSnapshot, emitRoundUpdate } from '../services/round-view';
import { clockRoundOf, TIMED_SFX_DURATIONS_MS } from '../time/clock.policies';
import { HandlerContext, isAdmin, isStaff, safeOn } from './context';

const MS_PER_SECOND = 1000;
const VIDEO_TARGETS: readonly VideoTarget[] = ['tt', 'vd'];
const VIDEO_ACTIONS: readonly VideoControlAction[] = [
  'play',
  'pause',
  'toggle',
  'restart',
  'seek',
  'volume',
  'mute',
  'fullscreen',
];
const SOUNDBOARD_ACTIONS: readonly SoundboardControlAction[] = [
  'play',
  'stop',
  'loop',
  'volume',
  'mute',
];

/**
 * Match-wide realtime events that belong to no single round: starting the
 * match, driving the main clock, relaying sound effects, and live-state sync.
 */
export function registerCommonHandlers(ctx: HandlerContext): void {
  const { io, room, socket, identity, store, session, timers } = ctx;

  safeOn(ctx, 'request-live-state', () => {
    socket.emit('live-state', buildLiveStateSnapshot(room, identity.roleId));
  });

  safeOn(ctx, 'beginMatch', () => {
    if (!isAdmin(ctx)) return;
    if (session.waitingScreenLocked) {
      session.waitingScreenLocked = false;
      io.emit('waiting-screen-lock', false);
    }
    store.updateMatch((match) => {
      match.position = 'KD';
    });
    socket.to(room.id).emit('beginMatch');
  });

  safeOn(ctx, 'set-waiting-screen-lock', (locked: unknown) => {
    if (!isStaff(ctx)) return;
    if (typeof locked !== 'boolean') return;
    session.waitingScreenLocked = locked;
    if (locked) {
      session.activeLoopSfx = null;
      session.activeTimedSfx = null;
      const now = Date.now();
      for (const target of VIDEO_TARGETS) {
        if (session.videoOf(target).playing) {
          const state = session.applyVideoControl(target, { target, action: 'pause' }, now);
          const update: VideoStateUpdate = { target, state, serverTime: now };
          io.emit('video-state', update);
          room.vault.syncVideoScheduler(target, now);
        }
      }
    }
    io.emit('waiting-screen-lock', locked);
  });

  // Atomic: the server picks the real start instant, starts the clock, and
  // schedules the round's countdown SFX (and the TT start stamp) against it.
  safeOn(ctx, 'start-clock', (seconds: unknown) => {
    if (!isStaff(ctx)) return;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > 3600) return;
    // Multiplayer KD opens the buzzer itself, per question.
    if (!room.kdFlow.isMultiplayer()) {
      session.kdBuzzerOpen = true;
      io.emit('enable-answer-button-kd');
    }
    const position = store.getMatch().position;
    const startsAtMono = timers.startMain(seconds, timers.startDelayFor(position));
    const startsAt = room.time.epoch(startsAtMono);

    const code = timers.sfxCodeFor(position, seconds);
    if (code) {
      session.activeTimedSfx = { code, loop: false, startedAt: startsAt, durationMs: seconds * MS_PER_SECOND };
      timers.playSfxAt(code, startsAtMono);
    }
    if (clockRoundOf(position) === 'TT') {
      const data = store.round('tt').update((d) => {
        d.timerStartTimestamp = startsAt;
      });
      emitRoundUpdate(room, 'tt', data);
    }
  });

  safeOn(ctx, 'play-pause-clock', () => {
    if (!isStaff(ctx)) return;
    timers.togglePause();
  });

  safeOn(ctx, 'time-sync', (_clientSentAt: unknown, ack: unknown) => {
    if (typeof ack !== 'function') return;
    ack(room.time.epoch());
  });

  safeOn(ctx, 'play-sfx', (sfx: unknown, loop?: unknown) => {
    if (!isStaff(ctx)) return;
    if (session.waitingScreenLocked) return;
    if (typeof sfx !== 'string' || sfx.length === 0 || sfx.length > 100) return;
    const isLoop = loop === true;
    const timed = TIMED_SFX_DURATIONS_MS[sfx] !== undefined;
    if (!isLoop && timed && timers.isDuplicateClientSfx(sfx)) return;
    const now = Date.now();
    if (isLoop) {
      session.activeLoopSfx = { code: sfx, loop: true, startedAt: now };
    } else if (timed) {
      session.activeTimedSfx = {
        code: sfx,
        loop: false,
        startedAt: now,
        durationMs: TIMED_SFX_DURATIONS_MS[sfx],
      };
    }
    io.emit('play-sfx', sfx, typeof loop === 'boolean' ? loop : undefined);
  });

  safeOn(ctx, 'video-control', (raw: unknown) => {
    if (!isStaff(ctx)) return;
    if (typeof raw !== 'object' || raw === null) return;
    const { target, action, value } = raw as Partial<VideoControlCommand>;
    if (!target || !VIDEO_TARGETS.includes(target)) return;
    if (!action || !VIDEO_ACTIONS.includes(action)) return;
    const now = Date.now();
    const state = session.applyVideoControl(target, { target, action, value }, now);
    const update: VideoStateUpdate = { target, state, serverTime: now };
    io.emit('video-state', update);
    room.vault.syncVideoScheduler(target, now);
  });

  safeOn(ctx, 'media-preload-status', (raw: unknown) => {
    if (typeof raw !== 'object' || raw === null) return;
    const body = raw as Partial<SeatPreloadReport>;
    const nonNegInt = (v: unknown): v is number =>
      typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1_000_000_000;
    if (
      !nonNegInt(body.manifestVersion) ||
      !nonNegInt(body.loadedAssets) ||
      !nonNegInt(body.totalAssets) ||
      !nonNegInt(body.loadedBytes) ||
      !nonNegInt(body.totalBytes) ||
      !nonNegInt(body.failedAssets) ||
      typeof body.ready !== 'boolean'
    ) {
      return;
    }
    const report: SeatPreloadReport = {
      manifestVersion: body.manifestVersion,
      loadedAssets: Math.min(body.loadedAssets, body.totalAssets),
      totalAssets: body.totalAssets,
      loadedBytes: Math.min(body.loadedBytes, body.totalBytes),
      totalBytes: body.totalBytes,
      ready: body.ready,
      failedAssets: body.failedAssets,
    };
    if (identity.roleId === Role.Player && identity.index !== undefined) {
      room.vault.reportPlayerPreload(identity.index, report);
    } else if (identity.roleId === Role.Viewer) {
      room.vault.reportViewerPreload(socket.id, report);
    }
  });

  safeOn(ctx, 'soundboard-control', (raw: unknown) => {
    if (!isStaff(ctx)) return;
    if (typeof raw !== 'object' || raw === null) return;
    const { action, clipId, loop, value } = raw as Partial<SoundboardControlCommand>;
    if (!action || !SOUNDBOARD_ACTIONS.includes(action)) return;
    let clipUrl: string | undefined;
    if (action === 'play') {
      if (typeof clipId !== 'string' || clipId.length === 0) return;
      const clip = room.soundboard.get(clipId);
      if (!clip) return;
      clipUrl = room.mediaUrl('soundboard', clip.fileName);
    }
    const now = Date.now();
    const state = session.applySoundboardControl({ action, clipId, loop, value }, clipUrl, now);
    const update: SoundboardStateUpdate = { state, serverTime: now };
    io.emit('soundboard-state', update);
  });
}
