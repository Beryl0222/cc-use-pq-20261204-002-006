import { lstatSync, readFileSync } from 'node:fs';
import { DeskError } from '../episode/inputs.js';
import { BiJournal } from './journal.js';
import { readBiRequest, unresolvedBi } from './state.js';
import { inspectBilingual } from './inspect.js';
import { loadSelection, listReviewedVersions } from './selection.js';
import { biWorklist, readBiFilters } from './worklist.js';
import { recheckBi } from './recheck.js';
import { proposeSplit } from './compile.js';
import { buildBiBundle, materializeBi } from './bundle.js';
import { verifyBiBundle } from './verify.js';

export const biHelp = [
  '双语字幕校审用法',
  '  node dist/cli.js bi-inspect SESSION-SPEC.json',
  '  node dist/cli.js bi-versions ROOT EPISODE',
  '  node dist/cli.js bi-apply ROOT EPISODE SESSION REQUEST.json',
  '  node dist/cli.js bi-status ROOT EPISODE SESSION',
  '  node dist/cli.js bi-review ROOT EPISODE SESSION [FILTER.json]',
  '  node dist/cli.js bi-screen ROOT EPISODE SESSION',
  '  node dist/cli.js bi-suggest ROOT EPISODE SESSION PAIR',
  '  node dist/cli.js bi-recheck ROOT EPISODE SESSION',
  '  node dist/cli.js bi-export ROOT EPISODE SESSION DELIVERY OUTPUT',
  '  node dist/cli.js bi-verify OUTPUT [MANIFEST_SHA256]',
  '  命令前缀也可写作 pair- 或 dual-；命名空间形式支持 bilingual/pair/dual <子命令>',
  '  子命令别名：worklist→review，timeline→screen，drift/compare→recheck，tracks→versions。',
].join('\n');

function jsonInput(path: string): unknown {
  const meta = lstatSync(path);
  if (!meta.isFile() || meta.size > 8 * 1024 * 1024) {
    throw new DeskError('input_file', '只接受 8 MiB 以内的普通 JSON 文件');
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new DeskError('input_json', '输入 JSON 无法解析');
    }
    throw error;
  }
}

const flatCommands = new Set([
  'bi-inspect', 'bi-versions', 'bi-apply', 'bi-status', 'bi-review',
  'bi-screen', 'bi-suggest', 'bi-recheck', 'bi-export', 'bi-verify',
]);

const subAliases: Record<string, string> = {
  inspect: 'bi-inspect',
  versions: 'bi-versions',
  tracks: 'bi-versions',
  apply: 'bi-apply',
  status: 'bi-status',
  review: 'bi-review',
  worklist: 'bi-review',
  screen: 'bi-screen',
  timeline: 'bi-screen',
  suggest: 'bi-suggest',
  recheck: 'bi-recheck',
  drift: 'bi-recheck',
  compare: 'bi-recheck',
  export: 'bi-export',
  verify: 'bi-verify',
};

const namespaces = new Set(['bilingual', 'pair', 'dual']);
const prefixes = ['bi-', 'pair-', 'dual-'] as const;

