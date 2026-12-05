import { choice, DeskError, exactKeys, fields, identifier, integer, list } from '../episode/inputs.js';
import { BI_FINDING_CODES, type BiDecision, type BiFindingCode, type BiState } from './types.js';

type BiStatus = 'open' | 'waived';

export interface BiWorkFilter {
  pair?: string;
  codes: BiFindingCode[];
  statuses: BiStatus[];
  levels: ('block' | 'review')[];
  limit: number;
  offset: number;
}

export function readBiFilters(value: unknown): BiWorkFilter {
  const data = fields(value ?? {}, '双语审核筛选条件');
  exactKeys(data, ['pair', 'code', 'codes', 'statuses', 'levels', 'offset', 'limit'], '双语审核筛选条件');
  const statuses = list(data.statuses ?? ['open', 'waived'], '处理状态', 2, 1)
    .map(item => choice<BiStatus>(item, ['open', 'waived'], '处理状态'));
  const levels = list(data.levels ?? ['block', 'review'], '问题级别', 2, 1)
    .map(item => choice(item, ['block', 'review'] as const, '问题级别'));
  const codes = list(
    data.codes ?? (data.code === undefined ? BI_FINDING_CODES : [data.code]),
    '问题类型', BI_FINDING_CODES.length, 1,
  ).map(item => choice(item, BI_FINDING_CODES, '问题类型'));
  return {
    statuses,
    levels,
    codes,
    ...(data.pair === undefined ? {} : { pair: identifier(data.pair, '对句标识') }),
    offset: integer(data.offset ?? 0, 0, 100000, '偏移'),
    limit: integer(data.limit ?? 50, 1, 1000, '页大小'),
  };
}

export interface BiWorkItem {
  issue: import('./types.js').BiFinding;
  status: BiStatus;
  decision: BiDecision | null;
  cueText: string[][];
  dialogue: { id: string; text: string; start: number; end: number; speaker: string; scene: string; locale: string }[];
  time: { start: number; end: number } | null;
}

export interface BiWorklist {
  generation: string | null;
  session: string;
  open: number;
  waived: number;
  selected: number;
  next: number | null;
  items: BiWorkItem[];
}

export function biWorklist(state: BiState, filter: BiWorkFilter): BiWorklist {
  if (!state.review) {
    throw new DeskError('empty_bilingual', '尚未建立双语场次');
  }
  const decisions = new Map(state.decisions.map(item => [item.finding, item]));
  const selected: BiWorkItem[] = [];
  let open = 0;
  let waived = 0;
  for (const issue of state.review.findings) {
    const decision = decisions.get(issue.id) ?? null;
    const status: BiStatus = decision?.outcome === 'waive' ? 'waived' : 'open';
    if (status === 'open') {
      open++;
    } else {
      waived++;
    }
    if ((filter.pair !== undefined && issue.pair !== filter.pair)
        || !filter.codes.includes(issue.code)
        || !filter.levels.includes(issue.severity)
        || !filter.statuses.includes(status)) {
      continue;
    }
    selected.push({
      issue,
      status,
      decision,
      cueText: issue.cues.map(cue => cue.lines),
      dialogue: issue.dialogue.map(line => ({
        id: line.id, text: line.text, start: line.start, end: line.end,
        speaker: line.speaker, scene: line.scene, locale: line.locale,
      })),
      time: issue.time,
    });
  }
  selected.sort((a, b) => (a.time?.start ?? Infinity) - (b.time?.start ?? Infinity)
    || a.issue.code.localeCompare(b.issue.code, 'en')
    || a.issue.id.localeCompare(b.issue.id, 'en'));
  const boundary = filter.offset + filter.limit;
  return {
    generation: state.generation,
    session: state.session,
    open,
    waived,
    selected: selected.length,
    next: selected.length > boundary ? boundary : null,
    items: selected.slice(filter.offset, boundary),
  };
}
