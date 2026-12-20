import { Server } from 'socket.io';
import { API_PATHS, RoomLink, RoomSecrets, SpectatorMode } from '../contracts/api';
import { RoundKind } from '../contracts/game';
import { GameRules } from '../game.rules';
import { KdFlow } from '../services/kd-flow';
import { LegionFileService } from '../services/legion-file.service';
import { MatchMediaVault } from '../services/match-media-vault';
import { MediaStore } from '../services/media.store';
import { SoundboardStore } from '../services/soundboard.store';
import { UiConfigStore } from '../services/ui-config.store';
import { RoomTimers } from '../time/room-timers';
import { defaultServerTime, ServerTime } from '../time/server-time';
import { GameSessionState } from '../state/game.state';
import { MatchStore } from '../state/match.store';

/**
 * Where a room broadcasts. `io.to(roomId)` satisfies it, so every existing
 * `io.emit(...)` in the handlers reaches only that room's sockets.
 */
export interface RoomChannel {
  emit(event: string, ...args: unknown[]): boolean;
}

/** Persisted identity of a created room (`<roomsDir>/<id>/room.json`). */
export interface RoomMeta {
  code: string;
  /** Host account that owns the room (created it, or received it). */
  ownerAccountId: string;
  secrets: RoomSecrets;
  spectatorMode: SpectatorMode;
  /** Shown in the public room list (GET /api/rooms/public). */
  listed: boolean;
  links: (RoomLink & { tokenHash: string })[];
  /** The room's live rules; persisted so settings survive a restart. */
  rules: GameRules;
  /** Question bank set this room was created from or last synced with. */
  sourceBankItemId?: string;
  createdAt: number;
  lastActiveAt: number;
}

/** Everything one match owns. One instance per room. */
export class Room {
  readonly channel: RoomChannel;
  readonly staffChannel: RoomChannel;
  readonly publicChannel: RoomChannel;
  readonly session = new GameSessionState();
  readonly timers: RoomTimers;
  readonly kdFlow: KdFlow;
  readonly legionFiles: LegionFileService;
  readonly vault: MatchMediaVault;

  constructor(
    readonly id: string,
    io: Server,
    readonly store: MatchStore,
    readonly media: MediaStore,
    readonly rules: GameRules,
    readonly ui: UiConfigStore,
    readonly soundboard: SoundboardStore,
    /** Absent for the default room, whose secrets live in server config. */
    readonly meta?: RoomMeta,
    readonly time: ServerTime = defaultServerTime,
    private readonly mediaOrigin = '',
  ) {
    this.channel = io.to(id);
    this.staffChannel = io.to(`${id}:staff`);
    this.publicChannel = io.to(`${id}:public`);
    this.timers = new RoomTimers(this.channel, store, this.session, rules, time);
    this.kdFlow = new KdFlow(this.channel, store, this.session, this.timers, rules, time, this.staffChannel, this.publicChannel);
    this.timers.restorePaused();
    this.legionFiles = new LegionFileService(store, media, ui);
    this.vault = new MatchMediaVault(store, media, this.session, this.publicChannel, this.staffChannel);
  }

  /** Record activity for a created room. */
  touch(): void {
    if (this.meta) this.meta.lastActiveAt = Date.now();
  }

  /** Earliest idle or maximum lifetime deadline. */
  expiresAt(idleMs: number, maxMs: number): number | null {
    if (!this.meta) return null;
    return Math.min(this.meta.lastActiveAt + idleMs, this.meta.createdAt + maxMs);
  }

  /** Remaining media storage; the default room and zero quota are unlimited. */
  quotaRemaining(quotaBytes: number): number {
    if (!this.meta || quotaBytes === 0) return Infinity;
    return Math.max(0, quotaBytes - this.media.usageBytes());
  }

  /** Public URL for a media asset stored in this room. */
  mediaUrl(kind: RoundKind | 'misc' | 'soundboard', fileName: string): string {
    const path = this.meta
      ? API_PATHS.roomMediaFile(this.id, kind, fileName)
      : API_PATHS.mediaFile(kind, fileName);
    return this.mediaOrigin ? `${this.mediaOrigin}${path}` : path;
  }

  /** Stop every timer the room owns and flush pending writes; used when closing it. */
  dispose(): void {
    this.timers.dispose();
    this.vault.dispose();
    this.store.flush();
  }
}