export function executeBi(argv: string[]): unknown {
  let command: string;
  let args: string[];
  const first = argv[0];
  if (first === undefined || first === '--help' || first === '-h') {
    return { help: biHelp };
  }
  if (namespaces.has(first)) {
    const sub = argv[1];
    if (sub === undefined || sub === '--help' || sub === '-h') {
      return { help: biHelp };
    }
    const mapped = subAliases[sub];
    if (!mapped) {
      throw new DeskError('usage', biHelp);
    }
    command = mapped;
    args = argv.slice(2);
  } else {
    let normalized = first;
    for (const prefix of prefixes) {
      if (first.startsWith(prefix)) {
        const tail = first.slice(prefix.length);
        normalized = 'bi-' + tail;
        break;
      }
    }
    if (!flatCommands.has(normalized)) {
      throw new DeskError('usage', biHelp);
    }
    command = normalized;
    args = argv.slice(1);
  }

  switch (command) {
    case 'bi-inspect': {
      if (args.length !== 1) {
        throw new DeskError('usage', biHelp);
      }
      return inspectBilingual(jsonInput(args[0]!));
    }
    case 'bi-versions': {
      if (args.length !== 2) {
        throw new DeskError('usage', biHelp);
      }
      return listReviewedVersions(args[0]!, args[1]!);
    }
    case 'bi-apply': {
      if (args.length !== 4) {
        throw new DeskError('usage', biHelp);
      }
      const [root, episode, session, requestFile] = args as [string, string, string, string];
      const journal = new BiJournal(root, episode, session, true);
      const result = journal.commit(readBiRequest(jsonInput(requestFile)));
      return { ...result.receipt, replay: result.replay };
    }
    case 'bi-status': {
      if (args.length !== 3) {
        throw new DeskError('usage', biHelp);
      }
      const [root, episode, session] = args as [string, string, string];
      const state = new BiJournal(root, episode, session, false).load();
      return {
        episode: state.episode,
        session: state.session,
        generation: state.generation,
        selection: state.selection,
        requirements: state.requirements,
        stats: state.review?.stats ?? null,
        unresolved: unresolvedBi(state),
        decisions: state.decisions.length,
        adjustments: state.adjustments.length,
        receipts: state.receipts.length,
        deliveries: state.deliveries.map(item => ({ id: item.id, format: item.format, request: item.request })),
      };
    }
    case 'bi-review': {
      if (args.length !== 3 && args.length !== 4) {
        throw new DeskError('usage', biHelp);
      }
      const [root, episode, session, filterFile] = args as [string, string, string, string?];
      const state = new BiJournal(root, episode, session, false).load();
      return biWorklist(state, readBiFilters(filterFile ? jsonInput(filterFile) : {}));
    }
    case 'bi-screen': {
      if (args.length !== 3) {
        throw new DeskError('usage', biHelp);
      }
      const [root, episode, session] = args as [string, string, string];
      const state = new BiJournal(root, episode, session, false).load();
      if (!state.review) {
        throw new DeskError('empty_bilingual', '尚未建立双语场次');
      }
      return {
        episode: state.episode,
        session: state.session,
        generation: state.generation,
        selection: state.selection,
        requirements: state.requirements,
        review: state.review,
      };
    }
    case 'bi-suggest': {
      if (args.length !== 4) {
        throw new DeskError('usage', biHelp);
      }
      const [root, episode, session, pairId] = args as [string, string, string, string];
      const state = new BiJournal(root, episode, session, false).load();
      if (!state.selection || !state.review) {
        throw new DeskError('empty_bilingual', '尚未建立双语场次');
      }
      const pair = state.review.pairs.find(item => item.id === pairId);
      if (!pair) {
        throw new DeskError('bi_pair_missing', '当前双语审核中找不到该对句');
      }
      const sides = loadSelection(root, episode, state.selection);
      const split = proposeSplit(pair, sides.left, sides.right);
      return {
        pair: pair.id,
        mapping: pair.mapping,
        identity: pair.identity,
        time: { start: pair.start, end: pair.end },
        splitProposal: split,
        openIssues: state.review.findings
          .filter(finding => finding.pair === pair.id)
          .map(finding => ({ id: finding.id, code: finding.code, severity: finding.severity, message: finding.message })),
      };
    }
    case 'bi-recheck': {
      if (args.length !== 3) {
        throw new DeskError('usage', biHelp);
      }
      const [root, episode, session] = args as [string, string, string];
      const state = new BiJournal(root, episode, session, false).load();
      return recheckBi(root, state);
    }
    case 'bi-export': {
      if (args.length !== 5) {
        throw new DeskError('usage', biHelp);
      }
      const [root, episode, session, deliveryId, output] = args as [string, string, string, string, string];
      const state = new BiJournal(root, episode, session, false).load();
      const bundle = buildBiBundle(root, state, deliveryId);
      const destination = materializeBi(output, bundle);
      return { output: destination, manifest: bundle.manifest };
    }
    case 'bi-verify': {
      if (args.length !== 1 && args.length !== 2) {
        throw new DeskError('usage', biHelp);
      }
      return verifyBiBundle(args[0]!, args[1]);
    }
    default:
      throw new DeskError('usage', biHelp);
  }
}
