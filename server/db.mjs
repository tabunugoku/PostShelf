// 所有者が手元で実行する試作 DB 専用のコマンド。標準出力には作成したファイルのパスだけを返す。
const [mode, source, parent, ...extra] = process.argv.slice(2);
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('NODE_24_REQUIRED');
  process.exitCode = 1;
} else if (!['backup', 'restore'].includes(mode) || !source || !parent || extra.length) {
  console.error('node server/db.mjs backup <database> <output-directory>');
  console.error('node server/db.mjs restore <backup-directory> <output-directory>');
  process.exitCode = 1;
} else {
  try {
    const { copyDatabase } = await import('./src/recovery.ts');
    console.log(await copyDatabase(mode, source, parent));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
