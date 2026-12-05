import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const cliPath = new URL('../dist/cli.js', import.meta.url).pathname;
const folder = mkdtempSync(join(tmpdir(), 'caption-bi-'));
const root = join(folder, 'workspace');
const exportsDir = join(folder, 'exports');
const session = 'learning-04';

function cli(args, status = 0) {
  const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
  assert.equal(result.status, status, 'CLI ' + args[0] + ' 失败: ' + result.stderr);
  return JSON.parse(status === 0 ? result.stdout : result.stderr);
}

function writeRequest(name, payload) {
  const file = join(folder, name + '.json');
  writeFileSync(file, JSON.stringify(payload));
  return file;
}

function monoApply(locale, requestId, expected, operation, name) {
  const file = writeRequest(name, { request: requestId, expected, operation });
  return cli(['apply', root, 'river-04', locale, file]);
}

function biApply(requestId, expected, operation, name) {
  const file = writeRequest(name, { request: requestId, expected, operation });
  return cli(['bi-apply', root, 'river-04', session, file]);
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const zh = JSON.parse(readFileSync(new URL('../fixtures/river-04-zh.json', import.meta.url), 'utf8'));
const en = JSON.parse(readFileSync(new URL('../fixtures/river-04.json', import.meta.url), 'utf8'));

try {
  // 1. 两个语种各自完成单语审核与签发（单语发行链路保持可用）。
  const zhImport = monoApply('zh-CN', 'zh-import', null, { kind: 'replace', data: zh }, 'zh-import');
  const zhDeliver = monoApply('zh-CN', 'zh-deliver', zhImport.generation, { kind: 'deliver', format: 'srt' }, 'zh-deliver');
  assert.ok(zhDeliver.delivery);
  const enImport = monoApply('en', 'en-import', null, { kind: 'replace', data: en }, 'en-import');
  const enDeliver = monoApply('en', 'en-deliver', enImport.generation, { kind: 'deliver', format: 'vtt' }, 'en-deliver');
  assert.ok(enDeliver.delivery);

  const versions = cli(['bi-versions', root, 'river-04']);
  assert.deepEqual(versions.locales.map(item => item.locale), ['en', 'zh-CN']);
  const zhInfo = versions.locales.find(item => item.locale === 'zh-CN');
  assert.equal(zhInfo.revisions[0].delivered, true);

  // 未签发或不存在的版本不能选入双语场次。
  const specMissing = writeRequest('spec-missing', {
    root, episode: 'river-04',
    selection: { left: { locale: 'zh-CN', revision: '0'.repeat(64) }, right: { locale: 'en', revision: enImport.revision } },
  });
  assert.equal(cli(['bi-inspect', specMissing], 1).error, 'bi_revision_missing');
  const specSame = writeRequest('spec-same', {
    root, episode: 'river-04',
    selection: { left: { locale: 'en', revision: enImport.revision }, right: { locale: 'en', revision: enImport.revision } },
  });
  assert.equal(cli(['bi-inspect', specSame], 1).error, 'bi_same_locale');

  // 2. 建立双语场次并审核真正同屏的内容。
  const requirements = {
    minOverlapMs: 200,
    maxTotalLines: 3,
    maxColumns: 42,
    maxHangMs: 600,
    maxRetimeMs: 3000,
    reserved: [
      { id: 'venue-logo', start: 8300, end: 8900, reason: '现场右下角活动标识需要留出画面' },
    ],
  };
  const open = biApply('bi-open', null, {
    kind: 'open',
    selection: {
      left: { locale: 'zh-CN', revision: zhImport.revision },
      right: { locale: 'en', revision: enImport.revision },
    },
    requirements,
  }, 'bi-open');
  assert.equal(open.kind, 'open');

  const specOk = writeRequest('spec-ok', {
    root, episode: 'river-04',
    selection: {
      left: { locale: 'zh-CN', revision: zhImport.revision },
      right: { locale: 'en', revision: enImport.revision },
    },
    requirements,
  });
  const inspected = cli(['bi-inspect', specOk]);
  assert.equal(inspected.stats.pairs, 3);
  assert.equal(inspected.selection.left.revision, zhImport.revision);
  assert.equal(inspected.selection.right.locale, 'en');

  const screen = cli(['bi-screen', root, 'river-04', session]);
  const review = screen.review;
  assert.equal(review.stats.pairs, 3);
  const pManyLeft = review.pairs.find(pair => pair.mapping === 'many_to_one');
  const pOneMany = review.pairs.find(pair => pair.mapping === 'one_to_many');
  const pOneOne = review.pairs.find(pair => pair.mapping === 'one_to_one');
  assert.ok(pManyLeft && pOneMany && pOneOne);
  assert.deepEqual(pManyLeft.left.map(cue => cue.id), ['1', '2']);
  assert.deepEqual(pManyLeft.right.map(cue => cue.id), ['1']);
  assert.deepEqual(pOneMany.left.map(cue => cue.id), ['3']);
  assert.deepEqual(pOneMany.right.map(cue => cue.id), ['2', '3']);

  const codes = review.findings.map(item => item.code);
  assert.ok(codes.includes('bi_one_to_many'));
  assert.equal(review.stats.blocking, 2);
  const overflow = review.findings.find(item => item.code === 'bi_line_overflow');
  assert.equal(overflow.severity, 'block');
  assert.equal(overflow.pair, pManyLeft.id);
  assert.equal(overflow.evidence.actual, 4);
  const reservedHit = review.findings.find(item => item.code === 'bi_reserved_space');
  assert.equal(reservedHit.pair, pOneOne.id);
  assert.equal(reservedHit.evidence.reserved, 'venue-logo');
  assert.deepEqual(reservedHit.time, { start: 8300, end: 8900 });
  assert.ok(reservedHit.dialogue.some(line => line.id === 'u4' && line.text === '别惊动伙计。'));
  const splitIssue = review.findings.find(item => item.code === 'bi_one_to_many' && item.pair === pManyLeft.id);
  assert.ok(splitIssue.dialogue.map(line => line.id).includes('u1')
    && splitIssue.dialogue.map(line => line.id).includes('u2'));
  assert.equal(splitIssue.time.start, 1000);
  assert.equal(splitIssue.time.end, 4000);

  const splitWork = cli(['bi-review', root, 'river-04', session, writeRequest('filter-split', { codes: ['bi_one_to_many'] })]);
  assert.equal(splitWork.items.length, 2);

  // 3. 合理调整一：按台词边界拆分整句连续的一侧（文本逐字保留、归属不跨句）。
  const suggestion = cli(['bi-suggest', root, 'river-04', session, pManyLeft.id]);
  assert.ok(suggestion.splitProposal);
  assert.equal(suggestion.splitProposal.parts.length, 2);
  const splitAdjustment = {
    ...suggestion.splitProposal,
    editor: 'bi-editor',
    reason: '中文轨按停顿拆成两句，英文轨整句两行为一条；按 u1/u2 边界拆成两条同屏，文本不改写',
  };
  const afterSplit = biApply('bi-split-adjust', open.generation, { kind: 'adjust', adjustment: splitAdjustment }, 'bi-split');

  // 非法调整必须被拒绝：伪造文本行、把台词分给不属于它的片段。
  const badContent = {
    pair: pOneMany.id,
    action: 'split',
    parts: [{ utterances: ['u3'], start: 5000, end: 7400, lines: ['这是凑对的假译文'] }],
    editor: 'bi-editor', reason: 'x',
  };
  assert.equal(cli(['bi-apply', root, 'river-04', session, writeRequest('bad-content', {
    request: 'bad-content', expected: afterSplit.generation, operation: { kind: 'adjust', adjustment: badContent },
  })], 1).error, 'bi_adjustment_invalid');
  const badPairing = {
    pair: pManyLeft.id,
    action: 'split',
    parts: [
      { utterances: ['u1'], start: 1000, end: 2600, lines: ['银铃给你。', 'Take the silver bell.'] },
      { utterances: ['u9'], start: 2650, end: 4000, lines: ['等我回来。', 'Wait here.'] },
    ],
    editor: 'bi-editor', reason: '试图把不存在的台词配进来',
  };
  assert.equal(cli(['bi-apply', root, 'river-04', session, writeRequest('bad-pairing', {
    request: 'bad-pairing', expected: afterSplit.generation, operation: { kind: 'adjust', adjustment: badPairing },
  })], 1).error, 'bi_adjustment_invalid');

  // 4. 合理调整二：时间避让现场预留时段。
  const retime = {
    pair: pOneOne.id, action: 'retime', start: 8000, end: 8250,
    editor: 'bi-editor', reason: '避让 8300-8900 现场标识预留，该句同屏窗口收在预留段之前',
  };
  const afterRetime = biApply('bi-retime-adjust', afterSplit.generation, { kind: 'adjust', adjustment: retime }, 'bi-retime');

  const reviewed = cli(['bi-screen', root, 'river-04', session]);
  assert.equal(reviewed.review.stats.blocking, 0);
  assert.equal(reviewed.review.stats.compiledCues, 4);
  const p3Cue = reviewed.review.compiled.find(cue => cue.pairId === pOneOne.id);
  assert.deepEqual([p3Cue.start, p3Cue.end], [8000, 8250]);
  const p1Cues = reviewed.review.compiled.filter(cue => cue.pairId === pManyLeft.id);
  assert.equal(p1Cues.length, 2);
  assert.deepEqual(p1Cues.map(cue => cue.lines), [
    ['银铃给你。', 'Take the silver bell.'],
    ['等我回来。', 'Wait here.'],
  ]);

  // 源单语版本文件在整个双语流程中保持逐字不变。
  const zhRevisionFile = join(root, 'river-04', 'zh-CN', 'revisions', zhImport.revision + '.json');
  const enRevisionFile = join(root, 'river-04', 'en', 'revisions', enImport.revision + '.json');
  const zhHashBefore = sha256File(zhRevisionFile);
  const enHashBefore = sha256File(enRevisionFile);

  // 5. 剩余的一条对多条核对结论由编辑留痕放行；硬性问题已由调整消除。
  const openIssues = cli(['bi-review', root, 'river-04', session, writeRequest('filter-open', { statuses: ['open'] })]);
  const mappingIssues = openIssues.items.filter(item => item.issue.code === 'bi_one_to_many');
  assert.equal(mappingIssues.length, 2);
  let generation = afterRetime.generation;
  for (const [index, item] of mappingIssues.entries()) {
    const decision = {
      finding: item.issue.id, outcome: 'waive', reviewer: 'bi-editor',
      reason: '已对照剧本 u' + (index + 1) + ' 等台词逐条核对，供应商拆分与整句对应关系正确',
    };
    const result = biApply('waive-mapping-' + index, generation, { kind: 'decide', decision }, 'waive-' + index);
    generation = result.generation;
  }
  const statusBeforeDeliver = cli(['bi-status', root, 'river-04', session]);
  assert.deepEqual(statusBeforeDeliver.unresolved, []);

  // 有未处理硬性问题时不能交付的反向验证在另一复现场景由测试套件覆盖；此处正式签发。
  const delivered = biApply('bi-deliver-vtt', generation, { kind: 'deliver', format: 'vtt' }, 'bi-deliver');
  assert.ok(delivered.delivery);
  const replay = cli(['bi-apply', root, 'river-04', session, join(folder, 'bi-deliver.json')]);
  assert.equal(replay.replay, true);
  assert.equal(replay.delivery, delivered.delivery);

  // 6. 导出可校验双语包并在接收端复核。
  const exported = cli(['bi-export', root, 'river-04', session, delivered.delivery, exportsDir]);
  const packageDir = exported.output;
  const names = readdirSync(packageDir).sort();
  assert.ok(names.includes('bilingual.vtt'));
  assert.ok(names.includes('bilingual-report.json'));
  assert.ok(names.includes('source-left-zh-CN.srt'));
  assert.ok(names.includes('source-right-en.srt'));
  assert.ok(names.includes('source-left-zh-CN.revision.json'));
  assert.ok(names.includes('source-right-en.revision.json'));
  const received = cli(['bi-verify', packageDir]);
  assert.equal(received.cues, 4);
  assert.equal(received.pairs, 3);
  assert.equal(received.decisions, 2);
  assert.equal(received.sources.length, 2);
  const manifestHash = createHash('sha256').update(readFileSync(join(packageDir, 'manifest.json'))).digest('hex');
  assert.equal(cli(['bi-verify', packageDir, manifestHash]).manifest.delivery, delivered.delivery);
  assert.equal(cli(['bi-verify', packageDir, '0'.repeat(64)], 1).error, 'release_manifest_hash');

  const vtt = readFileSync(join(packageDir, 'bilingual.vtt'), 'utf8');
  assert.match(vtt, /WEBVTT/u);
  assert.ok(vtt.includes('银铃给你。') && vtt.includes('Take the silver bell.'));
  assert.ok(vtt.includes('等我回来。') && vtt.includes('Wait here.'));
  assert.ok(vtt.includes('00:00:08.000 --> 00:00:08.250'));
  // 发行方仍可复核包内固定的两个单语版本指纹。
  const manifest = JSON.parse(readFileSync(join(packageDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.pins.map(pin => [pin.role, pin.locale, pin.revision]), [
    ['left', 'zh-CN', zhImport.revision],
    ['right', 'en', enImport.revision],
  ]);

  // 双语流程没有改写任何单语已通过版本。
  assert.equal(sha256File(zhRevisionFile), zhHashBefore);
  assert.equal(sha256File(enRevisionFile), enHashBefore);

  // 7. 一侧后来换稿：重核对报告指出原审核固定的两版与受影响对句；原双语包仍可复核。
  const zhRevised = structuredClone(zh);
  zhRevised.track.body = zhRevised.track.body.replace('别惊动伙计。', '别惊动任何人。');
  const zhRevise = monoApply('zh-CN', 'zh-revise', zhDeliver.generation, { kind: 'replace', data: zhRevised }, 'zh-revise');
  assert.notEqual(zhRevise.revision, zhImport.revision);
  const recheck = cli(['bi-recheck', root, 'river-04', session]);
  assert.equal(recheck.needsRereview, true);
  assert.equal(recheck.pinned.left.revision, zhImport.revision);
  assert.equal(recheck.current.left.revision, zhRevise.revision);
  const zhSide = recheck.sides.find(side => side.role === 'left');
  assert.equal(zhSide.changed, true);
  assert.ok(zhSide.cueChanges.some(change => change.id === '4' && change.kind === 'changed'));
  assert.ok(zhSide.affectedPairs.some(pair => pair.reasons.some(reason => reason.includes('字幕 4'))));
  const affected = zhSide.affectedPairs.find(pair => pair.pairId === pOneOne.id);
  assert.ok(affected);
  assert.deepEqual(affected.utterances.map(line => line.id), ['u4']);
  // 原双语包基于旧版本，换稿后依然能通过接收端校验。
  const reVerified = cli(['bi-verify', packageDir]);
  assert.equal(reVerified.cues, 4);

  // 命名空间别名同样可用。
  const aliasStatus = cli(['bilingual', 'status', root, 'river-04', session]);
  assert.equal(aliasStatus.session, session);
  const pairVersions = cli(['pair', 'versions', root, 'river-04']);
  assert.equal(pairVersions.locales.length, 2);
  const dualScreen = cli(['dual', 'timeline', root, 'river-04', session]);
  assert.equal(dualScreen.review.stats.pairs, 3);
  const flatAliasStatus = cli(['pair-status', root, 'river-04', session]);
  assert.equal(flatAliasStatus.session, session);
  const worklistAlias = cli(['bilingual', 'worklist', root, 'river-04', session]);
  assert.ok(worklistAlias.items.length >= 0);

  console.log(JSON.stringify({
    session,
    pairs: received.pairs,
    bilingualCues: received.cues,
    decisions: received.decisions,
    package: packageDir,
    pinnedRevisions: [zhImport.revision, enImport.revision],
    recheckAffected: zhSide.affectedPairs.length,
    originalPackageStillVerifies: true,
  }));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
