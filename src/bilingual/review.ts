import { sha } from '../episode/inputs.js';
import { Segmenter } from '../language/segment.js';
import { overlapMillis } from '../episode/time.js';
import { buildPairs, buildScreenRows } from './pairs.js';
import { compilePairs } from './compile.js';
import type {
  BiAdjustment, BiFinding, BiFindingInput, BiPair, BiReview, BiRequirements, BiStats,
  BiCompiledCue, SideVersion,
} from './types.js';

function biFinding(input: BiFindingInput): BiFinding {
  const { message: _message, ...evidence } = input;
  return { ...input, id: sha(evidence) };
}

function plain(line: string): string {
  return line.replace(/<\/?(?:b|i|u)>/gu, '');
}

function rank(findings: BiFinding[]): BiFinding[] {
  return findings.sort((a, b) => {
    const at = a.time?.start ?? Number.MAX_SAFE_INTEGER;
    const bt = b.time?.start ?? Number.MAX_SAFE_INTEGER;
    return at - bt
      || (a.severity === b.severity ? 0 : a.severity === 'block' ? -1 : 1)
      || a.code.localeCompare(b.code, 'en')
      || a.id.localeCompare(b.id, 'en');
  });
}

function structuralFindings(pair: BiPair, requirements: BiRequirements): BiFinding[] {
  const result: BiFinding[] = [];
  const scene = pair.dialogue[0]?.scene ?? null;
  const allCues = [...pair.left, ...pair.right];
  if (pair.mapping === 'one_to_many' || pair.mapping === 'many_to_one' || pair.mapping === 'many_to_many') {
    result.push(biFinding({
      code: 'bi_one_to_many',
      severity: 'review',
      pair: pair.id,
      scene,
      utterances: [...pair.utterances],
      cues: allCues,
      time: { start: pair.start, end: pair.end },
      lines: [...pair.lines],
      dialogue: pair.dialogue,
      evidence: {
        mapping: pair.mapping,
        leftCueCount: pair.left.length,
        rightCueCount: pair.right.length,
        leftCues: pair.left.map(cue => cue.id),
        rightCues: pair.right.map(cue => cue.id),
        overlapMillis: pair.overlapMillis,
        overlapQuality: pair.overlapQuality,
      },
      message: '两份轨道按停顿拆分的粒度不同：同屏对句为 '
        + pair.left.length + ' 条对 ' + pair.right.length + ' 条（' + pair.mapping + '），请逐条核对台词归属',
    }));
  }
  if (pair.mapping === 'left_only' || pair.mapping === 'right_only') {
    const only = pair.mapping === 'left_only' ? pair.left[0] : pair.right[0];
    const role = pair.mapping === 'left_only' ? '左侧' : '右侧';
    result.push(biFinding({
      code: 'bi_unmatched_cue',
      severity: 'review',
      pair: pair.id,
      scene,
      utterances: [],
      cues: allCues,
      time: { start: pair.start, end: pair.end },
      lines: [...pair.lines],
      dialogue: [],
      evidence: {
        side: pair.mapping === 'left_only' ? 'left' : 'right',
        locale: only?.locale ?? '',
        cue: only?.id ?? '',
      },
      message: role + '字幕 ' + (only?.id ?? '') + ' 在另一语种与剧本对齐中找不到可确认的对应台词',
    }));
  }
  if (pair.left.length && pair.right.length && pair.overlapMillis < requirements.minOverlapMs) {
    result.push(biFinding({
      code: 'bi_short_overlap',
      severity: 'review',
      pair: pair.id,
      scene,
      utterances: [...pair.utterances],
      cues: allCues,
      time: { start: pair.start, end: pair.end },
      lines: [...pair.lines],
      dialogue: pair.dialogue,
      evidence: {
        actual: pair.overlapMillis,
        limit: requirements.minOverlapMs,
        quality: pair.overlapQuality,
      },
      message: '两侧字幕真正同时显示的时间只有 ' + pair.overlapMillis + 'ms，低于场次要求 '
        + requirements.minOverlapMs + 'ms',
    }));
  }
  return result;
}

