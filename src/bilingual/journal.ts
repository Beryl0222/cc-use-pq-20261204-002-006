import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { canonical, DeskError, identifier, sha } from '../episode/inputs.js';
import { applyBiRequest, type BiRequest, type BiTransition } from './state.js';
import type { BiState } from './types.js';

interface BiRecordContent {
  parent: string | null;
  receipt: BiState['receipts'][number];
  state: BiState;
}

interface BiRecordRow {
  content: BiRecordContent;
  checksum: string;
}

function errno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function syncDirectory(path: string): void {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function directory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!errno(error, 'EEXIST')) {
      throw error;
    }
  }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
    throw new DeskError('directory_path', '双语工作区路径必须是普通目录');
  }
}

function persist(dir: string, filename: string, value: unknown): boolean {
  const path = join(dir, filename);
  const temp = join(dir, '.pending-' + randomUUID());
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, canonical(value) + '\n', 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      if (errno(error, 'EEXIST')) {
        return false;
      }
      throw error;
    }
    syncDirectory(dir);
    return true;
  } finally {
    unlinkSync(temp);
  }
}

function readRecord(path: string): BiRecordRow | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errno(error, 'ENOENT')) {
      return undefined;
    }
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size <= 0 || info.size > 64 * 1024 * 1024) {
      throw new DeskError('journal_corrupt', '双语工作区记录类型或长度无效');
    }
    return JSON.parse(readFileSync(fd, 'utf8')) as BiRecordRow;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new DeskError('journal_corrupt', '双语工作区记录不可解析');
    }
    throw error;
  } finally {
    closeSync(fd);
  }
}

export class BiJournal {
  readonly episode: string;
  readonly session: string;
  readonly root: string;
  private readonly path: string;
  private readonly records: string;

  constructor(root: string, episode: string, session: string, create = false) {
    this.episode = identifier(episode, '集号');
    this.session = identifier(session, '双语场次标识');
    this.root = resolve(root);
    this.path = join(this.root, this.episode, 'bilingual', this.session);
    this.records = join(this.path, 'records');
    if (create) {
      directory(this.root);
      directory(join(this.root, this.episode));
      directory(join(this.root, this.episode, 'bilingual'));
      directory(this.path);
      directory(this.records);
      for (const dir of [this.path, this.records, join(this.root, this.episode, 'bilingual'),
        join(this.root, this.episode), this.root]) {
        syncDirectory(dir);
      }
    } else if (existsSync(this.path)) {
      for (const dir of [this.root, join(this.root, this.episode),
        join(this.root, this.episode, 'bilingual'), this.path, this.records]) {
        if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
          throw new DeskError('directory_path', '双语工作区路径必须是普通目录');
        }
      }
    }
  }

  load(): BiState {
    const state: BiState = {
      schema: 1,
      episode: this.episode,
      session: this.session,
      selection: null,
      requirements: null,
      generation: null,
      review: null,
      decisions: [],
      adjustments: [],
      deliveries: [],
      receipts: [],
    };
    const seenRequests = new Set<string>();
    let expectedParent: string | null = null;
    for (let guard = 0; guard < 5000; guard++) {
      const key = state.generation === null ? 'first' : state.generation;
      const row = readRecord(join(this.records, key + '.json'));
      if (!row) {
        return state;
      }
      if (row.checksum !== sha(row.content) || row.content.parent !== expectedParent) {
        throw new DeskError('journal_corrupt', '双语工作区版本链不连续');
      }
      const { receipt, state: next } = row.content;
      if (receipt.generation !== sha({ parent: row.content.parent, digest: receipt.digest })
          || receipt.generation !== next.generation
          || receipt.request !== next.receipts.at(-1)?.request
          || seenRequests.has(receipt.request) || next.schema !== 1
          || next.episode !== this.episode || next.session !== this.session) {
        throw new DeskError('journal_corrupt', '双语工作区回执或状态无效');
      }
      seenRequests.add(receipt.request);
      expectedParent = next.generation;
      Object.assign(state, next);
    }
    throw new DeskError('journal_corrupt', '双语工作区版本链过长');
  }

  commit(request: BiRequest): BiTransition {
    const before = this.load();
    const result = applyBiRequest(before, request, this.root);
    if (result.replay) {
      return result;
    }
    const content: BiRecordContent = {
      parent: before.generation,
      receipt: result.receipt,
      state: result.state,
    };
    const key = before.generation === null ? 'first' : before.generation;
    if (persist(this.records, key + '.json', { content, checksum: sha(content) })) {
      return result;
    }
    const winner = this.load();
    const retry = applyBiRequest(winner, request, this.root);
    return retry;
  }
}
