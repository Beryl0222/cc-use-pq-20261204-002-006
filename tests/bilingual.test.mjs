import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BiJournal,
  biWorklist,
  computeReview,
  compilePairs,
  parseAdjustment,
  proposeSplit,
  readBiRequest,
  readBiFilters,
  readRequirements,
  recheckBi,
  sideVersionFromRevision,
  verifyBiBundle,
  buildBiBundle,
  loadSelection,
  materializeBi,
  unresolvedBi,
} from '../dist/bilingual/index.js';
import { parseInput, revision } from '../dist/review/inspection.js';
import { Journal } from '../dist/storage/journal.js';
import { readRequest } from '../dist/review/state.js';
import { sample, submit, temporary } from './support.mjs';

const zhData = () => JSON.parse(readFileSync(new URL('../fixtures/river-04-zh.json', import.meta.url), 'utf8'));

function sidesFromFixtures(requirements = readRequirements({})) {
  const zhRev = revision(parseInput(zhData()), null);
  const enRev = revision(parseInput(sample()), null);
  const left = sideVersionFromRevision('left', { locale: 'zh-CN', revision: zhRev.id }, zhRev, 'proof-left');
  const right = sideVersionFromRevision('right', { locale: 'en', revision: enRev.id }, enRev, 'proof-right');
  const review = computeReview(left, right, requirements, []);
  return { left, right, review, zhRev, enRev };
}

test('two vendor tracks are paired through script identity and reported with lines and times', () => {
  const { review } = sidesFromFixtures();
  assert.equal(review.stats.pairs, 3);
  assert.equal(review.stats.blocking, 0);
  assert.equal(review.stats.reviewing, 2);
  const byMapping = Object.fromEntries(review.pairs.map(pair => [pair.mapping, pair]));
  assert.equal(byMapping.many_to_one.left.map(cue => cue.id).join(','), '1,2');
  assert.equal(byMapping.many_to_one.right.map(cue => cue.id).join(','), '1');
  assert.equal(byMapping.one_to_many.left.map(cue => cue.id).join(','), '3');
  assert.equal(byMapping.one_to_many.right.map(cue => cue.id).join(','), '2,3');
  const splitFindings = review.findings.filter(item => item.code === 'bi_one_to_many');
  assert.equal(splitFindings.length, 2);
  const dock = splitFindings.find(item => item.pair === byMapping.many_to_one.id);
  assert.deepEqual(dock.evidence.leftCues, ['1', '2']);
  assert.deepEqual(dock.evidence.rightCues, ['1']);
  assert.deepEqual(dock.time, { start: 1000, end: 4000 });
  assert.ok(dock.dialogue.some(line => line.id === 'u1' && line.text === '银铃给你。' && line.start === 1000));
  assert.ok(dock.dialogue.some(line => line.id === 'u2' && line.text === '等我回来。' && line.end === 4000));
  assert.ok(dock.lines.includes('Take the silver bell.') && dock.lines.includes('Wait here.'));
});

test('session requirements turn layout and reserved-space conflicts into blocking findings', () => {
  const requirements = readRequirements({
    maxTotalLines: 3,
    reserved: [{ id: 'logo', start: 8300, end: 8900, reason: '活动标识留白' }],
  });
  const { review } = sidesFromFixtures(requirements);
  assert.equal(review.stats.blocking, 2);
  const overflow = review.findings.find(item => item.code === 'bi_line_overflow');
  assert.equal(overflow.severity, 'block');
  assert.equal(overflow.evidence.actual, 4);
  assert.equal(overflow.evidence.limit, 3);
  const reserved = review.findings.find(item => item.code === 'bi_reserved_space');
  assert.equal(reserved.severity, 'block');
  assert.equal(reserved.evidence.reserved, 'logo');
  assert.deepEqual(reserved.time, { start: 8300, end: 8900 });
  assert.equal(reserved.dialogue[0]?.id, 'u4');
  // 预留时段重叠本身被校验拒绝。
  assert.throws(() => readRequirements({ reserved: [
    { id: 'a', start: 1000, end: 2000, reason: 'a' },
    { id: 'b', start: 1500, end: 2500, reason: 'b' },
  ] }), { code: 'overlap' });
});

