import { activate, exportGeneration, preview, rollback, rollbackPlan, stage } from './migration.ts';
import { indexImages } from './images.ts';

async function run() {
  const [action, path, value, confirm, ...extra] = process.argv.slice(2);
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('NODE_24_REQUIRED');
  if (action === 'rollback-plan' && path && value && confirm === undefined) return rollbackPlan(path, value);
  if (action === 'rollback' && path && value && confirm && extra.length === 2) {
    const [flag, option] = extra;
    if (flag === '--settings' && ['none', 'source'].includes(option)) return rollback(path, value, confirm, option);
    if (flag === '--settings-file' && option) return rollback(path, value, confirm, { file: option });
  }
  if (action === 'images' && path && value === '--confirm' && !confirm && !extra.length) {
    return indexImages(path);
  }
  if (action === 'add-image' && path && value && confirm && extra.length === 3 && extra[2] === '--confirm') {
    return indexImages(path, { account: value, key: confirm, file: extra[0], hash: extra[1] });
  }
  if ((action === 'export' || action === 'export-db') && path && value && extra.length === 1) {
    const [option] = extra;
    if (confirm === '--settings' && ['source', 'none'].includes(option)) {
      return exportGeneration(path, value, action, option);
    }
    if (confirm === '--settings-file' && option) return exportGeneration(path, value, action, { file: option });
  }
  if (path && value && !extra.length) {
    if (action === 'activate' && confirm === '--confirm') return activate(path, value);
    if (confirm === undefined) {
      if (action === 'preview') return preview(path, value);
      if (action === 'stage') return stage(path, value);
      if (action === 'export' || action === 'export-db') return exportGeneration(path, value, action);
    }
  }
  throw new Error('INVALID_ARGUMENTS');
}

try {
  console.log(JSON.stringify(await run(), null, 2));
} catch (error) {
  // ポストの本文やファイルのパスを含む例外を出力しない。
  const message = String(error?.message);
  console.error(/^[A-Z_]+$/.test(message) ? message : 'MIGRATION_FAILED');
  process.exitCode = 1;
}
