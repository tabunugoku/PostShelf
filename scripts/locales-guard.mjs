// 全エージェント共通の pre-commit ガード: 承認前の static/_locales/ 編集コミットを止める
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** ステージされたファイルに static/_locales/ が含まれる場合、ALLOW_LOCALES_EDIT=1 が無ければエラー文を返す */
export function checkStagedLocales(stagedFiles, env = process.env) {
  const hits = stagedFiles.filter((file) => file.replace(/\\/g, '/').includes('static/_locales/'));
  if (hits.length === 0 || env.ALLOW_LOCALES_EDIT === '1') return null;
  return [
    'エラー: static/_locales/ の文言は、利用者が 1 件ずつ承認したものだけ変更できます。',
    '対象ファイル:',
    ...hits.map((file) => `  - ${file}`),
    '承認済みの変更をコミットするときは ALLOW_LOCALES_EDIT=1 を付けて実行してください。',
  ].join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const staged = execSync('git diff --cached --name-only', { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  const error = checkStagedLocales(staged);
  if (error) {
    console.error(error);
    process.exit(1);
  }
}
