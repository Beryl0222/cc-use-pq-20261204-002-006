import { DeskError, exactKeys, fields, integer, list, text } from '../episode/inputs.js';
import { overlapMillis } from '../episode/time.js';
import type {
  BiAdjustment, BiAdjustmentPayload, BiCompiledCue, BiPair, BiRequirements,
  RetimeAdjustment, SplitAdjustment, SplitPart, SideVersion,
} from './types.js';

const MAX_TIME = 24 * 60 * 60 * 1000 - 1;

function adjustmentError(message: string): never {
  throw new DeskError('bi_adjustment_invalid', message);
}

function sameLineMultiset(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  const counts = new Map<string, number>();
  for (const line of expected) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  for (const line of actual) {
    const left = counts.get(line) ?? 0;
    if (left === 0) {
      return false;
    }
    counts.set(line, left - 1);
  }
  return true;
}

function anchorSpans(pair: BiPair, utteranceIds: readonly string[]): { start: number; end: number }[] {
  const wanted = new Set(utteranceIds);
  const spans = new Map<string, { start: number; end: number }>();
  for (const dialogue of pair.dialogue) {
    if (!wanted.has(dialogue.id)) {
      continue;
    }
    const existing = spans.get(dialogue.id);
    if (existing) {
      existing.start = Math.min(existing.start, dialogue.start);
      existing.end = Math.max(existing.end, dialogue.end);
    } else {
      spans.set(dialogue.id, { start: dialogue.start, end: dialogue.end });
    }
  }
  return [...spans.values()];
}

export function parseRetime(raw: unknown, pair: BiPair, requirements: BiRequirements): RetimeAdjustment {
  const data = fields(raw, '调整');
  exactKeys(data, ['action', 'pair', 'start', 'end', 'editor', 'reason'], '调整');
  if (data.action !== 'retime') {
    adjustmentError('调整动作与载荷不匹配');
  }
  if (typeof data.pair !== 'string' || data.pair !== pair.id) {
    adjustmentError('retime 调整引用的对句不存在');
  }
  const start = integer(data.start, 0, MAX_TIME, '调整起点');
  const end = integer(data.end, start + 1, MAX_TIME + 1, '调整终点');
  if (Math.abs(start - pair.start) > requirements.maxRetimeMs
      || Math.abs(end - pair.end) > requirements.maxRetimeMs) {
    adjustmentError('调整后的时间边界相对当前同屏窗口移动超过 ' + requirements.maxRetimeMs + 'ms');
  }
  const anchors = anchorSpans(pair, pair.utterances);
  if (!anchors.some(span => overlapMillis({ start, end }, span) > 0)) {
    adjustmentError('调整窗口必须仍与该对句的台词时间重合，不能把译文移到其他台词');
  }
  return { action: 'retime', pair: pair.id, start, end };
}

export function parseSplit(raw: unknown, pair: BiPair, requirements: BiRequirements): SplitAdjustment {
  const data = fields(raw, '调整');
  exactKeys(data, ['action', 'pair', 'parts', 'editor', 'reason'], '调整');
  if (data.action !== 'split') {
    adjustmentError('调整动作与载荷不匹配');
  }
  if (typeof data.pair !== 'string' || data.pair !== pair.id) {
    adjustmentError('split 调整引用的对句不存在');
  }
  if (pair.utterances.length === 0) {
    adjustmentError('该对句没有可确认的台词标识，不能按句拆分；请改选已核对版本或仅做时间调整');
  }
  const rows = list(data.parts, '拆分片段', pair.utterances.length, 1);
  const assigned = new Set<string>();
  const parts: SplitPart[] = rows.map((value, index): SplitPart => {
    const label = '拆分片段 ' + (index + 1);
    const row = fields(value, label);
    exactKeys(row, ['utterances', 'start', 'end', 'lines'], label);
    const utterances = list(row.utterances, label + ' 台词', 50, 1).map(item => {
      if (typeof item !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(item)) {
        adjustmentError(label + ' 的台词标识无效');
      }
      const id = item as string;
      if (!pair.utterances.includes(id)) {
        adjustmentError('拆分引用了不属于该对句的台词 ' + id + '，禁止跨句配对');
      }
      if (assigned.has(id)) {
        adjustmentError('台词 ' + id + ' 被分配给多个拆分片段');
      }
      assigned.add(id);
      return id;
    });
    const start = integer(row.start, 0, MAX_TIME, label + ' 起点');
    const end = integer(row.end, start + 1, MAX_TIME + 1, label + ' 终点');
    const lines = list(row.lines, label + ' 文本行', 8, 1).map((item, lineIndex) =>
      text(item, label + ' 行 ' + (lineIndex + 1), 1000),
    );
    return { utterances, start, end, lines };
  });
  for (const id of pair.utterances) {
    if (!assigned.has(id)) {
      adjustmentError('拆分必须恰好覆盖该对句的全部台词，缺少 ' + id);
    }
  }
  let previousEnd = 0;
  for (const part of parts) {
    if (part.start < previousEnd) {
      adjustmentError('拆分片段之间出现重叠或逆序');
    }
    previousEnd = part.end;
    const spans = anchorSpans(pair, part.utterances);
    if (!spans.some(span => overlapMillis(part, span) > 0)) {
      adjustmentError('拆分片段的时间与其分配台词的时间没有重合');
    }
  }
  const partitionLines = parts.flatMap(part => part.lines);
  if (!sameLineMultiset(partitionLines, pair.lines)) {
    adjustmentError('拆分后的文本行必须与已核对轨道逐字一致，不得改写、增删或把其他对句的译文移入');
  }
  return { action: 'split', pair: pair.id, parts };
}

