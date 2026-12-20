export type BankAccess = 'owner' | 'editor' | 'viewer';
export type BankSharedRole = Exclude<BankAccess, 'owner'>;
export type BankLinkAccess = { mode: 'restricted' } | { mode: 'link'; access: BankSharedRole; token?: string };
export interface BankSharing {
  ownerName: string;
  link: BankLinkAccess;
}
export type MatchVersion = 23 | 24 | 25 | 26;
export const MATCH_VERSIONS: readonly MatchVersion[] = [23, 24, 25, 26];
export type CollabSection = 'general' | 'kd' | 'vcnv' | 'tt' | 'vd' | 'chp';
export const COLLAB_SECTIONS: readonly CollabSection[] = ['general', 'kd', 'vcnv', 'tt', 'vd', 'chp'];

export interface BankMiscImages {
  logo?: string;
  'logo-long'?: string;
  background?: string;
  placeholder?: string;
  players?: string[];
}

export interface SetSettings {
  matchName: string;
  matchVersion: MatchVersion;
  players: string[];
  obstacle: string;
  obstacleImages: string[];
  uiConfig: { darkMode: boolean; pallette: number; miscImageSrcNames: BankMiscImages };
}

export interface QuestionFields {
  question: string;
  answer: string;
  type: number;
  value: number;
  mediaSrcName: string;
  secondaryMediaSrcName: string;
}

export interface BankQuestion extends QuestionFields {
  id: string;
  pool: string;
  position: number;
}

export interface QuestionSetItem {
  id: string;
  name: string;
  matchName: string;
  ownerId: string;
  access: BankAccess;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
}

export interface BankMember {
  accountId: string;
  username: string;
  access: 'editor' | 'viewer';
}

export interface QuestionSet {
  item: QuestionSetItem;
  settings: SetSettings;
  questions: BankQuestion[];
  members: BankMember[];
  /** Short-lived HMAC-signed ticket allowing direct HTTP Range streaming of bank media. */
  mediaTicket?: string;
}

export interface BankTextSelection {
  /** Base64-encoded Y.RelativePosition for selection anchor. */
  anchor: string;
  /** Base64-encoded Y.RelativePosition for selection head (caret). */
  head: string;
}

export interface BankPresenceState {
  route: CollabSection;
  /** Sub-view identifier such as 'multi', 'single-0', 'pack-0', 'p-0', 'q-0'. */
  subTab?: string;
  /** Question UUID or 'settings'. */
  anchorId?: string;
  /** Field within anchorId: 'question' | 'answer' | 'value' | 'obstacle' | 'matchName' | 'player-0'..3 etc. */
  field?: string;
  /** Live Yjs relative caret/selection when focused in a Y.Text field. */
  selection?: BankTextSelection;
  /** True when the user recently typed. */
  typing?: boolean;
  /** Tab ID this client is currently following (used to prevent follow cycles). */
  following?: string;
}

export interface BankPresence extends BankPresenceState {
  accountId: string;
  username: string;
  access: BankAccess;
  tabId: string;
  colorIndex: number;
  lastActiveAt: number;
}

export type BankActivityKind = 'join' | 'edit' | 'add' | 'delete' | 'reorder' | 'media' | 'settings' | 'replace';

export interface BankActivityInput {
  kind: BankActivityKind;
  summary: string;
  route: CollabSection;
  subTab?: string;
  anchorId?: string;
}

export interface BankActivityEvent extends BankActivityInput {
  id: string;
  accountId: string;
  username: string;
  colorIndex: number;
  ts: number;
}

export const MAX_ACTIVITIES_PER_SET = 50;

export interface BankYjsSyncStep1Payload {
  epoch: number;
  sv: Uint8Array;
}

export interface BankYjsSyncStep2Payload {
  epoch: number;
  update: Uint8Array;
}

export interface BankYjsResetPayload {
  epoch: number;
  state: Uint8Array;
}

export interface BankYjsUpdatePayload {
  epoch?: number;
  update: Uint8Array;
}

export type BankYjsUpdateAck =
  | { ok: true; epoch: number }
  | {
      ok: false;
      error: string;
      code?: 'rejected' | 'stale-epoch' | 'denied' | 'invalid';
      reset?: BankYjsResetPayload | null;
    };

export const QUESTION_POOLS = [
  { id: 'kd-multi', label: 'Khởi động · Chung' },
  ...Array.from({ length: 4 }, (_, i) => ({ id: `kd-single-${i}`, label: `Khởi động · Thí sinh ${i + 1}` })),
  { id: 'vcnv', label: 'Vượt chướng ngại vật' },
  { id: 'tt', label: 'Tăng tốc' },
  ...Array.from({ length: 4 }, (_, i) => ({ id: `vd-${i}`, label: `Về đích · Thí sinh ${i + 1}` })),
  { id: 'chp', label: 'Câu hỏi phụ' },
];

export const COLLAB_PALETTE_SIZE = 10;

/** Deterministic color slot in [0, COLLAB_PALETTE_SIZE) for an accountId. */
export function collabColorIndex(accountId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < accountId.length; i++) {
    hash ^= accountId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % COLLAB_PALETTE_SIZE;
}
