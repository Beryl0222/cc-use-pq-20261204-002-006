import { DeskError, exactKeys, fields } from '../episode/inputs.js';
import { readRequirements } from './requirements.js';
import { readBiSelection } from './state.js';
import { loadSelection } from './selection.js';
import { computeReview } from './review.js';
import type { BiRequirements, BiSelectionInput } from './types.js';

export interface BiSpec {
  root: string;
  episode: string;
  selection: BiSelectionInput;
  requirements?: unknown;
}

export function readBiSpec(value: unknown): {
  root: string;
  episode: string;
  selection: BiSelectionInput;
  requirements: BiRequirements;
} {
  const row = fields(value, '双语场次材料');
  exactKeys(row, ['root', 'episode', 'selection', 'requirements'], '双语场次材料');
  if (typeof row.root !== 'string' || !row.root.trim()) {
    throw new DeskError('invalid_input', '场次材料须含 root 工作区路径');
  }
  if (typeof row.episode !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(row.episode)) {
    throw new DeskError('invalid_id', '场次材料的集号无效');
  }
  return {
    root: row.root,
    episode: row.episode,
    selection: readBiSelection(row.selection),
    requirements: readRequirements(row.requirements),
  };
}

/** 无状态地载入两个已核对版本并计算首轮同屏结果，不创建场次工作区。 */
export function inspectBilingual(value: unknown) {
  const spec = readBiSpec(value);
  const { left, right } = loadSelection(spec.root, spec.episode, spec.selection);
  const review = computeReview(left, right, spec.requirements, []);
  return {
    episode: spec.episode,
    selection: { left: left.pin, right: right.pin },
    requirements: spec.requirements,
    ...review,
  };
}
