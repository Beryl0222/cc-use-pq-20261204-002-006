import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DeskError, language } from '../episode/inputs.js';
import { Journal } from '../storage/journal.js';
import type { Revision } from '../review/inspection.js';
import type {
  BiPin, BiPinInput, BiRole, BiSelectionInput, SideVersion,
} from './types.js';

export function workspaceRoot(root: string): string {
  return resolve(root);
}

export function sideVersionFromRevision(
  role: BiRole,
  pin: BiPin,
  revision: Revision,
  deliveryId: string,
): SideVersion {
  return {
    role,
    pin: {
      locale: revision.input.track.locale,
      revision: revision.id,
      delivery: deliveryId,
    },
    locale: revision.input.track.locale,
    revision,
    revisionId: revision.id,
    deliveryId,
    cueById: new Map(revision.input.track.cues.map(cue => [cue.id, cue])),
    cueRow: new Map(revision.inspection.alignment.flatMap(row => row.cues.map(id => [id, row] as const))),
    utteranceById: new Map(revision.input.script.utterances.map(line => [line.id, line])),
    utteranceOrder: revision.input.script.utterances,
  };
}

function loadSide(root: string, episode: string, pin: BiPinInput, role: BiRole): SideVersion {
  const label = role === 'left' ? '左侧语种' : '右侧语种';
  if (pin.revision === undefined && pin.delivery === undefined) {
    throw new DeskError('invalid_input', label + ' 须指定审核版本 revision 或签发记录 delivery');
  }
  const locale = language(pin.locale, label);
  const journal = new Journal(root, episode, locale, false);
  let state;
  try {
    state = journal.load();
  } catch (error) {
    if (error instanceof DeskError && error.code === 'journal_corrupt') {
      throw error;
    }
    throw new DeskError('bi_version_missing', '找不到 ' + locale + ' 单语工作区，请先完成该语种的审核与发行');
  }

  let revisionId = pin.revision;
  let proof: { id: string; revision: string };
  if (revisionId !== undefined) {
    const revision = state.revisions.find(item => item.id === revisionId);
    if (!revision) {
      throw new DeskError('bi_revision_missing', locale + ' 工作区中不存在审核版本 ' + revisionId.slice(0, 12));
    }
    const proofs = state.deliveries
      .filter(delivery => delivery.revision === revision.id)
      .sort((a, b) => a.id.localeCompare(b.id, 'en'));
    if (!proofs.length) {
      throw new DeskError(
        'bi_version_unreviewed',
        locale + ' 的版本 ' + revision.id.slice(0, 12) + ' 尚未通过单语审核签发，不能选入双语场次',
      );
    }
    if (pin.delivery !== undefined) {
      const chosen = state.deliveries.find(delivery => delivery.id === pin.delivery && delivery.revision === revision.id);
      if (!chosen) {
        throw new DeskError('bi_delivery_missing', '所选单语签发记录不属于该版本');
      }
      proof = chosen;
    } else {
      proof = proofs.at(-1)!;
    }
  } else {
    const delivery = state.deliveries.find(item => item.id === pin.delivery);
    if (!delivery) {
      throw new DeskError('bi_delivery_missing', locale + ' 工作区中找不到所选单语签发记录');
    }
    revisionId = delivery.revision;
    proof = delivery;
  }

  const revision = state.revisions.find(item => item.id === revisionId);
  if (!revision) {
    throw new DeskError('bi_revision_missing', locale + ' 签发记录引用的审核版本不可用');
  }
  return sideVersionFromRevision(
    role,
    { locale, revision: revision.id, ...(pin.delivery === undefined ? {} : { delivery: proof.id }) },
    revision,
    proof.id,
  );
}

export function loadSelection(root: string, episode: string, selection: BiSelectionInput): {
  left: SideVersion;
  right: SideVersion;
} {
  const left = loadSide(root, episode, selection.left, 'left');
  const right = loadSide(root, episode, selection.right, 'right');
  if (left.locale === right.locale) {
    throw new DeskError('bi_same_locale', '双语场次必须选择两个不同语种的已核对版本');
  }
  if (left.revisionId === right.revisionId) {
    throw new DeskError('bi_same_version', '两个语种不能引用同一个审核版本');
  }
  return { left, right };
}

export interface ReviewedRevisionInfo {
  id: string;
  prior: string | null;
  delivered: boolean;
  deliveries: { id: string; format: string; request: string }[];
}

export interface LocaleVersions {
  locale: string;
  currentRevision: string | null;
  revisions: ReviewedRevisionInfo[];
}

export function listReviewedVersions(root: string, episode: string): {
  episode: string;
  locales: LocaleVersions[];
} {
  const episodePath = join(resolve(root), episode);
  let entries: string[];
  try {
    entries = readdirSync(episodePath, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name !== 'bilingual')
      .map(entry => entry.name);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      throw new DeskError('bi_episode_missing', '工作区中还没有集号 ' + episode + ' 的单语轨道');
    }
    throw error;
  }
  const locales: LocaleVersions[] = [];
  for (const name of entries.sort((a, b) => a.localeCompare(b, 'en'))) {
    let locale: string;
    try {
      locale = language(name, '语种目录');
    } catch {
      continue;
    }
    const journal = new Journal(resolve(root), episode, locale, false);
    let state;
    try {
      state = journal.load();
    } catch {
      continue;
    }
    if (!state.revisions.length) {
      continue;
    }
    const deliveriesByRevision = new Map<string, typeof state.deliveries>();
    for (const delivery of state.deliveries) {
      const list = deliveriesByRevision.get(delivery.revision) ?? [];
      list.push(delivery);
      deliveriesByRevision.set(delivery.revision, list);
    }
    locales.push({
      locale: state.locale,
      currentRevision: state.revisions.at(-1)?.id ?? null,
      revisions: state.revisions.map(revision => ({
        id: revision.id,
        prior: revision.prior,
        delivered: deliveriesByRevision.has(revision.id),
        deliveries: (deliveriesByRevision.get(revision.id) ?? []).map(delivery => ({
          id: delivery.id,
          format: delivery.format,
          request: delivery.request,
        })),
      })),
    });
  }
  return { episode, locales };
}
