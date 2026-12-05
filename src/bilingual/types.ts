import type { Cue, Utterance } from '../episode/track.js';
import type { AlignmentRow, Revision } from '../review/inspection.js';

export type BiRole = 'left' | 'right';

export type BiSeverity = 'block' | 'review';

export const BI_FINDING_CODES = [
  'bi_one_to_many',
  'bi_identity_one_side',
  'bi_unmatched_cue',
  'bi_short_overlap',
  'bi_hanging_translation',
  'bi_line_overflow',
  'bi_width_overflow',
  'bi_reserved_space',
  'bi_schedule_overlap',
  'bi_integrity',
] as const;

export type BiFindingCode = (typeof BI_FINDING_CODES)[number];

export interface BiPinInput {
  locale: string;
  /** 单语审核版本指纹；与 delivery 至少提供一个。 */
  revision?: string;
  /** 证明该版本已通过单语审核签发的交付标识；仅给 delivery 时据此解析版本。 */
  delivery?: string;
}

export interface BiSelectionInput {
  left: BiPinInput;
  right: BiPinInput;
}

export interface BiPin {
  locale: string;
  /** 加载后解析出的固定审核版本指纹。 */
  revision: string;
  /** 证明该版本已通过单语审核签发的交付标识。 */
  delivery?: string;
}

export interface BiSelection {
  left: BiPin;
  right: BiPin;
}

export interface ReservedZone {
  id: string;
  start: number;
  end: number;
  reason: string;
}

export interface BiRequirements {
  /** 判定两条字幕真正同屏所需的最小正重叠毫秒。 */
  minOverlapMs: number;
  /** 配对两侧时间包络的最低重合质量（0-1000）。 */
  minOverlapQuality: number;
  /** 双语成片单条字幕最多允许的文本行数（两种语言合计）。 */
  maxTotalLines: number;
  /** 每行的最大显示列宽（按各语种分段器计量）。 */
  maxColumns: number;
  /** 译文挂在台词结束之后允许的额外毫秒。 */
  maxHangMs: number;
  /** 调整时单条边界相对默认窗口最多移动的毫秒数。 */
  maxRetimeMs: number;
  /** 现场需要留出空间的时段。 */
  reserved: ReservedZone[];
}

export interface BiCueRef {
  role: BiRole;
  locale: string;
  id: string;
  start: number;
  end: number;
  lines: string[];
}

export interface BiDialogueRef {
  id: string;
  locale: string;
  speaker: string;
  scene: string;
  start: number;
  end: number;
  text: string;
}

export type PairMapping =
  | 'one_to_one'
  | 'one_to_many'
  | 'many_to_one'
  | 'many_to_many'
  | 'left_only'
  | 'right_only';

export type IdentityStatus = 'confirmed' | 'one_side' | 'none';

export interface BiPair {
  id: string;
  index: number;
  mapping: PairMapping;
  identity: IdentityStatus;
  start: number;
  end: number;
  overlapMillis: number;
  overlapQuality: number;
  utterances: string[];
  dialogue: BiDialogueRef[];
  left: BiCueRef[];
  right: BiCueRef[];
  /** 按输出顺序排列的全部源文本行（逐字保留，含样式标记）。 */
  lines: string[];
  lineOrigin: { text: string; role: BiRole; locale: string; cue: string }[];
  issueIds: string[];
}

export interface BiScreenRow {
  id: string;
  start: number;
  end: number;
  cues: BiCueRef[];
  utterances: string[];
  dialogue: BiDialogueRef[];
  pairIds: string[];
  identity: IdentityStatus;
}

export interface BiFindingInput {
  code: BiFindingCode;
  severity: BiSeverity;
  pair: string | null;
  scene: string | null;
  utterances: string[];
  cues: BiCueRef[];
  time: { start: number; end: number } | null;
  lines: string[];
  dialogue: BiDialogueRef[];
  evidence: Record<string, string | number | boolean | string[] | number[]>;
  message: string;
}

export interface BiFinding extends BiFindingInput {
  id: string;
}

export interface BiCompiledCue {
  key: string;
  pairId: string;
  part: number;
  start: number;
  end: number;
  lines: string[];
  utterances: string[];
  adjusted: boolean;
}

export interface BiStats {
  pairs: number;
  leftCues: number;
  rightCues: number;
  utterances: number;
  oneToMany: number;
  identityOneSide: number;
  unmatched: number;
  reservedHits: number;
  blocking: number;
  reviewing: number;
  compiledCues: number;
}

export interface BiReview {
  pairs: BiPair[];
  screen: BiScreenRow[];
  findings: BiFinding[];
  compiled: BiCompiledCue[];
  stats: BiStats;
}

export interface SideVersion {
  role: BiRole;
  pin: BiPin;
  locale: string;
  revision: Revision;
  revisionId: string;
  deliveryId: string;
  cueById: Map<string, Cue>;
  cueRow: Map<string, AlignmentRow>;
  utteranceById: Map<string, Utterance>;
  utteranceOrder: Utterance[];
}

export interface RetimeAdjustment {
  action: 'retime';
  pair: string;
  start: number;
  end: number;
}

export interface SplitPart {
  utterances: string[];
  start: number;
  end: number;
  lines: string[];
}

export interface SplitAdjustment {
  action: 'split';
  pair: string;
  parts: SplitPart[];
}

export type BiAdjustmentPayload = RetimeAdjustment | SplitAdjustment;

export type BiAdjustment = BiAdjustmentPayload & {
  id: string;
  editor: string;
  reason: string;
};

export interface BiManifestFile {
  hash: string;
  bytes: number;
}

export interface BiManifest {
  schema: 2;
  kind: 'bilingual';
  episode: string;
  session: string;
  delivery: string;
  format: 'srt' | 'vtt';
  pins: { role: BiRole; locale: string; revision: string; delivery: string }[];
  files: Record<string, BiManifestFile>;
}

export interface BiDecision {
  finding: string;
  outcome: 'waive' | 'reopen';
  reviewer: string;
  reason: string;
}

export interface BiDelivery {
  id: string;
  request: string;
  format: 'srt' | 'vtt';
  selection: BiSelection;
  requirements: BiRequirements;
  reviewFingerprint: string;
  decisions: BiDecision[];
  adjustments: BiAdjustment[];
}

export interface BiReceipt {
  request: string;
  digest: string;
  generation: string;
  kind: 'open' | 'decide' | 'adjust' | 'deliver';
  delivery?: string;
}

export interface BiState {
  schema: 1;
  episode: string;
  session: string;
  selection: BiSelection | null;
  requirements: BiRequirements | null;
  generation: string | null;
  review: BiReview | null;
  decisions: BiDecision[];
  adjustments: BiAdjustment[];
  deliveries: BiDelivery[];
  receipts: BiReceipt[];
}
