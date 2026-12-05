import {
  DeskError, choice, exactKeys, fields, identifier, sha, text,
} from '../episode/inputs.js';
import { parseAdjustment } from './compile.js';
import { computeReview } from './review.js';
import { readRequirements } from './requirements.js';
import { loadSelection } from './selection.js';
import type {
  BiDecision, BiDelivery, BiReceipt, BiSelectionInput, BiState,
} from './types.js';

export type BiOperation =
  | { kind: 'open'; selection: BiSelectionInput; requirements: ReturnType<typeof readRequirements> }
  | { kind: 'decide'; decision: BiDecision }
  | { kind: 'adjust'; adjustment: unknown }
  | { kind: 'deliver'; format: 'srt' | 'vtt' };

export interface BiRequest {
  request: string;
  expected: string | null;
  operation: BiOperation;
}

export interface BiTransition {
  state: BiState;
  receipt: BiReceipt;
  replay: boolean;
}

export function emptyBiState(episode: string, session: string): BiState {
  return {
    schema: 1,
    episode,
    session,
    selection: null,
    requirements: null,
    generation: null,
    review: null,
    decisions: [],
    adjustments: [],
    deliveries: [],
    receipts: [],
  };
}

function hexdigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new DeskError('invalid_fingerprint', label + ' 需要完整的 SHA-256');
  }
  return value;
}

function readPin(value: unknown, label: string): BiSelectionInput['left'] {
  const row = fields(value, label);
  exactKeys(row, ['locale', 'revision', 'delivery'], label);
  const locale = text(row.locale, label + ' 语种', 40);
  const revision = row.revision === undefined ? undefined : hexdigest(row.revision, label + ' 版本');
  const delivery = row.delivery === undefined ? undefined : hexdigest(row.delivery, label + ' 签发');
  if (revision === undefined && delivery === undefined) {
    throw new DeskError('invalid_input', label + ' 须指定 revision 或已签发的 delivery');
  }
  return {
    locale,
    ...(revision === undefined ? {} : { revision }),
    ...(delivery === undefined ? {} : { delivery }),
  };
}

export function readBiSelection(value: unknown): BiSelectionInput {
  const row = fields(value, '双语版本选择');
  exactKeys(row, ['left', 'right'], '双语版本选择');
  const left = readPin(row.left, '左侧版本');
  const right = readPin(row.right, '右侧版本');
  if (left.locale === right.locale) {
    throw new DeskError('bi_same_locale', '双语场次必须选择两个不同语种的轨道版本');
  }
  return { left, right };
}

export function readBiRequest(value: unknown): BiRequest {
  const row = fields(value, '双语请求');
  exactKeys(row, ['request', 'expected', 'operation'], '双语请求');
  const request = identifier(row.request, '请求标识');
  const expected = row.expected === null ? null : hexdigest(row.expected, '预期状态');
  const operation = fields(row.operation, '双语动作');
  const kind = operation.kind;
  if (kind === 'open') {
    exactKeys(operation, ['kind', 'selection', 'requirements'], '建立双语场次');
    return {
      request,
      expected,
      operation: {
        kind,
        selection: readBiSelection(operation.selection),
        requirements: readRequirements(operation.requirements),
      },
    };
  }
  if (kind === 'decide') {
    exactKeys(operation, ['kind', 'decision'], '双语审核决定');
    const decision = fields(operation.decision, '审核决定');
    exactKeys(decision, ['finding', 'outcome', 'reviewer', 'reason'], '审核决定');
    return {
      request,
      expected,
      operation: {
        kind,
        decision: {
          finding: hexdigest(decision.finding, '问题标识'),
          outcome: choice(decision.outcome, ['waive', 'reopen'] as const, '处理结果'),
          reviewer: identifier(decision.reviewer, '审核人'),
          reason: text(decision.reason, '审核理由', 400),
        },
      },
    };
  }
  if (kind === 'adjust') {
    exactKeys(operation, ['kind', 'adjustment'], '同屏调整');
    fields(operation.adjustment, '调整内容');
    return { request, expected, operation: { kind, adjustment: operation.adjustment } };
  }
  if (kind === 'deliver') {
    exactKeys(operation, ['kind', 'format'], '双语交付');
    if (operation.format !== 'srt' && operation.format !== 'vtt') {
      throw new DeskError('invalid_choice', '交付格式须为 srt 或 vtt');
    }
    return { request, expected, operation: { kind, format: operation.format } };
  }
  throw new DeskError('invalid_choice', '双语动作须为 open、decide、adjust 或 deliver');
}

