import {
  constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { canonical, DeskError, exactKeys, fields, fileSha, identifier, integer, language, sha } from '../episode/inputs.js';
import { parseSrt, renderTrack } from '../episode/track.js';
import type { Revision } from '../review/inspection.js';
import { computeReview } from './review.js';
import { renderBilingual } from './bundle.js';
import { sideVersionFromRevision } from './selection.js';
import type { BiManifest } from './types.js';

const MAX_FILE_BYTES = 32 * 1024 * 1024;

function checkedRead(path: string, size?: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_FILE_BYTES || (size !== undefined && size !== info.size)) {
      throw new DeskError('release_size', '双语交付文件长度不符');
    }
    const encoded = readFileSync(fd);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(encoded);
    if (Buffer.byteLength(text) !== encoded.length) {
      throw new DeskError('release_encoding', '双语交付文件必须使用无 BOM 的 UTF-8');
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

function parseJson(content: string, label: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw new DeskError('release_json', label + ' 不是合法 JSON');
  }
}

function readManifest(content: string): BiManifest {
  const root = fields(parseJson(content, '双语发行清单'), '双语发行清单');
  exactKeys(root, ['schema', 'kind', 'episode', 'session', 'delivery', 'format', 'pins', 'files'], '双语发行清单');
  if (root.schema !== 2 || root.kind !== 'bilingual') {
    throw new DeskError('release_schema', '不支持此双语发行清单版本');
  }
  const files = fields(root.files, '发行文件');
  const manifestFiles: BiManifest['files'] = {};
  for (const [name, value] of Object.entries(files)) {
    const meta = fields(value, name);
    exactKeys(meta, ['hash', 'bytes'], name);
    if (typeof meta.hash !== 'string' || !/^[a-f0-9]{64}$/u.test(meta.hash)) {
      throw new DeskError('release_hash', name + ' 缺少有效 SHA-256');
    }
    manifestFiles[name] = { hash: meta.hash, bytes: integer(meta.bytes, 1, MAX_FILE_BYTES, name) };
  }
  const pins = Array.isArray(root.pins) ? root.pins : [];
  if (pins.length !== 2) {
    throw new DeskError('release_pins', '双语清单必须固定两个语种版本');
  }
  const manifest: BiManifest = {
    schema: 2,
    kind: 'bilingual',
    episode: identifier(root.episode, '集号'),
    session: identifier(root.session, '场次标识'),
    delivery: root.delivery as string,
    format: root.format === 'vtt' ? 'vtt' : 'srt',
    pins: pins.map((value, index) => {
      const row = fields(value, '固定版本 ' + (index + 1));
      exactKeys(row, ['role', 'locale', 'revision', 'delivery'], '固定版本');
      const role = row.role === 'left' ? 'left' : row.role === 'right' ? 'right'
        : (() => { throw new DeskError('release_pins', '固定版本角色无效'); })();
      return {
        role,
        locale: language(row.locale, '版本语种'),
        revision: row.revision as string,
        delivery: row.delivery as string,
      };
    }),
    files: manifestFiles,
  };
  if (manifest.pins[0]!.role === manifest.pins[1]!.role) {
    throw new DeskError('release_pins', '两个固定版本的角色必须分别为 left 与 right');
  }
  if (canonical(manifest) + '\n' !== content) {
    throw new DeskError('release_manifest', '双语发行清单并非交付时的标准编码');
  }
  return manifest;
}

export interface VerifiedBilingualBundle {
  manifest: BiManifest;
  manifestHash: string;
  manifestPath: string;
  cues: number;
  pairs: number;
  findings: number;
  decisions: number;
  sources: { role: string; locale: string; revision: string; cues: number }[];
}

export function verifyBiBundle(path: string, expected?: string): VerifiedBilingualBundle {
  const root = resolve(path);
  if (!lstatSync(root).isDirectory() || root !== realpathSync(root)) {
    throw new DeskError('release_directory', '双语交付目录必须是普通目录');
  }
  const original = checkedRead(join(root, 'manifest.json'));
  const manifestHash = fileSha(original);
  if (expected !== undefined) {
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/u.test(expected)) {
      throw new DeskError('release_hash', '清单指纹须为完整 SHA-256');
    }
    if (manifestHash !== expected) {
      throw new DeskError('release_manifest_hash', '双语清单与另外收到的指纹不符');
    }
  }
  const manifest = readManifest(original);
  const expectedNames = ['manifest.json', ...Object.keys(manifest.files)].sort();
  const diskNames = readdirSync(root).sort();
  if (canonical(expectedNames) !== canonical(diskNames)) {
    throw new DeskError('release_contents', '双语发行目录的实际文件集合与清单不一致');
  }
  const verified = new Map<string, string>();
  for (const [name, metadata] of Object.entries(manifest.files)) {
    const text = checkedRead(join(root, name), metadata.bytes);
    if (fileSha(text) !== metadata.hash) {
      throw new DeskError('release_file_hash', '文件指纹不符 ' + name);
    }
    verified.set(name, text);
  }

  const report = fields(parseJson(verified.get('bilingual-report.json')!, '双语审核报告'), '双语审核报告');
  exactKeys(report, [
    'schema', 'kind', 'episode', 'session', 'request', 'format', 'delivery',
    'selection', 'requirements', 'reviewFingerprint', 'review', 'decisions', 'adjustments', 'pins',
  ], '双语审核报告');
  if (report.kind !== 'bilingual-review' || report.episode !== manifest.episode
      || report.session !== manifest.session || report.delivery !== manifest.delivery
      || report.format !== manifest.format) {
    throw new DeskError('release_report', '双语报告与清单引用的场次不一致');
  }
  const decisions = listDecisions(report.decisions);
  const adjustments = Array.isArray(report.adjustments) ? report.adjustments : [];

  // 复核交付标识：与签发时相同的载荷必须导出相同指纹。
  const derivedDelivery = sha({
    request: report.request,
    format: report.format,
    selection: report.selection,
    requirements: report.requirements,
    reviewFingerprint: report.reviewFingerprint,
    decisions,
    adjustments,
  });
  if (derivedDelivery !== manifest.delivery) {
    throw new DeskError('release_identity', '双语报告与交付标识不符');
  }

  // 逐字复核包内携带的两个单语版本，并据此重建同屏结果与成片。
  const sources: VerifiedBilingualBundle['sources'] = [];
  const sides = new Map<string, ReturnType<typeof sideVersionFromRevision>>();
  for (const pin of manifest.pins) {
    const srtName = 'source-' + pin.role + '-' + pin.locale + '.srt';
    const revName = 'source-' + pin.role + '-' + pin.locale + '.revision.json';
    if (!verified.has(srtName) || !verified.has(revName)) {
      throw new DeskError('release_sources', '双语包缺少所使用的单语版本文件');
    }
    const revision = parseJson(verified.get(revName)!, '单语版本记录') as Revision;
    if (revision.id !== pin.revision
        || sha({ prior: revision.prior, input: revision.input, inspection: revision.inspection }) !== revision.id) {
      throw new DeskError('release_revision', '包内单语版本指纹与固定版本不符');
    }
    if (revision.input.track.locale !== pin.locale || revision.input.script.episode !== manifest.episode) {
      throw new DeskError('release_revision', '固定版本不属于当前场次的语种或集号');
    }
    const expectedSrt = renderTrack(revision.input.track.cues, 'srt');
    if (verified.get(srtName) !== expectedSrt) {
      throw new DeskError('release_source_track', '包内字幕文件不是固定审核版本的原始轨道');
    }
    sides.set(pin.role, sideVersionFromRevision(pin.role, {
      locale: pin.locale, revision: pin.revision, delivery: pin.delivery,
    }, revision, pin.delivery));
    sources.push({ role: pin.role, locale: pin.locale, revision: pin.revision, cues: revision.input.track.cues.length });
  }
  const left = sides.get('left')!;
  const right = sides.get('right')!;
  const requirements = report.requirements as Parameters<typeof computeReview>[2];
  const recomputed = computeReview(left, right, requirements, adjustments as never);
  if (sha(recomputed) !== report.reviewFingerprint || canonical(recomputed) !== canonical(report.review)) {
    throw new DeskError('release_review', '依据包内两个版本重建的同屏结果与审核报告不一致');
  }

  const bilingualName = 'bilingual.' + manifest.format;
  const packaged = verified.get(bilingualName)!;
  const expectedBilingual = renderBilingual(recomputed, manifest.format);
  if (packaged !== expectedBilingual) {
    throw new DeskError('release_bilingual', '双语文件不是审核结果与调整的确定产物');
  }
  if (manifest.format === 'vtt' && !packaged.startsWith('WEBVTT\n\n')) {
    throw new DeskError('release_vtt', 'WebVTT 缺少文本头');
  }
  const cues = parseSrt(manifest.format === 'vtt' ? packaged.slice(8) : packaged, 0);
  if (cues.length !== recomputed.compiled.length) {
    throw new DeskError('release_cues', '双语文件字幕数量与审核成片不一致');
  }
  return {
    manifest,
    manifestHash,
    manifestPath: join(root, 'manifest.json'),
    cues: cues.length,
    pairs: recomputed.pairs.length,
    findings: recomputed.findings.length,
    decisions: decisions.length,
    sources,
  };
}

function listDecisions(value: unknown): { finding: string; outcome: string; reviewer: string; reason: string }[] {
  if (!Array.isArray(value)) {
    throw new DeskError('release_report', '双语报告的审核决定格式无效');
  }
  return value.map((item, index) => {
    const row = fields(item, '审核决定 ' + (index + 1));
    exactKeys(row, ['finding', 'outcome', 'reviewer', 'reason'], '审核决定');
    return {
      finding: row.finding as string,
      outcome: row.outcome as string,
      reviewer: row.reviewer as string,
      reason: row.reason as string,
    };
  });
}
