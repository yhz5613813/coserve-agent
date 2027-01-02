import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { History } from './history.js';
import { HttpError, jsonRead, jsonWrite, safePath } from './storage.js';
import { tr } from '../shared/i18n.js';
import type { reviewPublication } from './constraint-review.js';

type Report = Awaited<ReturnType<typeof reviewPublication>>;
type Publication = Awaited<ReturnType<History['publications']>>[number];
type Vote = 'resolved' | 'revise' | null;
type Record = Pick<Report, 'revision' | 'checks' | 'references'> & { votes: Vote[]; etag: string };

function file(history:History, id:string, release:Publication) {
  return path.join(history.store.projectRoot(id), 'history', 'constraint-reviews', release.id + '.json');
}
const stale = () => new HttpError(409,tr('模型或核对记录已变化，请刷新后重试。','The model or review changed. Refresh and retry.'));

export async function saveVerification(history: History, id: string, rows: string[], result: Report) {
  const [release] = await history.publications(id);
  if (release?.id !== result.revision) throw stale();
  if (!release.reviewRows) return; // Legacy one-off checks do not change export policy.
  if (!isDeepStrictEqual(release.reviewRows, rows)) throw stale();
  const target = file(history, id, release);
  const old = await jsonRead<Record | null>(target, null);
  const { revision, checks, references } = result;
  const votes = old && isDeepStrictEqual(old.references, references) ? old.votes : references.map(() => null);
  await jsonWrite(target, { revision, checks, references, votes, etag: randomUUID() });
}

async function current(history: History, id: string) {
  const [release] = await history.publications(id);
  if (!release?.reviewRows) return;
  const record = await jsonRead<Record | null>(file(history, id, release), null);
  if (!record || record.revision !== release.id || record.votes.length !== record.references.length ||
      record.checks.length + record.references.length !== release.reviewRows.length)
    throw new HttpError(409,tr('本版约束复核尚未完成，请稍后重试。','Verification is incomplete for this revision. Retry when ready.'));
  return { release, record };
}

function result(record:Record) {
  const accepted = record.checks.every(check => check.status === 'pass') && record.votes.every(vote => vote === 'resolved');
  return { ...record, accepted };
}

async function unchanged(history:History, id:string, release:Publication) {
  const snapshot = await history.revisionFiles(id, release.id);
  for (const name of release.formats) {
    const bytes = await fs.readFile(await safePath(history.store.workspace(id),name));
    if (createHash('sha256').update(bytes).digest('hex') !== snapshot.hash(name)) throw stale();
  }
}

export async function acceptance(history:History, id:string, revision:string) {
  const entry = await current(history,id);
  if (!entry || entry.release.id !== revision) throw stale();
  await unchanged(history,id,entry.release);
  return result(entry.record);
}

export async function feedback(history:History, id:string, body:{revision?:string; etag?:string; votes?:unknown}) {
  const entry = await current(history,id);
  if (!entry || entry.release.id !== body.revision || body.etag !== entry.record.etag) throw stale();
  const votes = body.votes;
  if (!Array.isArray(votes) || votes.length !== entry.record.references.length ||
      votes.some(v => v !== 'resolved' && v !== 'revise' && v !== null))
    throw new HttpError(400,tr('请逐项核对参考约束。','Review the reference constraints individually.'));
  await unchanged(history,id,entry.release);
  const updated = { ...entry.record, etag: randomUUID(), votes };
  await jsonWrite(file(history,id,entry.release), updated);
  return result(updated);
}

export async function requireAcceptance(history:History, id:string) {
  const entry = await current(history,id);
  if (!entry) return;
  if (!result(entry.record).accepted)
    throw new HttpError(409,tr('导出前请在工作台核对所有参考约束，并解决未通过的实测项。','Review all references and resolve outstanding measurements before export.'));
  await unchanged(history,id,entry.release);
}