export function unresolvedBi(state: BiState): string[] {
  if (!state.review) {
    return [];
  }
  const waived = new Set(
    state.decisions.filter(item => item.outcome === 'waive').map(item => item.finding),
  );
  return state.review.findings
    .filter(issue => issue.severity === 'block' || !waived.has(issue.id))
    .map(issue => issue.id);
}

function putBiDecision(state: BiState, decision: BiDecision): void {
  if (!state.review) {
    throw new DeskError('empty_bilingual', '尚未建立双语场次');
  }
  const item = state.review.findings.find(issue => issue.id === decision.finding);
  if (!item) {
    throw new DeskError('finding_missing', '当前双语同屏结果中找不到该问题');
  }
  if (item.severity === 'block') {
    throw new DeskError('finding_blocking', '硬性同屏问题需要调整成片或改选版本，不能放行');
  }
  const previous = state.decisions.find(record => record.finding === item.id);
  if (decision.outcome === 'reopen' && previous?.outcome !== 'waive') {
    throw new DeskError('not_waived', '只能重新打开已经放行的问题');
  }
  state.decisions = state.decisions.filter(record => record.finding !== item.id);
  state.decisions.push(decision);
  state.decisions.sort((a, b) => a.finding.localeCompare(b.finding, 'en'));
}

function putBiDelivery(state: BiState, requestId: string, format: 'srt' | 'vtt'): BiDelivery {
  if (!state.selection || !state.requirements || !state.review) {
    throw new DeskError('empty_bilingual', '尚未建立双语场次');
  }
  const pending = unresolvedBi(state);
  if (pending.length) {
    throw new DeskError('delivery_blocked', '双语同屏还有 ' + pending.length + ' 个问题待处理');
  }
  const payload = {
    request: requestId,
    format,
    selection: state.selection,
    requirements: state.requirements,
    reviewFingerprint: sha(state.review),
    decisions: state.decisions,
    adjustments: state.adjustments,
  };
  const delivery: BiDelivery = { id: sha(payload), ...payload };
  state.deliveries.push(delivery);
  return delivery;
}

export function applyBiRequest(previous: BiState, request: BiRequest, root: string): BiTransition {
  const digest = sha(request);
  const seen = previous.receipts.find(record => record.request === request.request);
  if (seen) {
    if (seen.digest !== digest) {
      throw new DeskError('reused_request', '同一请求标识已经对应另一项双语操作');
    }
    return { state: previous, receipt: seen, replay: true };
  }
  if (request.expected !== previous.generation) {
    throw new DeskError('stale_version', '双语场次状态已经改变，请根据最新状态重新提交');
  }
  if (previous.receipts.length >= 4000) {
    throw new DeskError('request_capacity', '已达到单场次操作上限');
  }
  const state: BiState = structuredClone(previous);
  let delivery: BiDelivery | undefined;
  const { operation } = request;

  if (operation.kind === 'open') {
    if (state.selection) {
      throw new DeskError('session_exists', '该双语场次已经建立；如需更换版本请使用新的场次标识');
    }
    const sides = loadSelection(root, state.episode, operation.selection);
    const selection = { left: sides.left.pin, right: sides.right.pin };
    state.selection = selection;
    state.requirements = operation.requirements;
    state.review = computeReview(sides.left, sides.right, operation.requirements, []);
  } else if (operation.kind === 'decide') {
    putBiDecision(state, operation.decision);
  } else if (operation.kind === 'adjust') {
    if (!state.selection || !state.requirements || !state.review) {
      throw new DeskError('empty_bilingual', '尚未建立双语场次');
    }
    const pairIdCheck = fields(operation.adjustment, '调整').pair;
    const pair = state.review.pairs.find(item => item.id === pairIdCheck);
    const payload = parseAdjustment(operation.adjustment, pair, state.requirements);
    const raw = fields(operation.adjustment, '调整');
    const editor = identifier(raw.editor, '调整人');
    const reason = text(raw.reason, '调整理由', 400);
    const adjustment = {
      ...payload,
      id: sha({ ...payload, editor, reason }),
      editor,
      reason,
    };
    state.adjustments.push(adjustment);
    const sides = loadSelection(root, state.episode, state.selection);
    state.review = computeReview(sides.left, sides.right, state.requirements, state.adjustments);
  } else {
    delivery = putBiDelivery(state, request.request, operation.format);
  }

  state.generation = sha({ parent: previous.generation, digest });
  const receipt: BiReceipt = {
    request: request.request,
    digest,
    generation: state.generation,
    kind: operation.kind,
    ...(delivery ? { delivery: delivery.id } : {}),
  };
  state.receipts.push(receipt);
  return { state, receipt, replay: false };
}
