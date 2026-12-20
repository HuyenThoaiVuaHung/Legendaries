/**
 * Canonical game contracts, shared verbatim with the Legion frontend
 * (mirrored at Legion/src/app/core/contracts/game.ts — keep in sync).
 *
 * Index convention: every player reference is a 0-based index into
 * MatchState.players. Player.id remains the 1-based display number.
 */

export const ROUND_KINDS = ['kd', 'vcnv', 'tt', 'vd', 'chp'] as const;
export type RoundKind = (typeof ROUND_KINDS)[number];

export const MATCH_POSITIONS = [
  'H',
  'KD',
  'VCNV_Q',
  'VCNV_A',
  'TT_Q',
  'TT_A',
  'VD',
  'CHP',
  'PNTS',
] as const;
export type MatchPosition = (typeof MATCH_POSITIONS)[number];

export interface Player {
  /** 1-based display number, not an array index. */
  id: number;
  name: string;
  score: number;
  isReady: boolean;
}

export interface MatchState {
  matchName: string;
  position: MatchPosition;
  players: Player[];
  /** Paths of the per-round data files, relative to the server root. */
  roundFiles: Record<RoundKind, string>;
  /** Seconds left on the paused main clock; 0 when nothing is paused. */
  pausedTimerSeconds: number;
}

// ---------------------------------------------------------------- KD (Khởi động)

export type KdGamemode = 'S' | 'M';
/** N: plain text, P: picture, A: audio. */
export type KdQuestionType = 'N' | 'P' | 'A';

export interface KdQuestion {
  question: string;
  answer: string;
  type: KdQuestionType;
  mediaFile?: string;
}

export interface KdRound {
  questions: {
    /** One pool per player, in player-index order. */
    singleplayer: KdQuestion[][];
    multiplayer: KdQuestion[];
  };
  gamemode: KdGamemode;
  /** Player currently on the podium in singleplayer mode. */
  activePlayerIndex: number;
}

// ------------------------------------------------- VCNV (Vượt chướng ngại vật)

/** HN: horizontal row, HN_S: special row. */
export type VcnvQuestionType = 'HN' | 'HN_S';

export interface VcnvQuestion {
  id: number;
  type: VcnvQuestionType;
  value: number;
  isOpen: boolean;
  isShown: boolean;
  question: string;
  answer: string;
  imageFile?: string;
  audioFile?: string;
}

export interface VcnvObstacle {
  question: string;
  answer: string;
  value: number;
  imageFile?: string;
  /**
   * The five reveal-piece files cut from imageFile ([corner1..corner4, center]);
   * piece i is served to clients only once its row is open, so the uncut image
   * never leaks early.
   */
  imagePieceFiles?: string[];
}

export interface PlayerAnswer {
  answer: string;
  correct: boolean;
}

export interface ObstacleBuzz {
  playerIndex: number;
  timestamp: number;
  readableTime: string;
  /** Server ms from the clock's real start to arrival; ranking key when present. */
  elapsedMs?: number;
}

export interface VcnvRound {
  questions: VcnvQuestion[];
  obstacle: VcnvObstacle;
  playerAnswers: PlayerAnswer[];
  showResults: boolean;
  disabledPlayers: number[];
  openRowCount: number;
  obstacleBuzzes: ObstacleBuzz[];
}

// ---------------------------------------------------------------- TT (Tăng tốc)

export type TtQuestionType = 'image' | 'video';

export interface TtQuestion {
  id: number;
  question: string;
  answer: string;
  type: TtQuestionType;
  questionImage?: string;
  answerImage?: string;
  videoFile?: string;
}

export interface TtAnswer {
  playerIndex: number;
  answer: string;
  timestamp: number;
  readableTime: string;
  correct: boolean;
  /** Server ms from the clock's real start to arrival; ranking key when present. */
  elapsedMs?: number;
}

export interface TtRound {
  questions: TtQuestion[];
  playerAnswers: TtAnswer[];
  showResults: boolean;
  activeQuestionIndex: number;
  showAnswer: boolean;
  timerStartTimestamp: number;
}

// ----------------------------------------------------------------- VD (Về đích)

/** N: plain text, I: image, A: audio, V: video. */
export type VdQuestionType = 'N' | 'I' | 'A' | 'V';

export interface VdQuestion {
  value: number;
  type: VdQuestionType;
  question: string;
  answer: string;
  mediaFile?: string;
}

export interface VdRound {
  /** One pool per player, in player-index order. */
  questionPools: VdQuestion[][];
  activePlayerIndex: number;
  isQuestionPickerShown: boolean;
  pickedQuestions: boolean[];
  /** Ngôi sao hy vọng — doubles the active question's stakes. */
  hopeStarActive: boolean;
}

// --------------------------------------------------- CHP (Câu hỏi phụ, tiebreak)

export interface ChpQuestion {
  question: string;
  answer: string;
}

export interface ChpRound {
  questions: ChpQuestion[];
  /** True once a player has used their tiebreak attempt. */
  playedPlayers: boolean[];
}