test('when only one side can confirm the sentence, the screen row names the line and time', () => {
  const { left, right, review } = sidesFromFixtures();
  // 把英文第 4 条的剧本对齐抹掉：时间上仍与中文 u4 同屏，但只有中文侧能确认台词。
  right.cueRow.set('4', { scene: 'inn', utterances: [], cues: ['4'], quality: 0, anchored: false });
  const fresh = computeReview(left, right, readRequirements({}), []);
  const identity = fresh.findings.find(item => item.code === 'bi_identity_one_side');
  assert.ok(identity);
  assert.equal(identity.evidence.confirmedSide, 'left');
  assert.deepEqual(identity.time, { start: 8000, end: 9200 });
  assert.ok(identity.dialogue.some(line => line.id === 'u4' && line.text === '别惊动伙计。'));
  assert.ok(identity.cues.some(cue => cue.role === 'left' && cue.id === '4'));
  assert.ok(identity.cues.some(cue => cue.role === 'right' && cue.id === '4'));
  assert.ok(fresh.findings.some(item => item.code === 'bi_unmatched_cue'));
  void review;
});

test('a translation that hangs after the line ends is reported with the lingering tail', () => {
  const { left, review } = sidesFromFixtures(readRequirements({ maxHangMs: 600 }));
  void review;
  const cue4 = left.revision.input.track.cues.find(cue => cue.id === '4');
  cue4.end = 9900; // u4 ends at 9200：译文多挂 700ms，超过 600ms 容忍
  const fresh = computeReview(left, sidesFromFixtures(readRequirements({ maxHangMs: 600 })).right,
    readRequirements({ maxHangMs: 600 }), []);
  const hang = fresh.findings.find(item => item.code === 'bi_hanging_translation');
  assert.ok(hang);
  assert.equal(hang.severity, 'review');
  assert.equal(hang.evidence.excess, 700);
  assert.deepEqual(hang.time, { start: 9200, end: 9900 });
  assert.ok(hang.dialogue.some(line => line.id === 'u4'));
});

test('adjustments preserve every approved source line and refuse cross-sentence reassignments', () => {
  const requirements = readRequirements({ maxTotalLines: 3, maxRetimeMs: 3000 });
  const { left, right, review } = sidesFromFixtures(requirements);
  const dockPair = review.pairs.find(pair => pair.mapping === 'many_to_one');
  const proposal = proposeSplit(dockPair, left, right);
  assert.ok(proposal);
  assert.equal(proposal.parts.length, 2);
  const parsed = parseAdjustment({ ...proposal, editor: 'e', reason: 'r' }, dockPair, requirements);
  assert.equal(parsed.action, 'split');
  const compiled = compilePairs([dockPair], [{ ...parsed, id: 'x', editor: 'e', reason: 'r' }]);
  assert.deepEqual(compiled.map(cue => cue.lines), [
    ['银铃给你。', 'Take the silver bell.'],
    ['等我回来。', 'Wait here.'],
  ]);

  assert.throws(() => parseAdjustment({
    pair: dockPair.id, action: 'split', editor: 'e', reason: 'r',
    parts: [{ utterances: ['u1'], start: 1000, end: 2600, lines: ['银铃给你。', 'Take the silver bell.'] }],
  }, dockPair, requirements), { code: 'bi_adjustment_invalid' });

  assert.throws(() => parseAdjustment({
    pair: dockPair.id, action: 'retime', editor: 'e', reason: 'r',
    start: 1000, end: 99999,
  }, dockPair, requirements), { code: 'bi_adjustment_invalid' });

  const far = parseAdjustment({
    pair: dockPair.id, action: 'retime', editor: 'e', reason: 'r',
    start: 1000, end: 3900,
  }, dockPair, requirements);
  assert.equal(far.action, 'retime');
});

