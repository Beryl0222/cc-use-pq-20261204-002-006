import { DeskError } from '../episode/inputs.js';
import { Journal } from '../storage/journal.js';
import { compare } from '../review/compare.js';
import type { BiState, BiRole } from './types.js';

export interface AffectedPair {
  pairId: string;
  mapping: string;
  identity: string;
  start: number;
  end: number;
  utterances: { id: string; text: string; start: number; end: number; locale: string }[];
  reasons: string[];
}

export interface SideRecheck {
  role: BiRole;
  locale: string;
  pinnedRevision: string;
  currentRevision: string | null;
  changed: boolean;
  cueChanges: { id: string; kind: string }[];
  utteranceChanges: { id: string; kind: string }[];
  profileChanged: boolean;
  timingChanged: boolean;
  anchorsChanged: boolean;
  affectedPairs: AffectedPair[];
}

export interface BiRecheckReport {
  episode: string;
  session: string;
  pinned: { left: { locale: string; revision: string }; right: { locale: string; revision: string } };
  current: {
    left: { locale: string; revision: string | null; changed: boolean };
    right: { locale: string; revision: string | null; changed: boolean };
  };
  sides: SideRecheck[];
  needsRereview: boolean;
  summary: string;
}

export function recheckBi(root: string, state: BiState): BiRecheckReport {
  if (!state.selection || !state.review) {
    throw new DeskError('empty_bilingual', '尚未建立双语场次');
  }
  const sides: SideRecheck[] = [];
  const current: BiRecheckReport['current'] = {
    left: { locale: state.selection.left.locale, revision: null, changed: false },
    right: { locale: state.selection.right.locale, revision: null, changed: false },
  };
  for (const role of ['left', 'right'] as const) {
    const pin = state.selection[role];
    const journal = new Journal(root, state.episode, pin.locale, false);
    const localeState = journal.load();
    const currentRevision = localeState.revisions.at(-1)?.id ?? null;
    current[role] = {
      locale: pin.locale,
      revision: currentRevision,
      changed: currentRevision !== null && currentRevision !== pin.revision,
    };
    const sideReport: SideRecheck = {
      role,
      locale: pin.locale,
      pinnedRevision: pin.revision,
      currentRevision,
      changed: current[role].changed,
      cueChanges: [],
      utteranceChanges: [],
      profileChanged: false,
      timingChanged: false,
      anchorsChanged: false,
      affectedPairs: [],
    };
    if (currentRevision && currentRevision !== pin.revision) {
      const changes = compare(localeState, pin.revision, currentRevision);
      sideReport.cueChanges = changes.cues.map(diff => ({ id: diff.id, kind: diff.kind }));
      sideReport.utteranceChanges = changes.utterances.map(diff => ({ id: diff.id, kind: diff.kind }));
      sideReport.profileChanged = changes.profileChanged;
      sideReport.timingChanged = changes.timingChanged;
      sideReport.anchorsChanged = changes.anchorsChanged;

      const changedCueIds = new Set(sideReport.cueChanges.map(change => change.id));
      const changedUtteranceIds = new Set(sideReport.utteranceChanges.map(change => change.id));
      for (const pair of state.review.pairs) {
        const roleCues = role === 'left' ? pair.left : pair.right;
        const reasons: string[] = [];
        const hitCues = roleCues.filter(cue => changedCueIds.has(cue.id));
        for (const cue of hitCues) {
          const change = sideReport.cueChanges.find(item => item.id === cue.id);
          reasons.push('字幕 ' + cue.id + ' ' + (change?.kind === 'added' ? '新增'
            : change?.kind === 'removed' ? '已删除' : '内容或时间已修改'));
        }
        const hitUtterances = pair.utterances.filter(id => changedUtteranceIds.has(id));
        for (const id of hitUtterances) {
          const change = sideReport.utteranceChanges.find(item => item.id === id);
          reasons.push('台词 ' + id + ' ' + (change?.kind === 'added' ? '新增'
            : change?.kind === 'removed' ? '已删除' : '内容或时间已修改'));
        }
        // 对齐移动（同一台词换了字幕编号）也需要重新核对。
        const move = changes.moves.find(item => pair.utterances.includes(item.utterance));
        if (move && !reasons.some(reason => reason.includes('对齐'))) {
          reasons.push('对齐关系变化：' + move.utterance + ' 对应字幕 '
            + move.before.join('/') + ' → ' + move.after.join('/'));
        }
        if (reasons.length) {
          sideReport.affectedPairs.push({
            pairId: pair.id,
            mapping: pair.mapping,
            identity: pair.identity,
            start: pair.start,
            end: pair.end,
            utterances: pair.dialogue
              .filter(line => line.locale === pin.locale || role === 'left')
              .filter((line, index, all) => all.findIndex(other => other.id === line.id) === index)
              .map(line => ({
                id: line.id, text: line.text, start: line.start, end: line.end, locale: line.locale,
              })),
            reasons,
          });
        }
      }
    }
    sides.push(sideReport);
  }
  const needsRereview = sides.some(side => side.changed);
  const affectedCount = sides.reduce((total, side) => total + side.affectedPairs.length, 0);
  return {
    episode: state.episode,
    session: state.session,
    pinned: {
      left: { locale: state.selection.left.locale, revision: state.selection.left.revision },
      right: { locale: state.selection.right.locale, revision: state.selection.right.revision },
    },
    current,
    sides,
    needsRereview,
    summary: needsRereview
      ? '其中一侧已换稿：双语审核固定基于上述两个版本，有 ' + affectedCount
        + ' 个对句受影响，需按报告重新核对后再决定是否沿用或重建场次'
      : '两个语种的当前版本与双语审核所基于的版本一致，无需重新核对',
  };
}