// ------------------------------------------------------------------- Round map

export interface RoundDataMap {
  kd: KdRound;
  vcnv: VcnvRound;
  tt: TtRound;
  vd: VdRound;
  chp: ChpRound;
}

export type RoundData = RoundDataMap[RoundKind];

// ------------------------------------------------------------------ Live state

export interface ActiveAudioState {
  code: string;
  loop: boolean;
  /** Server epoch ms when this audio track started. */
  startedAt: number;
  /** Optional nominal duration in ms for non-looping timed tracks. */
  durationMs?: number;
}

export type VideoTarget = 'tt' | 'vd';

export interface VideoPlaybackState {
  playing: boolean;
  /** Server epoch ms when playback last started/resumed; null when paused. */
  startedAt: number | null;
  /** Video timestamp in seconds when paused or last seeked/restarted. */
  positionSec: number;
  /** Normalized volume in [0, 1]. */
  volume: number;
  muted: boolean;
  /** Remote fullscreen stage mode (applied to viewer screens). */
  fullscreen: boolean;
}

export type VideoControlAction =
  | 'play'
  | 'pause'
  | 'toggle'
  | 'restart'
  | 'seek'
  | 'volume'
  | 'mute'
  | 'fullscreen';

export interface VideoControlCommand {
  target: VideoTarget;
  action: VideoControlAction;
  /** Seconds for 'seek', [0..1] for 'volume', boolean for 'mute'/'fullscreen'. */
  value?: number | boolean;
}

export interface VideoStateUpdate {
  target: VideoTarget;
  state: VideoPlaybackState;
  serverTime: number;
}

export interface SoundboardClip {
  id: string;
  name: string;
  fileName: string;
  url: string;
  sizeBytes: number;
  createdAt: number;
}

export interface SoundboardPlaybackState {
  clipId: string | null;
  url: string | null;
  playing: boolean;
  loop: boolean;
  /** Normalized volume in [0, 1]. */
  volume: number;
  muted: boolean;
  /** Server epoch ms when playback started; null when stopped. */
  startedAt: number | null;
}

export type SoundboardControlAction = 'play' | 'stop' | 'loop' | 'volume' | 'mute';

export interface SoundboardControlCommand {
  action: SoundboardControlAction;
  clipId?: string;
  loop?: boolean;
  /** Normalized [0..1] for 'volume', boolean for 'mute' or 'loop'. */
  value?: number | boolean;
}

export interface SoundboardStateUpdate {
  state: SoundboardPlaybackState;
  serverTime: number;
}

// -------------------------------------------------- Encrypted preload & MSE fMP4

export type PreloadAssetMode = 'whole' | 'fmp4';

export interface PreloadFmp4Part {
  offset: number;
  length: number;
  ivB64: string;
}

export interface PreloadFmp4Chunk extends PreloadFmp4Part {
  index: number;
  startSec: number;
  endSec: number;
}

export interface PreloadWholeAsset {
  assetId: string;
  mode: 'whole';
  mime: string;
  sizeBytes: number;
  ivB64: string;
}

export interface PreloadFmp4Asset {
  assetId: string;
  mode: 'fmp4';
  mime: string;
  sizeBytes: number;
  durationSec: number;
  init: PreloadFmp4Part;
  chunks: PreloadFmp4Chunk[];
}

export type PreloadAssetEntry = PreloadWholeAsset | PreloadFmp4Asset;

export interface PreloadManifest {
  version: number;
  /** True while the server is still packaging/transcoding media in the background. */
  packaging: boolean;
  totalBytes: number;
  assets: PreloadAssetEntry[];
}

export interface MediaChunkKey {
  index: number;
  keyB64: string;
}

/**
 * Released to public clients when a question/obstacle piece is revealed, or
 * incrementally per chunk as an fMP4 video plays.
 */
export interface MediaKeyGrant {
  kind: RoundKind | 'obstacle';
  fileName: string;
  assetId: string;
  mode: PreloadAssetMode;
  /** Present for mode === 'whole'. */
  keyB64?: string;
  /** Present for mode === 'fmp4' once the init segment is unlocked. */
  initKeyB64?: string;
  /** Present for mode === 'fmp4': newly unlocked or cumulative chunk keys. */
  chunkKeys?: MediaChunkKey[];
}

export interface SeatPreloadReport {
  manifestVersion: number;
  loadedAssets: number;
  totalAssets: number;
  loadedBytes: number;
  totalBytes: number;
  ready: boolean;
  failedAssets: number;
}

export interface SeatPreloadSummary extends SeatPreloadReport {
  playerIndex: number;
  connected: boolean;
  updatedAt: number;
}

export interface RoomPreloadSummary {
  manifestVersion: number;
  packaging: boolean;
  totalAssets: number;
  totalBytes: number;
  players: SeatPreloadSummary[];
  viewersReady: number;
  viewersTotal: number;
}

/**
 * Ephemeral in-memory match state snapshotted for reconnecting, refreshing, or
 * late-joining clients. Sensitive fields (e.g. active question answers) are
 * stripped for non-staff roles by `buildLiveStateSnapshot`.
 */