test('the durable bilingual session gates delivery, emits a verifiable package and tracks drift', t => {
  const folder = temporary(t);
  const root = join(folder, 'workspace');
  const enStore = new Journal(root, 'river-04', 'en', true);
  const zhStore = new Journal(root, 'river-04', 'zh-CN', true);
  const enData = sample();
  const zhDataRow = zhData();
  enStore.commit(readRequest({ request: 'en-import', expected: null, operation: { kind: 'replace', data: enData } }));
  enStore.commit(readRequest({ request: 'en-deliver', expected: enStore.load().generation, operation: { kind: 'deliver', format: 'vtt' } }));
  zhStore.commit(readRequest({ request: 'zh-import', expected: null, operation: { kind: 'replace', data: zhDataRow } }));
  zhStore.commit(readRequest({ request: 'zh-deliver', expected: zhStore.load().generation, operation: { kind: 'deliver', format: 'srt' } }));
  const enRev = enStore.load().revisions.at(-1).id;
  const zhRev = zhStore.load().revisions.at(-1).id;

  const bi = new BiJournal(root, 'river-04', 'bi-case', true);
  const requirements = {
    maxTotalLines: 3,
    reserved: [{ id: 'logo', start: 8300, end: 8900, reason: '标识留白' }],
  };
  const openRequest = readBiRequest({
    request: 'bi-open', expected: null,
    operation: { kind: 'open', selection: {
      left: { locale: 'zh-CN', revision: zhRev },
      right: { locale: 'en', revision: enRev },
    }, requirements },
  });
  const opened = bi.commit(openRequest);
  assert.equal(opened.receipt.kind, 'open');
  assert.equal(bi.load().review.stats.blocking, 2);

  // 硬性问题未消除时禁止签发。
  assert.throws(() => bi.commit(readBiRequest({
    request: 'bi-deliver-early', expected: bi.load().generation,
    operation: { kind: 'deliver', format: 'srt' },
  })), { code: 'delivery_blocked' });
  assert.equal(bi.load().deliveries.length, 0);

  // 拆分调整 P1。
  const state0 = bi.load();
  const dockPair = state0.review.pairs.find(pair => pair.mapping === 'many_to_one');
  const sides = sideVersionsFromStores(root, zhRev, enRev);
  const proposal = proposeSplit(dockPair, sides.left, sides.right);
  bi.commit(readBiRequest({
    request: 'bi-split', expected: bi.load().generation,
    operation: { kind: 'adjust', adjustment: { ...proposal, editor: 'editor', reason: '按句拆分' } },
  }));

  // 避让预留时段的时间调整 P3。
  const state1 = bi.load();
  const lastPair = state1.review.pairs.find(pair => pair.mapping === 'one_to_one');
  bi.commit(readBiRequest({
    request: 'bi-retime', expected: bi.load().generation,
    operation: { kind: 'adjust', adjustment: { pair: lastPair.id, action: 'retime', start: 8000, end: 8250, editor: 'editor', reason: '避让' } },
  }));
  const state2 = bi.load();
  assert.equal(state2.review.stats.blocking, 0);
  assert.equal(state2.review.stats.compiledCues, 4);

  // 放行两条一条对多条的人工核对结论。
  const work = biWorklist(state2, readBiFilters({ codes: ['bi_one_to_many'] }));
  assert.equal(work.items.length, 2);
  let expected = bi.load().generation;
  for (const [index, item] of work.items.entries()) {
    const result = bi.commit(readBiRequest({
      request: 'waive-' + index, expected,
      operation: { kind: 'decide', decision: {
        finding: item.issue.id, outcome: 'waive', reviewer: 'editor', reason: '已核对' + index,
      } },
    }));
    expected = result.receipt.generation;
  }
  assert.deepEqual(unresolvedBi(bi.load()), []);

  const deliverRequest = readBiRequest({
    request: 'bi-deliver', expected: bi.load().generation,
    operation: { kind: 'deliver', format: 'vtt' },
  });
  const delivered = bi.commit(deliverRequest);
  assert.ok(delivered.receipt.delivery);
  // 同一请求原样重提得到同一回执。
  const replay = bi.commit(deliverRequest);
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.receipt, delivered.receipt);

  const state3 = bi.load();
  const bundle = buildBiBundle(root, state3, delivered.receipt.delivery);
  const out = materializeBi(join(folder, 'bi-out'), bundle);
  const verified = verifyBiBundle(out);
  assert.equal(verified.cues, 4);
  assert.equal(verified.pairs, 3);
  assert.equal(verified.decisions, 2);
  assert.equal(verified.sources.length, 2);
  assert.deepEqual(verified.manifest.pins.map(pin => pin.revision), [zhRev, enRev]);

  // 篡改成片字节会被接收端发现。
  const vttPath = join(out, 'bilingual.vtt');
  const original = readFileSync(vttPath, 'utf8');
  writeFileSync(vttPath, original.replace('银铃给你。', '银铃给我。'));
  assert.throws(() => verifyBiBundle(out), { code: 'release_file_hash' });
  writeFileSync(vttPath, original);
  assert.doesNotThrow(() => verifyBiBundle(out));

  // 一侧换稿后，重核对报告定位固定版本与受影响对句；原包仍可校验。
  const zhRevised = zhData();
  zhRevised.track.body = zhRevised.track.body.replace('别惊动伙计。', '别惊动任何人。');
  zhStore.commit(readRequest({ request: 'zh-revise', expected: zhStore.load().generation, operation: { kind: 'replace', data: zhRevised } }));
  const recheck = recheckBi(root, bi.load());
  assert.equal(recheck.needsRereview, true);
  assert.equal(recheck.pinned.left.revision, zhRev);
  assert.notEqual(recheck.current.left.revision, zhRev);
  const zhSide = recheck.sides.find(side => side.role === 'left');
  assert.ok(zhSide.cueChanges.some(change => change.id === '4' && change.kind === 'changed'));
  assert.ok(zhSide.affectedPairs.some(pair => pair.reasons.some(reason => reason.includes('字幕 4'))));
  assert.equal(verifyBiBundle(out).cues, 4);

  // 筛选与分页。
  const page = biWorklist(bi.load(), readBiFilters({ statuses: ['waived'], limit: 1 }));
  assert.equal(page.items.length, 1);
  assert.equal(page.next, 1);
});

