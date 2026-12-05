import { sha } from '../episode/inputs.js';
import type { Cue } from '../episode/track.js';
import { overlapMillis, overlapQuality } from '../episode/time.js';
import type {
  BiCueRef, BiDialogueRef, BiPair, BiScreenRow, BiRole, IdentityStatus, PairMapping, SideVersion,
} from './types.js';

interface Dsu {
  add(key: string): void;
  find(key: string): string;
  union(a: string, b: string): void;
  groups(): Map<string, string[]>;
}

function dsu(): Dsu {
  const parent = new Map<string, string>();
  return {
    add(key) {
      if (!parent.has(key)) {
        parent.set(key, key);
      }
    },
    find(key) {
      let root = key;
      while (parent.get(root) !== root) {
        root = parent.get(root)!;
      }
      let cursor = key;
      while (parent.get(cursor) !== cursor) {
        const next = parent.get(cursor)!;
        parent.set(cursor, root);
        cursor = next;
      }
      return root;
    },
    union(a, b) {
      this.add(a);
      this.add(b);
      const ra = this.find(a);
      const rb = this.find(b);
      if (ra !== rb) {
        parent.set(ra, rb);
      }
    },
    groups() {
      const result = new Map<string, string[]>();
      for (const key of parent.keys()) {
        const root = this.find(key);
        const list = result.get(root) ?? [];
        list.push(key);
        result.set(root, list);
      }
      return result;
    },
  };
}

export const cueNode = (role: BiRole, id: string): string => role + ':' + id;

function cueRef(role: BiRole, locale: string, cue: Cue): BiCueRef {
  return {
    role,
    locale,
    id: cue.id,
    start: cue.start,
    end: cue.end,
    lines: [...cue.lines],
  };
}

function sortCues(cues: Cue[]): Cue[] {
  return [...cues].sort((a, b) => a.start - b.start || a.end - b.end
    || a.id.localeCompare(b.id, 'en', { numeric: true }));
}

function dialogueOf(side: SideVersion, ids: readonly string[]): BiDialogueRef[] {
  const result: BiDialogueRef[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const line = side.utteranceById.get(id);
    if (!line || seen.has(id + '@' + side.locale)) {
      continue;
    }
    seen.add(id + '@' + side.locale);
    result.push({
      id: line.id,
      locale: side.locale,
      speaker: line.speaker,
      scene: line.scene,
      start: line.start,
      end: line.end,
      text: line.source,
    });
  }
  return result;
}

function orderedUtteranceIds(left: SideVersion, right: SideVersion, ids: Iterable<string>): string[] {
  const startOf = new Map<string, number>();
  for (const id of ids) {
    const l = left.utteranceById.get(id);
    const r = right.utteranceById.get(id);
    const starts = [l?.start, r?.start].filter((value): value is number => value !== undefined);
    startOf.set(id, starts.length ? Math.min(...starts) : Number.MAX_SAFE_INTEGER);
  }
  return [...new Set(ids)].sort((a, b) => (startOf.get(a)! - startOf.get(b)!) || a.localeCompare(b, 'en'));
}

function mappingOf(leftCount: number, rightCount: number): PairMapping {
  if (leftCount > 0 && rightCount === 0) {
    return 'left_only';
  }
  if (leftCount === 0 && rightCount > 0) {
    return 'right_only';
  }
  if (leftCount === 1 && rightCount === 1) {
    return 'one_to_one';
  }
  if (leftCount === 1 && rightCount > 1) {
    return 'one_to_many';
  }
  if (leftCount > 1 && rightCount === 1) {
    return 'many_to_one';
  }
  return 'many_to_many';
}

function identityOf(leftMapped: boolean, rightMapped: boolean): IdentityStatus {
  if (leftMapped && rightMapped) {
    return 'confirmed';
  }
  if (leftMapped || rightMapped) {
    return 'one_side';
  }
  return 'none';
}

