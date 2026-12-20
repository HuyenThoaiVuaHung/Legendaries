/** Persist custom soundboard clip metadata for one room. */
import { randomUUID } from 'crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';

const TEMP_SUFFIX = '.tmp';
const CLIP_NAME_MAX_LENGTH = 80;

export interface SoundboardClipRecord {
  id: string;
  name: string;
  fileName: string;
  sizeBytes: number;
  createdAt: number;
}

export function normalizeClipName(raw: unknown, fallbackFileName?: string): string | null {
  let candidate = typeof raw === 'string' ? raw.trim() : '';
  if (!candidate && fallbackFileName) {
    const base = fallbackFileName.replace(/\\/g, '/').split('/').pop() ?? '';
    const dot = base.lastIndexOf('.');
    candidate = (dot > 0 ? base.slice(0, dot) : base).trim();
  }
  if (!candidate) return null;
  return candidate.slice(0, CLIP_NAME_MAX_LENGTH);
}

/** Reads and atomically writes a room's custom soundboard clip manifest. */
export class SoundboardStore {
  private cache: SoundboardClipRecord[] | null = null;

  constructor(private readonly path: string) {}

  private load(): SoundboardClipRecord[] {
    if (this.cache !== null) return this.cache;
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
      if (!Array.isArray(raw)) {
        this.cache = [];
        return this.cache;
      }
      this.cache = raw
        .filter((item): item is SoundboardClipRecord => {
          if (typeof item !== 'object' || item === null) return false;
          const r = item as Partial<SoundboardClipRecord>;
          return (
            typeof r.id === 'string' &&
            typeof r.name === 'string' &&
            typeof r.fileName === 'string' &&
            typeof r.sizeBytes === 'number' &&
            typeof r.createdAt === 'number'
          );
        })
        .map((item) => ({ ...item }));
      return this.cache;
    } catch {
      this.cache = [];
      return this.cache;
    }
  }

  list(): SoundboardClipRecord[] {
    return this.load().map((item) => ({ ...item }));
  }

  get(id: string): SoundboardClipRecord | undefined {
    const clip = this.load().find((c) => c.id === id);
    return clip ? { ...clip } : undefined;
  }

  add(input: { name: string; fileName: string; sizeBytes: number }): SoundboardClipRecord {
    const clips = this.list();
    const record: SoundboardClipRecord = {
      id: randomUUID(),
      name: input.name,
      fileName: input.fileName,
      sizeBytes: input.sizeBytes,
      createdAt: Date.now(),
    };
    clips.push(record);
    this.write(clips);
    this.cache = clips;
    return { ...record };
  }

  rename(id: string, name: string): SoundboardClipRecord | undefined {
    const clips = this.list();
    const target = clips.find((clip) => clip.id === id);
    if (!target) return undefined;
    target.name = name;
    this.write(clips);
    this.cache = clips;
    return { ...target };
  }

  remove(id: string): SoundboardClipRecord | undefined {
    const clips = this.list();
    const index = clips.findIndex((clip) => clip.id === id);
    if (index === -1) return undefined;
    const [removed] = clips.splice(index, 1);
    this.write(clips);
    this.cache = clips;
    return removed;
  }

  private write(clips: SoundboardClipRecord[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}${TEMP_SUFFIX}`;
    writeFileSync(tmp, JSON.stringify(clips, null, 2));
    renameSync(tmp, this.path);
  }
}
