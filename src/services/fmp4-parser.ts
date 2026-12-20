import { execFile } from 'child_process';
import { readFile } from 'fs/promises';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** Target duration in seconds per fMP4 keyframe-aligned chunk. */
export const FMP4_CHUNK_DURATION_SEC = 2;
const FFMPEG_TIMEOUT_MS = 120_000;

export interface ParsedFmp4Chunk {
  index: number;
  bytes: Buffer;
  startSec: number;
  endSec: number;
}

export interface ParsedFmp4 {
  mime: string;
  durationSec: number;
  initSegment: Buffer;
  chunks: ParsedFmp4Chunk[];
}

interface Mp4Box {
  type: string;
  start: number;
  end: number;
  dataStart: number;
}

interface TrackMeta {
  trackId: number;
  handler: string;
  timescale: number;
  defaultSampleDuration: number;
  codec: string | null;
}

let ffmpegAvailablePromise: Promise<boolean> | null = null;

/** Cached probe for `ffmpeg` in PATH (returns false cleanly when absent). */
export function isFfmpegAvailable(): Promise<boolean> {
  if (!ffmpegAvailablePromise) {
    ffmpegAvailablePromise = execFileAsync('ffmpeg', ['-version'], { timeout: 5000 })
      .then(() => true)
      .catch(() => false);
  }
  return ffmpegAvailablePromise;
}

/** Reset cached probe (primarily for tests). */
export function resetFfmpegProbeForTests(): void {
  ffmpegAvailablePromise = null;
}

/**
 * Transcode/remux any supported video file into a 2-second keyframe-aligned
 * fragmented MP4 (H.264 Main + AAC) suitable for MediaSource Extensions.
 */
export async function transcodeToFmp4(inputPath: string, outputPath: string): Promise<ParsedFmp4> {
  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-profile:v',
    'main',
    '-pix_fmt',
    'yuv420p',
    '-vf',
    'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-force_key_frames',
    `expr:gte(t,n_forced*${FMP4_CHUNK_DURATION_SEC})`,
    '-sc_threshold',
    '0',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ac',
    '2',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-frag_duration',
    String(FMP4_CHUNK_DURATION_SEC * 1_000_000),
    '-f',
    'mp4',
    outputPath,
  ];
  await execFileAsync('ffmpeg', args, { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  const bytes = await readFile(outputPath);
  return parseFmp4Buffer(bytes);
}

/** Iterate child ISO BMFF boxes within `[start, end)`. */
function readBoxes(buf: Buffer, start: number, end: number): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    let headerLen = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      const hi = buf.readUInt32BE(offset + 8);
      const lo = buf.readUInt32BE(offset + 12);
      size = hi * 0x100000000 + lo;
      headerLen = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerLen || offset + size > end) break;
    boxes.push({ type, start: offset, end: offset + size, dataStart: offset + headerLen });
    offset += size;
  }
  return boxes;
}

function findBox(buf: Buffer, start: number, end: number, type: string): Mp4Box | undefined {
  return readBoxes(buf, start, end).find((b) => b.type === type);
}

function parseTrack(buf: Buffer, trak: Mp4Box, defaultDurations: Map<number, number>): TrackMeta | null {
  const tkhd = findBox(buf, trak.dataStart, trak.end, 'tkhd');
  const mdia = findBox(buf, trak.dataStart, trak.end, 'mdia');
  if (!tkhd || !mdia) return null;

  const tkhdVersion = buf[tkhd.dataStart] ?? 0;
  const trackIdOffset = tkhd.dataStart + (tkhdVersion === 1 ? 20 : 12);
  if (trackIdOffset + 4 > tkhd.end) return null;
  const trackId = buf.readUInt32BE(trackIdOffset);

  const mdhd = findBox(buf, mdia.dataStart, mdia.end, 'mdhd');
  const hdlr = findBox(buf, mdia.dataStart, mdia.end, 'hdlr');
  if (!mdhd || !hdlr) return null;

  const mdhdVersion = buf[mdhd.dataStart] ?? 0;
  const timescaleOffset = mdhd.dataStart + (mdhdVersion === 1 ? 20 : 12);
  if (timescaleOffset + 4 > mdhd.end) return null;
  const timescale = buf.readUInt32BE(timescaleOffset) || 1;

  const handlerOffset = hdlr.dataStart + 8;
  const handler = handlerOffset + 4 <= hdlr.end ? buf.toString('ascii', handlerOffset, handlerOffset + 4) : '';

  let codec: string | null = null;
  const minf = findBox(buf, mdia.dataStart, mdia.end, 'minf');
  const stbl = minf ? findBox(buf, minf.dataStart, minf.end, 'stbl') : undefined;
  const stsd = stbl ? findBox(buf, stbl.dataStart, stbl.end, 'stsd') : undefined;
  if (stsd && stsd.dataStart + 8 <= stsd.end) {
    const entries = readBoxes(buf, stsd.dataStart + 8, stsd.end);
    for (const entry of entries) {
      if (entry.type === 'avc1' || entry.type === 'avc3') {
        // VisualSampleEntry fixed fields are 78 bytes before child boxes.
        const avcC = findBox(buf, entry.dataStart + 78, entry.end, 'avcC');
        if (avcC && avcC.dataStart + 4 <= avcC.end) {
          const profile = buf[avcC.dataStart + 1]!.toString(16).padStart(2, '0');
          const compat = buf[avcC.dataStart + 2]!.toString(16).padStart(2, '0');
          const level = buf[avcC.dataStart + 3]!.toString(16).padStart(2, '0');
          codec = `${entry.type}.${profile}${compat}${level}`;
        } else {
          codec = 'avc1.4d401f';
        }
      } else if (entry.type === 'mp4a') {
        codec = 'mp4a.40.2';
      }
    }
  }

  return {
    trackId,
    handler,
    timescale,
    defaultSampleDuration: defaultDurations.get(trackId) ?? 0,
    codec,
  };
}

