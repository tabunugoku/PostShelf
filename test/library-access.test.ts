import { expect, it } from 'vitest';
import { agentScopes, assertLibraryTarget, browserScope, type LibraryTarget } from '../src/shared/libraryAccess';

const local = { account: 'sample_a', mode: undefined };
const server = { account: 'sample_a', mode: { endpoint: 'https://sample.invalid', serverId: 'one', epoch: 'first' } };

it('ブラウザ内と Server の同一保存先だけに結果を反映できる', () => {
  for (const target of [local, server]) {
    expect(() => assertLibraryTarget(target, structuredClone(target))).not.toThrow();
    expect(() => assertLibraryTarget(target, { ...target, account: 'sample_b' })).toThrow('409');
    const pending: LibraryTarget = { ...target, mode: 'pending' };
    expect(() => assertLibraryTarget(target, pending)).toThrow('409');
    expect(() => assertLibraryTarget(pending, target)).toThrow('409');
  }
  expect(() => assertLibraryTarget(local, server)).toThrow('409');
  expect(() => assertLibraryTarget(server, local)).toThrow('409');
});

it.each(['endpoint', 'serverId', 'epoch'])('保存先の %s だけが変わっても以前の結果を拒否する', key => {
  const next = { ...server, mode: { ...server.mode, [key]: 'changed' } };
  expect(() => assertLibraryTarget(server, next)).toThrow('409');
});

it('ブラウザ API は操作ごとの権限を要求し、未知の操作を拒否する', () => {
  expect(browserScope('list')).toBe('read');
  for (const action of ['save', 'restore', 'enrich']) expect(browserScope(action)).toBe('save');
  for (const action of ['create', 'classify']) expect(browserScope(action)).toBe('classify');
  expect(browserScope('delete')).toBe('delete');
  for (const action of ['archive', 'constructor', '__proto__', 'unknown']) expect(browserScope(action)).toBeUndefined();
});

it('常駐 MCP には読み取り、分類、アーカイブの操作だけを公開する', () => {
  expect(agentScopes).toEqual({
    list_accounts: 'read', list_folders: 'read', search_posts: 'read', get_post: 'read',
    create_folder: 'classify', add_to_folders: 'classify', remove_from_folders: 'classify',
    archive_posts: 'archive', unarchive_posts: 'archive',
  });
});