export function parseAdjustment(
  raw: unknown,
  pair: BiPair | undefined,
  requirements: BiRequirements,
): BiAdjustmentPayload {
  const data = fields(raw, '调整');
  const action = data.action;
  if (action !== 'retime' && action !== 'split') {
    throw new DeskError('invalid_choice', '调整动作须为 retime 或 split');
  }
  if (!pair) {
    throw new DeskError('bi_pair_missing', '当前双语审核中找不到该对句');
  }
  return action === 'retime'
    ? parseRetime(raw, pair, requirements)
    : parseSplit(raw, pair, requirements);
}

/** 每个对句只保留最后一次调整；历史调整仍完整保存在会话记录中。 */
export function effectiveAdjustments(adjustments: readonly BiAdjustment[]): Map<string, BiAdjustment> {
  const result = new Map<string, BiAdjustment>();
  for (const adjustment of adjustments) {
    result.set(adjustment.pair, adjustment);
  }
  return result;
}

export function compilePairs(
  pairs: readonly BiPair[],
  adjustments: readonly BiAdjustment[],
): BiCompiledCue[] {
  const effective = effectiveAdjustments(adjustments);
  const compiled: BiCompiledCue[] = [];
  for (const pair of pairs) {
    const adjustment = effective.get(pair.id);
    if (!adjustment) {
      compiled.push({
        key: pair.id,
        pairId: pair.id,
        part: 0,
        start: pair.start,
        end: pair.end,
        lines: [...pair.lines],
        utterances: [...pair.utterances],
        adjusted: false,
      });
    } else if (adjustment.action === 'retime') {
      compiled.push({
        key: pair.id,
        pairId: pair.id,
        part: 0,
        start: adjustment.start,
        end: adjustment.end,
        lines: [...pair.lines],
        utterances: [...pair.utterances],
        adjusted: true,
      });
    } else {
      adjustment.parts.forEach((part, index) => {
        compiled.push({
          key: pair.id + '#' + index,
          pairId: pair.id,
          part: index,
          start: part.start,
          end: part.end,
          lines: [...part.lines],
          utterances: [...part.utterances],
          adjusted: true,
        });
      });
    }
  }
  return compiled;
}

/**
 * 依据对齐组的台词顺序与字幕行顺序，给出按句拆分的合理建议。
 * 仅重新排列逐字保留的源文本行，不修改任何已核对版本。
 */
export function proposeSplit(pair: BiPair, left: SideVersion, right: SideVersion): SplitAdjustment | null {
  if (pair.utterances.length === 0 || pair.lines.length === 0) {
    return null;
  }
  const buckets = new Map<string, string[]>();
  for (const id of pair.utterances) {
    buckets.set(id, []);
  }
  const cueLineSeen = new Map<string, number>();
  for (const origin of pair.lineOrigin) {
    const side = origin.role === 'left' ? left : right;
    const row = side.cueRow.get(origin.cue);
    const cueKey = origin.role + ':' + origin.cue;
    const lineIndex = cueLineSeen.get(cueKey) ?? 0;
    cueLineSeen.set(cueKey, lineIndex + 1);
    const uids = row?.utterances ?? [];
    if (uids.length === 1 && buckets.has(uids[0]!)) {
      buckets.get(uids[0]!)!.push(origin.text);
    } else if (uids.length > 1 && uids.length === side.cueById.get(origin.cue)!.lines.length) {
      const target = uids[lineIndex];
      if (target && buckets.has(target)) {
        buckets.get(target)!.push(origin.text);
      }
    } else if (uids.length > 0) {
      const target = uids.find(id => buckets.has(id)) ?? uids[0];
      if (target && buckets.has(target)) {
        buckets.get(target)!.push(origin.text);
      }
    }
  }
  const parts: SplitPart[] = [];
  for (const id of pair.utterances) {
    const lines = buckets.get(id) ?? [];
    if (!lines.length) {
      return null;
    }
    const spans = anchorSpans(pair, [id]);
    const span = spans[0];
    if (!span) {
      return null;
    }
    parts.push({ utterances: [id], start: span.start, end: span.end, lines });
  }
  if (!sameLineMultiset(parts.flatMap(part => part.lines), pair.lines)) {
    return null;
  }
  return { action: 'split', pair: pair.id, parts };
}