test('a bilingual selection may pin either a revision or the signed delivery id', t => {
  const folder = temporary(t);
  const root = join(folder, 'workspace');
  const enStore = new Journal(root, 'river-04', 'en', true);
  const zhStore = new Journal(root, 'river-04', 'zh-CN', true);
  submit(enStore, 'en-import', { kind: 'replace', data: sample() });
  const enDelivery = submit(enStore, 'en-deliver', { kind: 'deliver', format: 'srt' });
  submit(zhStore, 'zh-import', { kind: 'replace', data: zhData() });
  const zhDelivery = submit(zhStore, 'zh-deliver', { kind: 'deliver', format: 'srt' });
  const pair = loadSelection(root, 'river-04', {
    left: { locale: 'zh-CN', delivery: zhDelivery.receipt.delivery },
    right: { locale: 'en', delivery: enDelivery.receipt.delivery },
  });
  assert.equal(pair.left.revisionId, zhStore.load().revisions.at(-1).id);
  assert.equal(pair.right.revisionId, enStore.load().revisions.at(-1).id);
  assert.equal(pair.left.deliveryId, zhDelivery.receipt.delivery);
  assert.throws(() => loadSelection(root, 'river-04', {
    left: { locale: 'zh-CN' }, right: { locale: 'en', revision: enStore.load().revisions.at(-1).id },
  }), { code: 'invalid_input' });
});

test('CLI exposes bilingual help and usage errors with the desk error envelope', () => {
  const help = spawnSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /bi-apply/u);
  assert.match(help.stdout, /bilingual <子命令>/u);
  const bad = spawnSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, 'bi-nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  const body = JSON.parse(bad.stderr);
  assert.equal(body.error, 'usage');
});

function sideVersionsFromStores(root, zhRev, enRev) {
  const zhJournal = new Journal(root, 'river-04', 'zh-CN', false);
  const enJournal = new Journal(root, 'river-04', 'en', false);
  const zhRevision = zhJournal.load().revisions.find(item => item.id === zhRev);
  const enRevision = enJournal.load().revisions.find(item => item.id === enRev);
  return {
    left: sideVersionFromRevision('left', { locale: 'zh-CN', revision: zhRev }, zhRevision, 'p'),
    right: sideVersionFromRevision('right', { locale: 'en', revision: enRev }, enRevision, 'p'),
  };
}