function parseMoovTracks(buf: Buffer, moov: Mp4Box): TrackMeta[] {
  const defaultDurations = new Map<number, number>();
  const mvex = findBox(buf, moov.dataStart, moov.end, 'mvex');
  if (mvex) {
    for (const box of readBoxes(buf, mvex.dataStart, mvex.end)) {
      if (box.type !== 'trex' || box.dataStart + 24 > box.end) continue;
      const trackId = buf.readUInt32BE(box.dataStart + 4);
      const defaultSampleDuration = buf.readUInt32BE(box.dataStart + 12);
      defaultDurations.set(trackId, defaultSampleDuration);
    }
  }

  const tracks: TrackMeta[] = [];
  for (const box of readBoxes(buf, moov.dataStart, moov.end)) {
    if (box.type !== 'trak') continue;
    const track = parseTrack(buf, box, defaultDurations);
    if (track) tracks.push(track);
  }
  return tracks;
}

interface FragmentTiming {
  hasVideo: boolean;
  startSec: number;
  endSec: number;
}

function parseMoofTiming(buf: Buffer, moof: Mp4Box, tracksById: Map<number, TrackMeta>): FragmentTiming {
  let videoTiming: { startSec: number; endSec: number } | null = null;
  let fallbackTiming: { startSec: number; endSec: number } | null = null;

  for (const box of readBoxes(buf, moof.dataStart, moof.end)) {
    if (box.type !== 'traf') continue;
    const tfhd = findBox(buf, box.dataStart, box.end, 'tfhd');
    const tfdt = findBox(buf, box.dataStart, box.end, 'tfdt');
    const trun = findBox(buf, box.dataStart, box.end, 'trun');
    if (!tfhd || tfhd.dataStart + 8 > tfhd.end) continue;

    const tfhdFlags =
      ((buf[tfhd.dataStart + 1] ?? 0) << 16) |
      ((buf[tfhd.dataStart + 2] ?? 0) << 8) |
      (buf[tfhd.dataStart + 3] ?? 0);
    const trackId = buf.readUInt32BE(tfhd.dataStart + 4);
    const track = tracksById.get(trackId);
    if (!track) continue;

    let cursor = tfhd.dataStart + 8;
    if (tfhdFlags & 0x000001) cursor += 8; // base-data-offset
    if (tfhdFlags & 0x000002) cursor += 4; // sample-description-index
    let sampleDuration = track.defaultSampleDuration;
    if (tfhdFlags & 0x000008 && cursor + 4 <= tfhd.end) {
      sampleDuration = buf.readUInt32BE(cursor);
      cursor += 4;
    }

    let baseDecodeTime = 0;
    if (tfdt && tfdt.dataStart + 8 <= tfdt.end) {
      const version = buf[tfdt.dataStart] ?? 0;
      if (version === 1 && tfdt.dataStart + 12 <= tfdt.end) {
        const hi = buf.readUInt32BE(tfdt.dataStart + 4);
        const lo = buf.readUInt32BE(tfdt.dataStart + 8);
        baseDecodeTime = hi * 0x100000000 + lo;
      } else {
        baseDecodeTime = buf.readUInt32BE(tfdt.dataStart + 4);
      }
    }

    let totalDuration = 0;
    if (trun && trun.dataStart + 8 <= trun.end) {
      const trunFlags =
        ((buf[trun.dataStart + 1] ?? 0) << 16) |
        ((buf[trun.dataStart + 2] ?? 0) << 8) |
        (buf[trun.dataStart + 3] ?? 0);
      const sampleCount = buf.readUInt32BE(trun.dataStart + 4);
      let pos = trun.dataStart + 8;
      if (trunFlags & 0x000001) pos += 4; // data-offset
      if (trunFlags & 0x000004) pos += 4; // first-sample-flags
      const hasDuration = Boolean(trunFlags & 0x000100);
      const hasSize = Boolean(trunFlags & 0x000200);
      const hasFlags = Boolean(trunFlags & 0x000400);
      const hasCto = Boolean(trunFlags & 0x000800);
      const entryStride =
        (hasDuration ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);

      if (hasDuration) {
        for (let i = 0; i < sampleCount && pos + entryStride <= trun.end; i++) {
          totalDuration += buf.readUInt32BE(pos);
          pos += entryStride;
        }
      } else {
        totalDuration = sampleCount * sampleDuration;
      }
    }

    const startSec = baseDecodeTime / track.timescale;
    const endSec = (baseDecodeTime + totalDuration) / track.timescale;
    if (track.handler === 'vide') {
      videoTiming = { startSec, endSec };
    } else if (!fallbackTiming) {
      fallbackTiming = { startSec, endSec };
    }
  }

  if (videoTiming) {
    return { hasVideo: true, startSec: videoTiming.startSec, endSec: videoTiming.endSec };
  }
  if (fallbackTiming) {
    return { hasVideo: false, startSec: fallbackTiming.startSec, endSec: fallbackTiming.endSec };
  }
  return { hasVideo: false, startSec: 0, endSec: 0 };
}