export function buildPairs(left: SideVersion, right: SideVersion): BiPair[] {
  const nodes = dsu();
  for (const cue of left.revision.input.track.cues) {
    nodes.add(cueNode('left', cue.id));
  }
  for (const cue of right.revision.input.track.cues) {
    nodes.add(cueNode('right', cue.id));
  }
  // 以剧本台词标识为桥梁：两侧对齐组共享同一句台词即属于同一对句组件。
  for (const leftCue of left.revision.input.track.cues) {
    const leftRow = left.cueRow.get(leftCue.id);
    for (const rightCue of right.revision.input.track.cues) {
      const rightRow = right.cueRow.get(rightCue.id);
      if (!leftRow || !rightRow) {
        continue;
      }
      const shared = leftRow.utterances.some(id => rightRow.utterances.includes(id));
      if (shared) {
        nodes.union(cueNode('left', leftCue.id), cueNode('right', rightCue.id));
      }
    }
  }

  const pairs: BiPair[] = [];
  for (const groupNodes of nodes.groups().values()) {
    const leftCues: Cue[] = [];
    const rightCues: Cue[] = [];
    for (const node of groupNodes) {
      const [role, id] = node.split(':') as [BiRole, string];
      const side = role === 'left' ? left : right;
      const cue = side.cueById.get(id);
      if (!cue) {
        continue;
      }
      (role === 'left' ? leftCues : rightCues).push(cue);
    }
    const sortedLeft = sortCues(leftCues);
    const sortedRight = sortCues(rightCues);
    const leftRefs = sortedLeft.map(cue => cueRef('left', left.locale, cue));
    const rightRefs = sortedRight.map(cue => cueRef('right', right.locale, cue));

    const utteranceIdSet = new Set<string>();
    let leftMapped = false;
    let rightMapped = false;
    for (const cue of sortedLeft) {
      const row = left.cueRow.get(cue.id);
      if (row?.utterances.length) {
        leftMapped = true;
        row.utterances.forEach(id => utteranceIdSet.add(id));
      }
    }
    for (const cue of sortedRight) {
      const row = right.cueRow.get(cue.id);
      if (row?.utterances.length) {
        rightMapped = true;
        row.utterances.forEach(id => utteranceIdSet.add(id));
      }
    }
    const utterances = orderedUtteranceIds(left, right, utteranceIdSet);
    const dialogue = [
      ...dialogueOf(left, utterances),
      ...dialogueOf(right, utterances),
    ];

    const start = Math.min(
      ...[...leftRefs, ...rightRefs].map(cue => cue.start),
    );
    const end = Math.max(
      ...[...leftRefs, ...rightRefs].map(cue => cue.end),
    );
    const leftEnvelope = leftRefs.length
      ? { start: Math.min(...leftRefs.map(cue => cue.start)), end: Math.max(...leftRefs.map(cue => cue.end)) }
      : null;
    const rightEnvelope = rightRefs.length
      ? { start: Math.min(...rightRefs.map(cue => cue.start)), end: Math.max(...rightRefs.map(cue => cue.end)) }
      : null;
    const pairOverlapMillis = leftEnvelope && rightEnvelope
      ? overlapMillis(leftEnvelope, rightEnvelope)
      : 0;
    const pairOverlapQuality = leftEnvelope && rightEnvelope
      ? overlapQuality(leftEnvelope, rightEnvelope)
      : 0;

    const lines: string[] = [];
    const lineOrigin: BiPair['lineOrigin'] = [];
    for (const cue of sortedLeft) {
      for (const line of cue.lines) {
        lines.push(line);
        lineOrigin.push({ text: line, role: 'left', locale: left.locale, cue: cue.id });
      }
    }
    for (const cue of sortedRight) {
      for (const line of cue.lines) {
        lines.push(line);
        lineOrigin.push({ text: line, role: 'right', locale: right.locale, cue: cue.id });
      }
    }

    const id = sha({
      kind: 'bi-pair',
      episode: left.revision.input.script.episode,
      leftRevision: left.revisionId,
      rightRevision: right.revisionId,
      nodes: [...groupNodes].sort(),
    });
    pairs.push({
      id,
      index: pairs.length,
      mapping: mappingOf(leftRefs.length, rightRefs.length),
      identity: identityOf(leftMapped, rightMapped),
      start,
      end,
      overlapMillis: pairOverlapMillis,
      overlapQuality: pairOverlapQuality,
      utterances,
      dialogue,
      left: leftRefs,
      right: rightRefs,
      lines,
      lineOrigin,
      issueIds: [],
    });
  }
  return pairs.sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id, 'en'))
    .map((pair, index) => ({ ...pair, index }));
}

/** 时间上真正同屏的字幕块连通簇：跨两侧按正重叠连边。 */
export function buildScreenRows(left: SideVersion, right: SideVersion, pairs: BiPair[]): BiScreenRow[] {
  const allLeft = left.revision.input.track.cues;
  const allRight = right.revision.input.track.cues;
  const graph = dsu();
  for (const cue of allLeft) {
    graph.add(cueNode('left', cue.id));
  }
  for (const cue of allRight) {
    graph.add(cueNode('right', cue.id));
  }
  for (const l of allLeft) {
    for (const r of allRight) {
      if (overlapMillis(l, r) > 0) {
        graph.union(cueNode('left', l.id), cueNode('right', r.id));
      }
    }
  }
  const cueToPair = new Map<string, string>();
  for (const pair of pairs) {
    for (const cue of [...pair.left, ...pair.right]) {
      cueToPair.set(cueNode(cue.role, cue.id), pair.id);
    }
  }
  const rows: BiScreenRow[] = [];
  for (const groupNodes of graph.groups().values()) {
    const refs: BiCueRef[] = [];
    const utteranceIds = new Set<string>();
    let leftMapped = false;
    let rightMapped = false;
    for (const node of groupNodes) {
      const [role, id] = node.split(':') as [BiRole, string];
      const side = role === 'left' ? left : right;
      const cue = side.cueById.get(id);
      if (!cue) {
        continue;
      }
      refs.push(cueRef(role, side.locale, cue));
      const row = side.cueRow.get(id);
      if (row?.utterances.length) {
        (role === 'left' ? (leftMapped = true) : (rightMapped = true));
        row.utterances.forEach(uid => utteranceIds.add(uid));
      }
    }
    if (!refs.length) {
      continue;
    }
    refs.sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id, 'en', { numeric: true }));
    const utterances = orderedUtteranceIds(left, right, utteranceIds);
    const pairIds = [...new Set(groupNodes.map(node => cueToPair.get(node)).filter((id): id is string => !!id))];
    rows.push({
      id: sha({ kind: 'bi-screen', nodes: [...groupNodes].sort() }),
      start: Math.min(...refs.map(cue => cue.start)),
      end: Math.max(...refs.map(cue => cue.end)),
      cues: refs,
      utterances,
      dialogue: [...dialogueOf(left, utterances), ...dialogueOf(right, utterances)],
      pairIds,
      identity: identityOf(leftMapped, rightMapped),
    });
  }
  return rows.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id, 'en'));
}
