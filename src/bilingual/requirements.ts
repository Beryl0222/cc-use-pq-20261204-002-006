import {
  DeskError, exactKeys, fields, identifier, integer, text,
} from '../episode/inputs.js';
import type { BiRequirements, ReservedZone } from './types.js';

export const BI_REQUIREMENT_DEFAULTS = {
  minOverlapMs: 200,
  minOverlapQuality: 200,
  maxTotalLines: 4,
  maxColumns: 42,
  maxHangMs: 600,
  maxRetimeMs: 2000,
} as const;

const KEYS = [
  'minOverlapMs', 'minOverlapQuality', 'maxTotalLines', 'maxColumns',
  'maxHangMs', 'maxRetimeMs', 'reserved',
] as const;

export function readRequirements(value: unknown): BiRequirements {
  if (value === undefined || value === null) {
    return { ...BI_REQUIREMENT_DEFAULTS, reserved: [] };
  }
  const data = fields(value, '双语场次要求');
  exactKeys(data, KEYS, '双语场次要求');
  const get = (
    key: keyof typeof BI_REQUIREMENT_DEFAULTS,
    minimum: number,
    maximum: number,
  ): number => integer(data[key] ?? BI_REQUIREMENT_DEFAULTS[key], minimum, maximum, key);
  const minOverlapMs = get('minOverlapMs', 0, 10000);
  const reservedInput = data.reserved ?? [];
  if (!Array.isArray(reservedInput) || reservedInput.length > 100) {
    throw new DeskError('invalid_length', '预留空间时段须为不超过 100 条的数组');
  }
  const reserved: ReservedZone[] = reservedInput.map((item, index) => {
    const label = '预留时段 ' + (index + 1);
    const row = fields(item, label);
    exactKeys(row, ['id', 'start', 'end', 'reason'], label);
    const start = integer(row.start, 0, 24 * 60 * 60 * 1000 - 1, label + ' 起点');
    const end = integer(row.end, start + 1, 24 * 60 * 60 * 1000, label + ' 终点');
    return {
      id: identifier(row.id, label + ' 标识'),
      start,
      end,
      reason: text(row.reason, label + ' 原因', 300),
    };
  });
  reserved.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id, 'en'));
  for (const [index, zone] of reserved.entries()) {
    const previous = reserved[index - 1];
    if (previous && zone.start < previous.end) {
      throw new DeskError('overlap', '预留时段 ' + zone.id + ' 与 ' + previous.id + ' 重叠');
    }
  }
  return {
    minOverlapMs,
    minOverlapQuality: get('minOverlapQuality', 0, 1000),
    maxTotalLines: get('maxTotalLines', 1, 12),
    maxColumns: get('maxColumns', 4, 160),
    maxHangMs: get('maxHangMs', 0, 10000),
    maxRetimeMs: get('maxRetimeMs', 0, 60000),
    reserved,
  };
}