/**
 * Split a fragmented MP4 buffer into its init segment (`ftyp` + `moov`) and
 * keyframe-aligned media chunks (`moof` + `mdat`), extracting the MSE codec
 * string and per-chunk timing.
 */
export function parseFmp4Buffer(buf: Buffer): ParsedFmp4 {
  const topBoxes = readBoxes(buf, 0, buf.length);
  const ftyp = topBoxes.find((b) => b.type === 'ftyp');
  const moov = topBoxes.find((b) => b.type === 'moov');
  if (!ftyp || !moov) {
    throw new Error('Invalid fMP4: missing ftyp or moov box');
  }

  const tracks = parseMoovTracks(buf, moov);
  const tracksById = new Map(tracks.map((t) => [t.trackId, t]));
  const codecs = tracks
    .map((t) => t.codec)
    .filter((c): c is string => typeof c === 'string' && c.length > 0);
  const mime =
    codecs.length > 0 ? `video/mp4; codecs="${codecs.join(', ')}"` : 'video/mp4; codecs="avc1.4d401f, mp4a.40.2"';

  const initSegment = Buffer.concat([
    buf.subarray(ftyp.start, ftyp.end),
    buf.subarray(moov.start, moov.end),
  ]);

  const rawChunks: { bytes: Buffer; startSec: number; endSec: number; hasVideo: boolean }[] = [];
  for (let i = 0; i < topBoxes.length; i++) {
    const box = topBoxes[i]!;
    if (box.type !== 'moof') continue;
    const next = topBoxes[i + 1];
    if (!next || next.type !== 'mdat') continue;
    const timing = parseMoofTiming(buf, box, tracksById);
    const bytes = buf.subarray(box.start, next.end);
    rawChunks.push({
      bytes,
      startSec: timing.startSec,
      endSec: timing.endSec,
      hasVideo: timing.hasVideo,
    });
    i++;
  }

  if (rawChunks.length === 0) {
    throw new Error('Invalid fMP4: no moof+mdat fragments found');
  }

  // Merge audio-only or tiny (< 0.25s) trailing flush fragments into the previous chunk
  // so every chunk starts on a video keyframe and audio finishes cleanly.
  const merged: ParsedFmp4Chunk[] = [];
  for (const seg of rawChunks) {
    const prev = merged[merged.length - 1];
    const dur = Math.max(0, seg.endSec - seg.startSec);
    if (prev && (!seg.hasVideo || dur < 0.25)) {
      prev.bytes = Buffer.concat([prev.bytes, seg.bytes]);
      prev.endSec = Math.max(prev.endSec, seg.endSec);
    } else {
      merged.push({
        index: merged.length,
        bytes: Buffer.from(seg.bytes),
        startSec: Number(seg.startSec.toFixed(3)),
        endSec: Number(Math.max(seg.endSec, seg.startSec).toFixed(3)),
      });
    }
  }

  const durationSec = Number(
    merged.reduce((max, c) => Math.max(max, c.endSec), 0).toFixed(3),
  );

  return {
    mime,
    durationSec,
    initSegment,
    chunks: merged,
  };
}
