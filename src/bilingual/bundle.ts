import { DeskError, canonical, fileSha, sha } from '../episode/inputs.js';
import { renderTrack } from '../episode/track.js';
import { materialize, type Bundle } from '../delivery/bundle.js';
import { computeReview } from './review.js';
import { loadSelection } from './selection.js';
import type { BiDelivery, BiManifest, BiState } from './types.js';

export type { BiManifest };

export interface BiBundle {
  delivery: BiDelivery;
  files: Map<string, string>;
  manifest: BiManifest;
}

export function renderBilingual(
  review: { compiled: { start: number; end: number; lines: string[] }[] },
  format: 'srt' | 'vtt',
): string {
  const cues = review.compiled.map((cue, index) => ({
    id: String(index + 1),
    start: cue.start,
    end: cue.end,
    lines: [...cue.lines],
  }));
  return renderTrack(cues, format);
}

export function buildBiBundle(root: string, state: BiState, deliveryId: string): BiBundle {
  if (!state.selection || !state.requirements) {
    throw new DeskError('empty_bilingual', '双语场次尚未建立');
  }
  const delivery = state.deliveries.find(item => item.id === deliveryId);
  if (!delivery) {
    throw new DeskError('delivery_missing', '双语交付标识不存在');
  }
  const { left, right } = loadSelection(root, state.episode, state.selection);
  const review = computeReview(left, right, state.requirements, state.adjustments);
  if (sha(review) !== delivery.reviewFingerprint) {
    throw new DeskError('bundle_drift', '双语审核结果与签发时不一致，请重新审核后交付');
  }
  const format = delivery.format;
  const bilingualName = 'bilingual.' + format;
  const bilingualContent = renderBilingual(review, format);

  const pins: BiManifest['pins'] = [
    { role: 'left', locale: left.locale, revision: left.revisionId, delivery: left.deliveryId },
    { role: 'right', locale: right.locale, revision: right.revisionId, delivery: right.deliveryId },
  ];

  const report = {
    schema: 1,
    kind: 'bilingual-review',
    episode: state.episode,
    session: state.session,
    request: delivery.request,
    format,
    delivery: delivery.id,
    selection: delivery.selection,
    requirements: delivery.requirements,
    reviewFingerprint: delivery.reviewFingerprint,
    review,
    decisions: delivery.decisions,
    adjustments: delivery.adjustments,
    pins,
  };

  const files = new Map<string, string>();
  files.set(bilingualName, bilingualContent);
  files.set('bilingual-report.json', canonical(report) + '\n');
  for (const side of [left, right]) {
    const suffix = side.role === 'left' ? 'left' : 'right';
    files.set(
      'source-' + suffix + '-' + side.locale + '.srt',
      renderTrack(side.revision.input.track.cues, 'srt'),
    );
    files.set(
      'source-' + suffix + '-' + side.locale + '.revision.json',
      canonical(side.revision) + '\n',
    );
  }

  const manifest: BiManifest = {
    schema: 2,
    kind: 'bilingual',
    episode: state.episode,
    session: state.session,
    delivery: delivery.id,
    format,
    pins,
    files: Object.fromEntries([...files].map(([filename, content]) => [
      filename,
      { hash: fileSha(content), bytes: Buffer.byteLength(content) },
    ])),
  };
  files.set('manifest.json', canonical(manifest) + '\n');
  return { delivery, files, manifest };
}

export function materializeBi(output: string, bundle: BiBundle): string {
  return materialize(output, {
    release: { id: bundle.delivery.id },
    files: bundle.files,
    manifest: {} as never,
  } as unknown as Bundle);
}
