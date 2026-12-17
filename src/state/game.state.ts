import {
  ActiveAudioState,
  ChpQuestion,
  KdQuestion,
  SoundboardControlCommand,
  SoundboardPlaybackState,
  VdQuestion,
  VideoControlCommand,
  VideoPlaybackState,
  VideoTarget,
} from '../contracts/game';
import { PLAYER_COUNT } from '../game.rules';

export const NO_PLAYER = -1;

function createVideoState(muted: boolean): VideoPlaybackState {
  return {
    playing: false,
    startedAt: null,
    positionSec: 0,
    volume: 1,
    muted,
    fullscreen: false,
  };
}

function createSoundboardState(): SoundboardPlaybackState {
  return {
    clipId: null,
    url: null,
    playing: false,
    loop: false,
    volume: 1,
    muted: false,
    startedAt: null,
  };
}

/**
 * Ephemeral per-match session state: everything that lives only while the
 * server runs and is never persisted. One instance per room.
 */
export class GameSessionState {
  /** socket.id per player index; '' when that player is not connected. */
  readonly playerSocketIds: string[] = Array(PLAYER_COUNT).fill('');

  /** Active looping SFX (e.g. KD_60S) and timed countdown track (e.g. TT_30S). */
  activeLoopSfx: ActiveAudioState | null = null;
  activeTimedSfx: ActiveAudioState | null = null;

  /** Holds players and viewers on the waiting screen while staff inspect rounds. */
  waitingScreenLocked = false;

  /** Active custom soundboard playback state for the room. */
  soundboard: SoundboardPlaybackState = createSoundboardState();

  /** KD: player index currently holding the buzzer turn. */
  kdTurnPlayerIndex = NO_PLAYER;
  kdBuzzerOpen = false;
  kdMaxQuestionCount = 0;
  kdCurrentQuestionNo = 0;
  /** KD: question currently on screen and the previous question's answer. */
  kdCurrentQuestion: KdQuestion | null = null;
  kdPreviousAnswer: string | null = null;

  /** VCNV: currently broadcast/highlighted 1-based row id, if any. */
  vcnvCurrentQuestionId: number | null = null;
  vcnvHighlightedQuestionId: number | null = null;

  /** TT: video playback state for video questions (muted by default). */
  ttVideo: VideoPlaybackState = createVideoState(true);

  /** VD: player index that pressed the steal button. */
  vdStealingPlayerIndex = NO_PLAYER;
  vdStealWindowOpen = false;
  vdHopeStarPenalized = false;
  /** VD: the question currently on screen, set by 'broadcast-vd-question'. */
  vdCurrentQuestion?: VdQuestion;
  vdVideo: VideoPlaybackState = createVideoState(false);

  /** CHP: player index holding the tiebreak turn. */
  chpTurnPlayerIndex = NO_PLAYER;
  chpBuzzerOpen = false;
  chpCurrentQuestion: ChpQuestion | null = null;
  chpPlayedPlayers: boolean[] = Array(PLAYER_COUNT).fill(false);

  videoOf(target: VideoTarget): VideoPlaybackState {
    return target === 'tt' ? this.ttVideo : this.vdVideo;
  }

  /** Reset playback & fullscreen when switching questions or rounds; keeps volume/mute. */
  resetVideoPlayback(target: VideoTarget): VideoPlaybackState {
    const v = this.videoOf(target);
    v.playing = false;
    v.startedAt = null;
    v.positionSec = 0;
    v.fullscreen = false;
    return { ...v };
  }

  applyVideoControl(target: VideoTarget, cmd: VideoControlCommand, now = Date.now()): VideoPlaybackState {
    const v = this.videoOf(target);
    const currentPos = () =>
      v.playing && v.startedAt !== null
        ? v.positionSec + Math.max(0, (now - v.startedAt) / 1000)
        : v.positionSec;

    switch (cmd.action) {
      case 'play':
        if (!v.playing) {
          v.playing = true;
          v.startedAt = now;
        }
        break;
      case 'pause':
        if (v.playing) {
          v.positionSec = currentPos();
          v.playing = false;
          v.startedAt = null;
        }
        break;
      case 'toggle':
        if (v.playing) {
          v.positionSec = currentPos();
          v.playing = false;
          v.startedAt = null;
        } else {
          v.playing = true;
          v.startedAt = now;
        }
        break;
      case 'restart':
        v.positionSec = 0;
        v.playing = true;
        v.startedAt = now;
        break;
      case 'seek':
        if (typeof cmd.value === 'number' && Number.isFinite(cmd.value) && cmd.value >= 0) {
          v.positionSec = cmd.value;
          if (v.playing) v.startedAt = now;
        }
        break;
      case 'volume':
        if (typeof cmd.value === 'number' && Number.isFinite(cmd.value)) {
          v.volume = Math.min(1, Math.max(0, cmd.value));
          if (v.volume > 0 && v.muted) v.muted = false;
        }
        break;
      case 'mute':
        v.muted = typeof cmd.value === 'boolean' ? cmd.value : !v.muted;
        break;
      case 'fullscreen':
        v.fullscreen = typeof cmd.value === 'boolean' ? cmd.value : !v.fullscreen;
        break;
    }
    return { ...v };
  }

  applySoundboardControl(
    cmd: SoundboardControlCommand,
    clipUrl?: string,
    now = Date.now(),
  ): SoundboardPlaybackState {
    const s = this.soundboard;
    switch (cmd.action) {
      case 'play':
        if (cmd.clipId && clipUrl) {
          s.clipId = cmd.clipId;
          s.url = clipUrl;
          s.playing = true;
          if (typeof cmd.loop === 'boolean') s.loop = cmd.loop;
          s.startedAt = now;
        }
        break;
      case 'stop':
        s.clipId = null;
        s.url = null;
        s.playing = false;
        s.startedAt = null;
        break;
      case 'loop':
        s.loop = typeof cmd.value === 'boolean' ? cmd.value : !s.loop;
        break;
      case 'volume':
        if (typeof cmd.value === 'number' && Number.isFinite(cmd.value)) {
          s.volume = Math.min(1, Math.max(0, cmd.value));
          if (s.volume > 0 && s.muted) s.muted = false;
        }
        break;
      case 'mute':
        s.muted = typeof cmd.value === 'boolean' ? cmd.value : !s.muted;
        break;
    }
    return { ...s };
  }

  playerIndexOf(socketId: string): number {
    return this.playerSocketIds.indexOf(socketId);
  }

  isPlayer(socketId: string): boolean {
    return this.playerIndexOf(socketId) !== NO_PLAYER;
  }
}
