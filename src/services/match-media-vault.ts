import { createCipheriv, createHash, createHmac, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'fs';
import { readFile, rename, unlink, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import {
  MediaChunkKey,
  MediaKeyGrant,
  PreloadAssetEntry,
  PreloadFmp4Asset,
  PreloadFmp4Chunk,
  PreloadManifest,
  PreloadWholeAsset,
  RoomPreloadSummary,
  RoundKind,
  SeatPreloadReport,
  SeatPreloadSummary,
  VideoTarget,
} from '../contracts/game';
import { PLAYER_COUNT, VCNV_PIECE_COUNT } from '../game.rules';
import { GameSessionState } from '../state/game.state';
import { MatchStore } from '../state/match.store';
import { isFfmpegAvailable, ParsedFmp4, transcodeToFmp4 } from './fmp4-parser';
import { MediaStore } from './media.store';
import { safeMimeForFileName } from './media-validation';

export interface VaultChannel {
  emit(event: string, ...args: unknown[]): boolean;
}

type AssetKind = RoundKind | 'obstacle';

interface SourceSpec {
  key: string;
  kind: AssetKind;
  fileName: string;
  sourcePath: string;
  mime: string;
  isVideo: boolean;
}

interface WholeVaultRecord {
  mode: 'whole';
  key: string;
  kind: AssetKind;
  fileName: string;
  assetId: string;
  contentHash: string;
  bundlePath: string;
  keyB64: string;
  manifest: PreloadWholeAsset;
}

interface Fmp4VaultRecord {
  mode: 'fmp4';
  key: string;
  kind: AssetKind;
  fileName: string;
  assetId: string;
  contentHash: string;
  bundlePath: string;
  initKeyB64: string;
  chunkKeysB64: string[];
  manifest: PreloadFmp4Asset;
}

type VaultRecord = WholeVaultRecord | Fmp4VaultRecord;

interface VideoReleaseTracker {
  assetId: string | null;
  releasedChunks: Set<number>;
  timer: ReturnType<typeof setTimeout> | null;
}

/** Seconds ahead of the live playback head for releasing the next fMP4 chunk key. */
const PLAY_LEAD_SEC = 1.5;
/** Debounce window for coalescing room preload progress broadcasts to staff. */
const SUMMARY_BROADCAST_MS = 180;

function encryptAes256Gcm(plaintext: Buffer, key: Buffer, iv: Buffer): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function makeAssetKey(kind: AssetKind, fileName: string): string {
  return `${kind}:${fileName}`;
}

/**
 * Per-room zero-spoiler encrypted media vault + time-gated fMP4 chunk key scheduler.
 *
 * Every question asset (images, audio, VCNV obstacle pieces, videos) is encrypted
 * with a fresh per-room AES-256-GCM key and published under an opaque HMAC assetId
 * so players and viewers can eagerly preload all match bytes ahead of time without
 * learning any round/question mapping or seeing unrevealed media.
 *
 * Videos are additionally transcoded/remuxed via ffmpeg into 2-second keyframe-aligned
 * fMP4 segments, each encrypted with its own independent AES-256-GCM key, and keys
 * are released strictly as the authoritative server playback clock advances.
 */
export class MatchMediaVault {
  private readonly vaultSecret = randomBytes(32);
  private vaultDir: string | null = null;
  private readonly recordsByKey = new Map<string, VaultRecord>();
  private readonly recordsById = new Map<string, VaultRecord>();
  private readonly fmp4CacheByHash = new Map<string, ParsedFmp4>();

  private manifestVersion = 0;
  private packaging = false;
  private rebuildQueued = false;
  private activeRebuild: Promise<void> | null = null;
  private disposed = false;

  private readonly videoTrackers: Record<VideoTarget, VideoReleaseTracker> = {
    tt: { assetId: null, releasedChunks: new Set(), timer: null },
    vd: { assetId: null, releasedChunks: new Set(), timer: null },
  };

  private readonly playerReports: (SeatPreloadSummary | null)[] = Array(PLAYER_COUNT).fill(null);
  private readonly viewerReports = new Map<string, SeatPreloadReport>();
  private summaryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly store: MatchStore,
    private readonly media: MediaStore,
    private readonly session: GameSessionState,
    private readonly publicChannel: VaultChannel,
    private readonly staffChannel: VaultChannel,
  ) {}

  /** Trigger an asynchronous rebuild of the encrypted manifest (coalesced). */
  scheduleRebuild(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.activeRebuild) {
      this.rebuildQueued = true;
      return this.activeRebuild;
    }
    this.activeRebuild = this.runRebuildLoop().finally(() => {
      this.activeRebuild = null;
    });
    return this.activeRebuild;
  }

  /** Wait for any in-flight packaging pass to settle (useful for tests/APIs). */
  async ensureReady(): Promise<void> {
    if (this.activeRebuild) {
      await this.activeRebuild;
      return;
    }
    if (this.manifestVersion === 0) {
      await this.scheduleRebuild();
    }
  }

  /** Opaque, zero-spoiler preload manifest safe for Players and Viewers. */
  getManifest(): PreloadManifest {
    const assets: PreloadAssetEntry[] = [...this.recordsById.values()]
      .map((r) => r.manifest)
      .sort((a, b) => {
        const videoDiff = (a.mode === 'fmp4' ? 1 : 0) - (b.mode === 'fmp4' ? 1 : 0);
        if (videoDiff !== 0) return videoDiff;
        return a.assetId.localeCompare(b.assetId);
      });
    const totalBytes = assets.reduce((sum, item) => sum + item.sizeBytes, 0);
    return {
      version: this.manifestVersion,
      packaging: this.packaging,
      totalBytes,
      assets,
    };
  }

  /** Resolve an encrypted bundle path by opaque `assetId`. */
  resolveEncryptedBundle(assetId: string): { path: string; sizeBytes: number } | null {
    if (!/^[a-f0-9]{32}$/.test(assetId)) return null;
    const rec = this.recordsById.get(assetId);
    if (!rec || !existsSync(rec.bundlePath)) return null;
    return { path: resolve(rec.bundlePath), sizeBytes: rec.manifest.sizeBytes };
  }

  /** True if `(kind, fileName)` is packaged as a time-gated fMP4 video. */
  isChunkedVideo(kind: RoundKind, fileName: string): boolean {
    const rec = this.recordsByKey.get(makeAssetKey(kind, fileName));
    return rec?.mode === 'fmp4';
  }

  /**
   * True when a non-staff client is allowed to hit the raw `/media/:kind/:name`
   * endpoint directly: NEVER for fMP4 videos, and NEVER before the referencing
   * question is currently revealed.
   */
  isRawRoundMediaAllowedForPublic(kind: RoundKind, fileName: string): boolean {
    if (this.isChunkedVideo(kind, fileName)) return false;
    return this.isFileCurrentlyRevealed(kind, fileName);
  }

  /** Build all currently unlocked key grants (sent on connect/reconnect in live-state). */
  getRevealedKeyGrants(now = Date.now()): MediaKeyGrant[] {
    const grants: MediaKeyGrant[] = [];
    const seen = new Set<string>();
    const addWhole = (kind: AssetKind, fileName?: string) => {
      if (!fileName) return;
      const key = makeAssetKey(kind, fileName);
      if (seen.has(key)) return;
      const rec = this.recordsByKey.get(key);
      if (!rec || rec.mode !== 'whole') return;
      seen.add(key);
      grants.push({
        kind,
        fileName,
        assetId: rec.assetId,
        mode: 'whole',
        keyB64: rec.keyB64,
      });
    };

    const addVideo = (target: VideoTarget, kind: RoundKind, fileName?: string) => {
      if (!fileName) return;
      const key = makeAssetKey(kind, fileName);
      if (seen.has(key)) return;
      const rec = this.recordsByKey.get(key);
      if (!rec) return;
      seen.add(key);
      if (rec.mode === 'whole') {
        grants.push({
          kind,
          fileName,
          assetId: rec.assetId,
          mode: 'whole',
          keyB64: rec.keyB64,
        });
        return;
      }
      const tracker = this.videoTrackers[target];
      if (tracker.assetId !== rec.assetId) {
        this.resetVideoTracker(target, rec.assetId);
      }
      this.collectDueChunkIndices(target, rec, now);
      const chunkKeys: MediaChunkKey[] = [...tracker.releasedChunks]
        .sort((a, b) => a - b)
        .map((index) => ({ index, keyB64: rec.chunkKeysB64[index]! }))
        .filter((item) => typeof item.keyB64 === 'string');
      grants.push({
        kind,
        fileName,
        assetId: rec.assetId,
        mode: 'fmp4',
        initKeyB64: rec.initKeyB64,
        chunkKeys,
      });
    };

    // KD active question
    const kdQ = this.session.kdCurrentQuestion;
    if (kdQ?.mediaFile) addWhole('kd', kdQ.mediaFile);

    // VCNV shown/open rows + open obstacle pieces
    const vcnv = this.store.round('vcnv').get();
    for (let i = 0; i < vcnv.questions.length; i++) {
      const q = vcnv.questions[i]!;
      if (q.isShown || q.isOpen || this.session.vcnvCurrentQuestionId === i + 1) {
        addWhole('vcnv', q.imageFile);
        addWhole('vcnv', q.audioFile);
      }
      if (q.isOpen && i < VCNV_PIECE_COUNT && vcnv.obstacle.imagePieceFiles?.[i]) {
        addWhole('obstacle', String(i));
      }
    }

    // TT active question
    const tt = this.store.round('tt').get();
    const ttQ = tt.activeQuestionIndex >= 0 ? tt.questions[tt.activeQuestionIndex] : undefined;
    if (ttQ) {
      addWhole('tt', ttQ.questionImage);
      if (tt.showAnswer) addWhole('tt', ttQ.answerImage);
      if (ttQ.type === 'video' && ttQ.videoFile) {
        addVideo('tt', 'tt', ttQ.videoFile);
      }
    }

    // VD active question
    const vdQ = this.session.vdCurrentQuestion;
    if (vdQ?.mediaFile) {
      if (vdQ.type === 'V') addVideo('vd', 'vd', vdQ.mediaFile);
      else addWhole('vd', vdQ.mediaFile);
    }

    return grants;
  }

  /** Broadcast newly unlocked keys for all currently revealed media to public clients. */
  emitRevealedKeys(now = Date.now()): void {
    const grants = this.getRevealedKeyGrants(now);
    if (grants.length > 0) {
      this.publicChannel.emit('media-keys', grants);
    }
  }

  /**
   * Synchronize the server-side fMP4 chunk key scheduler for `target` ('tt' | 'vd')
   * after any question reveal/clear or `video-control` transition.
   */
  syncVideoScheduler(target: VideoTarget, now = Date.now()): void {
    const tracker = this.videoTrackers[target];
    if (tracker.timer) {
      clearTimeout(tracker.timer);
      tracker.timer = null;
    }

    const active = this.activeVideoFile(target);
    if (!active) {
      tracker.assetId = null;
      tracker.releasedChunks.clear();
      return;
    }

    const rec = this.recordsByKey.get(makeAssetKey(active.kind, active.fileName));
    if (!rec) return;

    if (rec.mode === 'whole') {
      tracker.assetId = rec.assetId;
      tracker.releasedChunks.clear();
      this.publicChannel.emit('media-keys', [
        {
          kind: active.kind,
          fileName: active.fileName,
          assetId: rec.assetId,
          mode: 'whole',
          keyB64: rec.keyB64,
        } satisfies MediaKeyGrant,
      ]);
      return;
    }

    const isNewAsset = tracker.assetId !== rec.assetId;
    if (isNewAsset) {
      this.resetVideoTracker(target, rec.assetId);
    }

    const newlyReleased = this.collectDueChunkIndices(target, rec, now);
    if (isNewAsset || newlyReleased.length > 0) {
      const grant: MediaKeyGrant = {
        kind: active.kind,
        fileName: active.fileName,
        assetId: rec.assetId,
        mode: 'fmp4',
        initKeyB64: rec.initKeyB64,
        chunkKeys: newlyReleased.map((index) => ({ index, keyB64: rec.chunkKeysB64[index]! })),
      };
      this.publicChannel.emit('media-keys', [grant]);
    }

    this.scheduleNextChunkRelease(target, rec, now);
  }

  /** Stop both video chunk schedulers (e.g. match position change or room close). */
  stopVideoSchedulers(): void {
    for (const target of ['tt', 'vd'] as const) {
      const tracker = this.videoTrackers[target];
      if (tracker.timer) {
        clearTimeout(tracker.timer);
        tracker.timer = null;
      }
      tracker.assetId = null;
      tracker.releasedChunks.clear();
    }
  }

  // ------------------------------------------------ Per-seat preload tracking

  reportPlayerPreload(playerIndex: number, report: SeatPreloadReport): void {
    if (playerIndex < 0 || playerIndex >= PLAYER_COUNT) return;
    this.playerReports[playerIndex] = {
      ...report,
      playerIndex,
      connected: this.session.playerSocketIds[playerIndex] !== '',
      updatedAt: Date.now(),
    };
    this.scheduleSummaryBroadcast();
  }

  markPlayerConnection(playerIndex: number, connected: boolean): void {
    if (playerIndex < 0 || playerIndex >= PLAYER_COUNT) return;
    const prev = this.playerReports[playerIndex];
    if (!connected) {
      this.playerReports[playerIndex] = null;
    } else if (prev) {
      prev.connected = true;
      prev.updatedAt = Date.now();
    }
    this.scheduleSummaryBroadcast();
  }

  reportViewerPreload(socketId: string, report: SeatPreloadReport): void {
    this.viewerReports.set(socketId, report);
    this.scheduleSummaryBroadcast();
  }

  removeViewerPreload(socketId: string): void {
    if (this.viewerReports.delete(socketId)) {
      this.scheduleSummaryBroadcast();
    }
  }

  /** Staff-facing summary of per-seat encrypted preload readiness. */
  getPreloadSummary(): RoomPreloadSummary {
    const manifest = this.getManifest();
    const totalAssets = manifest.assets.length;
    const totalBytes = manifest.totalBytes;

    const players: SeatPreloadSummary[] = Array.from({ length: PLAYER_COUNT }, (_, playerIndex) => {
      const connected = this.session.playerSocketIds[playerIndex] !== '';
      const reported = this.playerReports[playerIndex];
      if (reported && reported.manifestVersion === this.manifestVersion) {
        return { ...reported, connected };
      }
      return {
        playerIndex,
        connected,
        manifestVersion: this.manifestVersion,
        loadedAssets: 0,
        totalAssets,
        loadedBytes: 0,
        totalBytes,
        ready: connected && totalAssets === 0 && !this.packaging,
        failedAssets: 0,
        updatedAt: reported?.updatedAt ?? 0,
      };
    });

    let viewersReady = 0;
    for (const report of this.viewerReports.values()) {
      if (report.manifestVersion === this.manifestVersion && report.ready) {
        viewersReady++;
      }
    }

    return {
      manifestVersion: this.manifestVersion,
      packaging: this.packaging,
      totalAssets,
      totalBytes,
      players,
      viewersReady,
      viewersTotal: this.viewerReports.size,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.stopVideoSchedulers();
    if (this.summaryTimer) {
      clearTimeout(this.summaryTimer);
      this.summaryTimer = null;
    }
    this.fmp4CacheByHash.clear();
  }

  // ----------------------------------------------------------------- Internals

  private async runRebuildLoop(): Promise<void> {
    do {
      this.rebuildQueued = false;
      this.packaging = true;
      this.scheduleSummaryBroadcast();
      try {
        await this.rebuildOnce();
      } finally {
        this.packaging = false;
      }
    } while (this.rebuildQueued && !this.disposed);

    if (!this.disposed) {
      this.publicChannel.emit('media-manifest-version', {
        version: this.manifestVersion,
        packaging: false,
      });
      // Immediately push any newly packaged keys for currently revealed media.
      this.emitRevealedKeys();
      this.syncVideoScheduler('tt');
      this.syncVideoScheduler('vd');
      this.scheduleSummaryBroadcast();
    }
  }

  private ensureVaultDir(): string {
    if (!this.vaultDir) {
      this.vaultDir = this.media.vaultDir();
      this.cleanStaleFiles(new Set());
    }
    return this.vaultDir;
  }

  private async rebuildOnce(): Promise<void> {
    const specs = this.collectSourceSpecs();
    if (specs.length === 0 && this.recordsByKey.size === 0) {
      if (this.manifestVersion === 0) this.manifestVersion = 1;
      return;
    }
    const vaultDir = this.ensureVaultDir();
    const ffmpegOk = specs.some((s) => s.isVideo) ? await isFfmpegAvailable() : false;
    const nextByKey = new Map<string, VaultRecord>();
    const nextById = new Map<string, VaultRecord>();
    const keepFiles = new Set<string>();
    let changed = false;

    for (const spec of specs) {
      if (this.disposed) return;
      let rawBytes: Buffer;
      try {
        rawBytes = await readFile(spec.sourcePath);
      } catch {
        continue;
      }
      const contentHash = createHash('sha256').update(rawBytes).digest('hex');
      const existing = this.recordsByKey.get(spec.key);
      if (
        existing &&
        existing.contentHash === contentHash &&
        existsSync(existing.bundlePath) &&
        (!spec.isVideo || !ffmpegOk || existing.mode === 'fmp4')
      ) {
        nextByKey.set(spec.key, existing);
        nextById.set(existing.assetId, existing);
        keepFiles.add(`${existing.assetId}.enc`);
        continue;
      }

      const assetId = createHmac('sha256', this.vaultSecret)
        .update(`${spec.kind}:${spec.fileName}:${contentHash}`)
        .digest()
        .subarray(0, 16)
        .toString('hex');
      const bundlePath = join(vaultDir, `${assetId}.enc`);

      let record: VaultRecord | null = null;
      if (spec.isVideo && ffmpegOk) {
        try {
          record = await this.packageFmp4(spec, assetId, contentHash, bundlePath);
        } catch {
          // Fall back cleanly to whole-asset encryption if ffmpeg rejects an exotic stream.
          record = null;
        }
      }
      if (!record) {
        record = await this.packageWhole(spec, rawBytes, assetId, contentHash, bundlePath);
      }

      nextByKey.set(spec.key, record);
      nextById.set(record.assetId, record);
      keepFiles.add(`${record.assetId}.enc`);
      changed = true;
    }

    if (nextByKey.size !== this.recordsByKey.size) {
      changed = true;
    } else {
      for (const key of this.recordsByKey.keys()) {
        if (!nextByKey.has(key)) {
          changed = true;
          break;
        }
      }
    }

    this.recordsByKey.clear();
    this.recordsById.clear();
    for (const [k, v] of nextByKey) this.recordsByKey.set(k, v);
    for (const [id, v] of nextById) this.recordsById.set(id, v);
    this.cleanStaleFiles(keepFiles);

    if (changed || this.manifestVersion === 0) {
      this.manifestVersion++;
    }
  }

  private async packageWhole(
    spec: SourceSpec,
    rawBytes: Buffer,
    assetId: string,
    contentHash: string,
    bundlePath: string,
  ): Promise<WholeVaultRecord> {
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const encrypted = encryptAes256Gcm(rawBytes, key, iv);
    await writeFileAtomic(bundlePath, encrypted);
    return {
      mode: 'whole',
      key: spec.key,
      kind: spec.kind,
      fileName: spec.fileName,
      assetId,
      contentHash,
      bundlePath,
      keyB64: key.toString('base64'),
      manifest: {
        assetId,
        mode: 'whole',
        mime: spec.mime,
        sizeBytes: encrypted.length,
        ivB64: iv.toString('base64'),
      },
    };
  }

  private async packageFmp4(
    spec: SourceSpec,
    assetId: string,
    contentHash: string,
    bundlePath: string,
  ): Promise<Fmp4VaultRecord> {
    let parsed = this.fmp4CacheByHash.get(contentHash);
    if (!parsed) {
      const tmpOut = join(this.ensureVaultDir(), `.tmp-${assetId}-${Date.now()}.fmp4`);
      try {
        parsed = await transcodeToFmp4(spec.sourcePath, tmpOut);
        this.fmp4CacheByHash.set(contentHash, parsed);
      } finally {
        await unlink(tmpOut).catch(() => undefined);
      }
    }

    const parts: Buffer[] = [];
    let offset = 0;

    const initKey = randomBytes(32);
    const initIv = randomBytes(12);
    const encInit = encryptAes256Gcm(parsed.initSegment, initKey, initIv);
    parts.push(encInit);
    const initMeta = { offset, length: encInit.length, ivB64: initIv.toString('base64') };
    offset += encInit.length;

    const chunkKeysB64: string[] = [];
    const chunksMeta: PreloadFmp4Chunk[] = [];
    for (const chunk of parsed.chunks) {
      const chunkKey = randomBytes(32);
      const chunkIv = randomBytes(12);
      const encChunk = encryptAes256Gcm(chunk.bytes, chunkKey, chunkIv);
      parts.push(encChunk);
      chunkKeysB64.push(chunkKey.toString('base64'));
      chunksMeta.push({
        index: chunk.index,
        offset,
        length: encChunk.length,
        startSec: chunk.startSec,
        endSec: chunk.endSec,
        ivB64: chunkIv.toString('base64'),
      });
      offset += encChunk.length;
    }

    const bundle = Buffer.concat(parts);
    await writeFileAtomic(bundlePath, bundle);

    return {
      mode: 'fmp4',
      key: spec.key,
      kind: spec.kind,
      fileName: spec.fileName,
      assetId,
      contentHash,
      bundlePath,
      initKeyB64: initKey.toString('base64'),
      chunkKeysB64,
      manifest: {
        assetId,
        mode: 'fmp4',
        mime: parsed.mime,
        sizeBytes: bundle.length,
        durationSec: parsed.durationSec,
        init: initMeta,
        chunks: chunksMeta,
      },
    };
  }

  private collectSourceSpecs(): SourceSpec[] {
    const specs: SourceSpec[] = [];
    const seen = new Set<string>();

    const addRoundFile = (kind: RoundKind, fileName?: string, forceVideo = false) => {
      if (!fileName) return;
      const key = makeAssetKey(kind, fileName);
      if (seen.has(key)) return;
      const sourcePath = this.media.resolve(kind, fileName);
      if (!sourcePath) return;
      const mime = safeMimeForFileName(sourcePath);
      if (!mime) return;
      seen.add(key);
      specs.push({
        key,
        kind,
        fileName,
        sourcePath,
        mime,
        isVideo: forceVideo || mime.startsWith('video/'),
      });
    };

    const kd = this.store.round('kd').get();
    for (const pool of kd.questions.singleplayer) {
      for (const q of pool) addRoundFile('kd', q.mediaFile);
    }
    for (const q of kd.questions.multiplayer) addRoundFile('kd', q.mediaFile);

    const vcnv = this.store.round('vcnv').get();
    for (const q of vcnv.questions) {
      addRoundFile('vcnv', q.imageFile);
      addRoundFile('vcnv', q.audioFile);
    }
    const pieces = vcnv.obstacle.imagePieceFiles ?? [];
    for (let i = 0; i < Math.min(pieces.length, VCNV_PIECE_COUNT); i++) {
      const pieceFile = pieces[i];
      if (!pieceFile) continue;
      const sourcePath = this.media.resolveObstaclePiece(pieceFile);
      if (!sourcePath) continue;
      const mime = safeMimeForFileName(sourcePath);
      if (!mime) continue;
      const key = makeAssetKey('obstacle', String(i));
      if (seen.has(key)) continue;
      seen.add(key);
      specs.push({
        key,
        kind: 'obstacle',
        fileName: String(i),
        sourcePath,
        mime,
        isVideo: false,
      });
    }

    const tt = this.store.round('tt').get();
    for (const q of tt.questions) {
      addRoundFile('tt', q.questionImage);
      addRoundFile('tt', q.answerImage);
      addRoundFile('tt', q.videoFile, true);
    }

    const vd = this.store.round('vd').get();
    for (const pool of vd.questionPools) {
      for (const q of pool) {
        addRoundFile('vd', q.mediaFile, q.type === 'V');
      }
    }

    return specs;
  }

  private isFileCurrentlyRevealed(kind: RoundKind, fileName: string): boolean {
    if (kind === 'kd') {
      return this.session.kdCurrentQuestion?.mediaFile === fileName;
    }
    if (kind === 'vcnv') {
      const vcnv = this.store.round('vcnv').get();
      return vcnv.questions.some(
        (q, idx) =>
          (q.isShown || q.isOpen || this.session.vcnvCurrentQuestionId === idx + 1) &&
          (q.imageFile === fileName || q.audioFile === fileName),
      );
    }
    if (kind === 'tt') {
      const tt = this.store.round('tt').get();
      const q = tt.activeQuestionIndex >= 0 ? tt.questions[tt.activeQuestionIndex] : undefined;
      if (!q) return false;
      if (q.questionImage === fileName) return true;
      if (tt.showAnswer && q.answerImage === fileName) return true;
      if (q.videoFile === fileName) return true;
      return false;
    }
    if (kind === 'vd') {
      return this.session.vdCurrentQuestion?.mediaFile === fileName;
    }
    return false;
  }

  private activeVideoFile(target: VideoTarget): { kind: RoundKind; fileName: string } | null {
    if (target === 'tt') {
      const tt = this.store.round('tt').get();
      const q = tt.activeQuestionIndex >= 0 ? tt.questions[tt.activeQuestionIndex] : undefined;
      return q?.type === 'video' && q.videoFile ? { kind: 'tt', fileName: q.videoFile } : null;
    }
    const q = this.session.vdCurrentQuestion;
    return q?.type === 'V' && q.mediaFile ? { kind: 'vd', fileName: q.mediaFile } : null;
  }

  private resetVideoTracker(target: VideoTarget, assetId: string): void {
    const tracker = this.videoTrackers[target];
    if (tracker.timer) {
      clearTimeout(tracker.timer);
      tracker.timer = null;
    }
    tracker.assetId = assetId;
    tracker.releasedChunks.clear();
  }

  private currentPlaybackPosSec(target: VideoTarget, now: number): { playing: boolean; posSec: number } {
    const v = this.session.videoOf(target);
    if (v.playing && v.startedAt !== null) {
      return { playing: true, posSec: v.positionSec + Math.max(0, (now - v.startedAt) / 1000) };
    }
    return { playing: false, posSec: v.positionSec };
  }

  /** Unlock every chunk due at `now` and return newly unlocked indices. */
  private collectDueChunkIndices(
    target: VideoTarget,
    rec: Fmp4VaultRecord,
    now: number,
  ): number[] {
    const tracker = this.videoTrackers[target];
    const { playing, posSec } = this.currentPlaybackPosSec(target, now);
    const newlyReleased: number[] = [];

    // Before Play is pressed at position 0, withhold all media chunks so frame 0 stays hidden.
    if (!playing && posSec <= 0) {
      return newlyReleased;
    }

    const chunks = rec.manifest.chunks;
    if (chunks.length === 0) return newlyReleased;

    const currentIdx = findChunkIndexAt(chunks, posSec);
    if (!playing) {
      // Admin seeked while paused: release only the single chunk containing `posSec`.
      if (currentIdx >= 0 && !tracker.releasedChunks.has(currentIdx)) {
        tracker.releasedChunks.add(currentIdx);
        newlyReleased.push(currentIdx);
      }
      return newlyReleased;
    }

    // Playing: release the active chunk and any chunk starting within PLAY_LEAD_SEC ahead.
    const horizon = posSec + PLAY_LEAD_SEC;
    for (let i = Math.max(0, currentIdx); i < chunks.length; i++) {
      const chunk = chunks[i]!;
      if (i === currentIdx || chunk.startSec <= horizon) {
        if (!tracker.releasedChunks.has(chunk.index)) {
          tracker.releasedChunks.add(chunk.index);
          newlyReleased.push(chunk.index);
        }
      } else {
        break;
      }
    }
    return newlyReleased;
  }

  private scheduleNextChunkRelease(target: VideoTarget, rec: Fmp4VaultRecord, now: number): void {
    const tracker = this.videoTrackers[target];
    if (tracker.timer) {
      clearTimeout(tracker.timer);
      tracker.timer = null;
    }
    const { playing, posSec } = this.currentPlaybackPosSec(target, now);
    if (!playing) return;

    const chunks = rec.manifest.chunks;
    const currentIdx = Math.max(0, findChunkIndexAt(chunks, posSec));
    const nextChunk = chunks.find(
      (c, idx) => idx >= currentIdx && !tracker.releasedChunks.has(c.index),
    );
    if (!nextChunk) return;

    const releaseAtPosSec = Math.max(0, nextChunk.startSec - PLAY_LEAD_SEC);
    const delayMs = Math.max(25, Math.ceil((releaseAtPosSec - posSec) * 1000));
    tracker.timer = setTimeout(() => {
      tracker.timer = null;
      if (this.disposed) return;
      this.syncVideoScheduler(target, Date.now());
    }, delayMs);
    tracker.timer.unref?.();
  }

  private scheduleSummaryBroadcast(): void {
    if (this.disposed || this.summaryTimer) return;
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = null;
      if (this.disposed) return;
      this.staffChannel.emit('media-preload-summary', this.getPreloadSummary());
    }, SUMMARY_BROADCAST_MS);
    this.summaryTimer.unref?.();
  }

  private cleanStaleFiles(keepFiles: Set<string>): void {
    if (!this.vaultDir) return;
    if (!existsSync(this.vaultDir)) {
      mkdirSync(this.vaultDir, { recursive: true });
      return;
    }
    try {
      for (const entry of readdirSync(this.vaultDir)) {
        if (entry.startsWith('.tmp-')) continue;
        if (!keepFiles.has(entry)) {
          rmSync(join(this.vaultDir, entry), { force: true });
        }
      }
    } catch {
      // Best-effort cleanup.
    }
  }
}

function findChunkIndexAt(chunks: readonly PreloadFmp4Chunk[], posSec: number): number {
  if (chunks.length === 0) return -1;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    if (posSec < chunk.endSec) return i;
  }
  return chunks.length - 1;
}

async function writeFileAtomic(targetPath: string, data: Buffer): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, data);
  await rename(tmpPath, targetPath);
}