export function computeReview(
  left: SideVersion,
  right: SideVersion,
  requirements: BiRequirements,
  adjustments: readonly BiAdjustment[],
): BiReview {
  const pairs = buildPairs(left, right);
  const screen = buildScreenRows(left, right, pairs);
  const compiled = compilePairs(pairs, adjustments);
  const findings: BiFinding[] = [];
  const segmenters = new Map<string, Segmenter>();

  for (const pair of pairs) {
    findings.push(...structuralFindings(pair, requirements));
  }

  // 时间同屏簇中只有一侧能借剧本确认台词时，报告具体台词与时间。
  for (const row of screen) {
    if (row.identity !== 'one_side') {
      continue;
    }
    const mappedSides = new Set<string>();
    for (const cue of row.cues) {
      const side = cue.role === 'left' ? left : right;
      const rowAlignment = side.cueRow.get(cue.id);
      if (rowAlignment?.utterances.length) {
        mappedSides.add(cue.role);
      }
    }
    const confirmedSide = mappedSides.has('left') ? 'left' : 'right';
    const confirmedLocale = confirmedSide === 'left' ? left.locale : right.locale;
    findings.push(biFinding({
      code: 'bi_identity_one_side',
      severity: 'review',
      pair: row.pairIds[0] ?? null,
      scene: row.dialogue[0]?.scene ?? null,
      utterances: [...row.utterances],
      cues: [...row.cues],
      time: { start: row.start, end: row.end },
      lines: row.cues.flatMap(cue => cue.lines),
      dialogue: row.dialogue.filter(line => line.locale === confirmedLocale),
      evidence: {
        confirmedSide,
        confirmedLocale,
        unmappedSide: confirmedSide === 'left' ? 'right' : 'left',
        cueIds: row.cues.map(cue => cue.id),
        start: row.start,
        end: row.end,
      },
      message: '同屏内容中只有' + (confirmedSide === 'left' ? '左侧' : '右侧')
        + '能依据剧本确认是哪句台词，另一侧无法确认归属，需人工核对',
    }));
  }

  const pairById = new Map(pairs.map(pair => [pair.id, pair]));

  for (const cue of compiled) {
    const pair = pairById.get(cue.pairId);
    if (!pair) {
      continue;
    }
    const allCues = [...pair.left, ...pair.right];

    if (cue.lines.length > requirements.maxTotalLines) {
      findings.push(biFinding({
        code: 'bi_line_overflow',
        severity: 'block',
        pair: pair.id,
        scene: pair.dialogue[0]?.scene ?? null,
        utterances: [...cue.utterances],
        cues: allCues,
        time: { start: cue.start, end: cue.end },
        lines: [...cue.lines],
        dialogue: pair.dialogue.filter(line => cue.utterances.includes(line.id)),
        evidence: {
          actual: cue.lines.length,
          limit: requirements.maxTotalLines,
          compiledKey: cue.key,
          start: cue.start,
          end: cue.end,
        },
        message: '双语同屏合计 ' + cue.lines.length + ' 行，超过场次要求的 '
          + requirements.maxTotalLines + ' 行，会遮挡画面，请拆分或调整排版',
      }));
    }

    // 逐行按其来源语种计量显示宽度。
    const originQueue = new Map<string, BiPair['lineOrigin'][number][]>();
    for (const origin of pair.lineOrigin) {
      const queue = originQueue.get(origin.text) ?? [];
      queue.push(origin);
      originQueue.set(origin.text, queue);
    }
    cue.lines.forEach((line, index) => {
      const queue = originQueue.get(line);
      const origin = queue?.shift();
      const locale = origin?.locale ?? pair.left[0]?.locale ?? pair.right[0]?.locale ?? 'en';
      let segmenter = segmenters.get(locale);
      if (!segmenter) {
        segmenter = new Segmenter(locale);
        segmenters.set(locale, segmenter);
      }
      const columns = segmenter.measure(plain(line)).columns;
      if (columns > requirements.maxColumns) {
        findings.push(biFinding({
          code: 'bi_width_overflow',
          severity: 'block',
          pair: pair.id,
          scene: pair.dialogue[0]?.scene ?? null,
          utterances: [...cue.utterances],
          cues: allCues,
          time: { start: cue.start, end: cue.end },
          lines: [line],
          dialogue: pair.dialogue.filter(item => cue.utterances.includes(item.id)),
          evidence: {
            line: index + 1,
            actual: columns,
            limit: requirements.maxColumns,
            locale,
            compiledKey: cue.key,
          },
          message: '双语字幕第 ' + (index + 1) + ' 行宽 ' + columns + ' 列，超过场次要求 '
            + requirements.maxColumns + ' 列',
        }));
      }
    });

    for (const zone of requirements.reserved) {
      const overlap = overlapMillis(cue, zone);
      if (overlap > 0) {
        findings.push(biFinding({
          code: 'bi_reserved_space',
          severity: 'block',
          pair: pair.id,
          scene: pair.dialogue[0]?.scene ?? null,
          utterances: [...cue.utterances],
          cues: allCues,
          time: {
            start: Math.max(cue.start, zone.start),
            end: Math.min(cue.end, zone.end),
          },
          lines: [...cue.lines],
          dialogue: pair.dialogue.filter(line => cue.utterances.includes(line.id)),
          evidence: {
            reserved: zone.id,
            reason: zone.reason,
            zoneStart: zone.start,
            zoneEnd: zone.end,
            overlapMillis: overlap,
            compiledKey: cue.key,
          },
          message: '字幕在 ' + Math.max(cue.start, zone.start) + '–'
            + Math.min(cue.end, zone.end) + 'ms 占用了现场预留时段「' + zone.reason
            + '」（' + zone.id + '），请调整时间避让',
        }));
      }
    }

    // 译文悬挂：成片窗口晚于其所对应台词的结束时间。
    const anchorEnds = pair.dialogue
      .filter(line => cue.utterances.includes(line.id))
      .map(line => line.end);
    const anchorEnd = anchorEnds.length ? Math.max(...anchorEnds) : pair.end;
    if (cue.end > anchorEnd + requirements.maxHangMs) {
      findings.push(biFinding({
        code: 'bi_hanging_translation',
        severity: 'review',
        pair: pair.id,
        scene: pair.dialogue[0]?.scene ?? null,
        utterances: [...cue.utterances],
        cues: allCues,
        time: { start: anchorEnd, end: cue.end },
        lines: [...cue.lines],
        dialogue: pair.dialogue.filter(line => cue.utterances.includes(line.id)),
        evidence: {
          cueEnd: cue.end,
          utteranceEnd: anchorEnd,
          excess: cue.end - anchorEnd,
          limit: requirements.maxHangMs,
          compiledKey: cue.key,
        },
        message: '该句译文在台词结束后仍挂屏 ' + (cue.end - anchorEnd)
          + 'ms，人物已切到下一句时可能仍显示前一句译文',
      }));
    }
  }

  // 成片字幕必须顺序排列、互不重叠，否则无法生成合规 SRT/VTT。
  for (let index = 1; index < compiled.length; index++) {
    const previous = compiled[index - 1]!;
    const current = compiled[index]!;
    if (current.start < previous.end) {
      const previousPair = pairById.get(previous.pairId);
      findings.push(biFinding({
        code: 'bi_schedule_overlap',
        severity: 'block',
        pair: current.pairId,
        scene: previousPair?.dialogue[0]?.scene ?? null,
        utterances: [...new Set([...previous.utterances, ...current.utterances])],
        cues: previousPair ? [...previousPair.left, ...previousPair.right] : [],
        time: { start: current.start, end: previous.end },
        lines: [...previous.lines, ...current.lines],
        dialogue: [
          ...(previousPair?.dialogue.filter(line => previous.utterances.includes(line.id)) ?? []),
          ...(pairById.get(current.pairId)?.dialogue.filter(line => current.utterances.includes(line.id)) ?? []),
        ],
        evidence: {
          previousKey: previous.key,
          currentKey: current.key,
          previousEnd: previous.end,
          currentStart: current.start,
          overlapMillis: previous.end - current.start,
        },
        message: '调整后的双语字幕 ' + previous.key + ' 与 ' + current.key
          + ' 时间重叠，成片轨道不允许重叠，请重新调整时间',
      }));
    }
  }

  const ranked = rank(findings);
  for (const pair of pairs) {
    pair.issueIds = ranked.filter(finding => finding.pair === pair.id).map(finding => finding.id);
  }
  const stats: BiStats = {
    pairs: pairs.length,
    leftCues: left.revision.input.track.cues.length,
    rightCues: right.revision.input.track.cues.length,
    utterances: new Set(pairs.flatMap(pair => pair.utterances)).size,
    oneToMany: pairs.filter(pair =>
      pair.mapping === 'one_to_many' || pair.mapping === 'many_to_one' || pair.mapping === 'many_to_many').length,
    identityOneSide: screen.filter(row => row.identity === 'one_side').length,
    unmatched: pairs.filter(pair => pair.mapping === 'left_only' || pair.mapping === 'right_only').length,
    reservedHits: ranked.filter(finding => finding.code === 'bi_reserved_space').length,
    blocking: ranked.filter(finding => finding.severity === 'block').length,
    reviewing: ranked.filter(finding => finding.severity === 'review').length,
    compiledCues: compiled.length,
  };
  return { pairs, screen, findings: ranked, compiled, stats };
}

// 保留宽度检查辅助的导出形态（建议命令可复用）。
export function measureLine(locale: string, line: string): { columns: number; characters: number } {
  return new Segmenter(locale).measure(plain(line));
}