export interface LiveStateSnapshot {
  /** Server epoch ms when this snapshot was built (avoids client clock skew). */
  serverTime: number;
  timers: Record<TimerId, CountdownView>;
  activeLoopSfx: ActiveAudioState | null;
  activeTimedSfx: ActiveAudioState | null;
  /** When true, players and viewers are held on the waiting screen regardless of match position. */
  waitingScreenLocked: boolean;
  soundboard: SoundboardPlaybackState;
  kd: {
    question: KdQuestion | null;
    previousAnswer: string | null;
    turnPlayerIndex: number;
    buzzerOpen: boolean;
    maxQuestionCount: number;
    currentQuestionNo: number;
    decisionTimerOwner: 'none' | 'admin' | 'player';
    decisionRemaining: number;
    flow: KdFlowState;
  };
  vcnv: {
    question: VcnvQuestion | null;
    highlightedQuestionId: number | null;
  };
  tt: {
    question: TtQuestion | null;
    videoPlaying: boolean;
    videoStartedAt: number | null;
    video: VideoPlaybackState;
  };
  vd: {
    question: VdQuestion | null;
    stealingPlayerIndex: number;
    stealWindowOpen: boolean;
    stealRemaining: number;
    videoPlaying: boolean;
    videoStartedAt: number | null;
    video: VideoPlaybackState;
  };
  chp: {
    question: ChpQuestion | null;
    turnPlayerIndex: number;
    buzzerOpen: boolean;
  };
  /** Currently unlocked media decryption keys for non-staff clients. */
  mediaKeys?: MediaKeyGrant[];
  /** Per-seat encrypted preload progress summary (staff only). */
  preload?: RoomPreloadSummary;
}

// ------------------------------------------------------------------ Clocks

/** Every server-side countdown a room owns. */
export type TimerId = 'main' | 'kdDecision' | 'vdSteal';

export type CountdownStatus = 'idle' | 'pending' | 'running' | 'paused' | 'expired' | 'stopped';

/**
 * Wire view of one countdown, sent as the 'clock-state' event on every
 * transition (never per tick). Clients render locally from `deadline`
 * corrected by the 'time-sync' offset.
 */
export interface CountdownView {
  id: TimerId;
  status: CountdownStatus;
  durationMs: number;
  /** Exact remainder at `serverTime`; frozen while paused, 0 when idle/expired/stopped. */
  remainingMs: number;
  /** Server epoch ms the current run begins (in the future while pending). */
  startsAt: number | null;
  /** Server epoch ms of expiry while pending/running; null otherwise. */
  deadline: number | null;
  /** Server epoch ms when this view was built. */
  serverTime: number;
  /** Increases on every transition of this timer; drop views older than the last seen. */
  seq: number;
  /** Decision windows only: who the window belongs to. */
  owner?: 'admin' | 'player';
}

// ------------------------------------------------------- KD multiplayer flow

/** Server-owned phase of the current multiplayer KD question. */
export type KdPhase = 'idle' | 'reading' | 'buzzWindow' | 'answering' | 'awaitingMark' | 'resolved';

/** What happens when the answer (or buzz) window expires. */
export type KdTimeUpMode = 'manual' | 'autoWrong';

/** How the multiplayer KD buzzer opens after a question goes out. */
export type KdBuzzArmMode = 'auto' | 'manual';

export type KdVerdict = 'correct' | 'wrong' | 'noAnswer';

/** Payload of 'correct-mark-kd' / 'wrong-mark-kd' / 'no-answer-kd' (admin to server). */
export interface KdMarkCommand {
  questionSeq: number;
  /** NO_PLAYER (-1) only for 'no-answer-kd' when nobody buzzed. */
  playerIndex: number;
}

export type KdMarkRejectReason = 'stale-question' | 'wrong-player' | 'bad-phase' | 'nothing-to-undo';

/** 'kd-mark-rejected', sent only to the admin socket whose command was refused. */
export interface KdMarkRejected {
  reason: KdMarkRejectReason;
  questionSeq: number;
  turnPlayerIndex: number;
}

/** 'kd-resolved', broadcast when a question is graded (manually or automatically). */
export interface KdResolved {
  questionSeq: number;
  playerIndex: number;
  verdict: KdVerdict;
  auto: boolean;
  /** Score change applied to playerIndex, so undo can reverse it exactly. */
  scoreDelta: number;
}

/** 'kd-phase', broadcast on every phase change; also LiveStateSnapshot.kd.flow. */
export interface KdFlowState {
  phase: KdPhase;
  /** Increases on every 'broadcast-kd-question'. */
  questionSeq: number;
  turnPlayerIndex: number;
  /** Most recent grade, undoable until the next grade. */
  lastMark: KdResolved | null;
  timeUpMode: KdTimeUpMode;
  buzzArmMode: KdBuzzArmMode;
  /** Epoch ms when the buzzer auto-opens (staff-only; null for public or manual mode). */
  armDeadlineAt: number | null;
}
