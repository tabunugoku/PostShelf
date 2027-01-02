// release:check の個々の確認 (副作用なし。test からも使う)
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { isDeepStrictEqual } from 'node:util';
import { extensionIdFromKey, idFromDoc, listZip } from './lib.mjs';

/** 必須の権限。増やすときは、利用者への影響を確認してから、ここと test を一緒に直す */
export const REQUIRED_PERMISSIONS = ['storage', 'unlimitedStorage', 'sidePanel'];
export const REQUIRED_HOST_PERMISSIONS = ['https://x.com/*', 'https://twitter.com/*'];
/** 任意のホスト権限 (利用者が許可したときだけ使う。画像のキャッシュ用) */
export const OPTIONAL_HOST_PERMISSIONS = ['https://pbs.twimg.com/*'];
/** 任意の権限 (AI エージェント連携 v86。設定をオンにしたときだけ求める)。src/shared/permissions.ts の NATIVE_MESSAGING_PERMISSIONS と同じ */
export const OPTIONAL_PERMISSIONS = ['nativeMessaging'];
/** コードの中の fetch などで、絶対 URL の文字列を直接渡してよいホスト */
export const ALLOWED_NETWORK_HOSTS = ['x.com', 'twitter.com', 'pbs.twimg.com'];
/** ホストごとではなく、この URL だけを許す通信 (更新の確認 v73。`src/shared/links.ts` の RELEASES_API_URL と同じ) */
export const ALLOWED_NETWORK_URLS = ['https://api.github.com/repos/tabunugoku/PostShelf/releases/latest'];
export const LOCALES = ['ja', 'en', 'zh_CN', 'zh_TW', 'ko', 'es', 'pt_BR', 'fr'];
/** Native Messaging のホスト名 (v86)。`src/shared/mcpprotocol.ts` の MCP_HOST_NAME と同じ。connectNative で呼んでよい唯一の名前 */
export const ALLOWED_NATIVE_HOST = 'com.tabunugoku.postshelf';

export const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

export function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out.sort();
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function checkVersion(manifest, pkg) {
  return manifest.version === pkg.version ? [] : [`manifest の version (${manifest.version}) が package.json (${pkg.version}) と違います`];
}

/** mcp/package.json と mcp/src/host.ts の版が manifest と一致するかを確かめる */
export function checkMcpVersion(manifest, mcpPkg, hostSource) {
  const errors = [];
  if (mcpPkg.version !== manifest.version) {
    errors.push(`manifest の version (${manifest.version}) が mcp/package.json (${mcpPkg.version}) と違います`);
  }
  if (!hostSource.includes(`const SERVER_VERSION = '${manifest.version}';`)) {
    errors.push(`mcp/src/host.ts の SERVER_VERSION が ${manifest.version} と一致しません`);
  }
  return errors;
}

/** リリースノートの節。英語が先で、日本語の原文は折りたたむ (AGENTS.md の「リリース」) */
export const RELEASE_NOTES_HEADINGS = ['## Added', '## Fixed', '<summary>日本語 (Japanese)</summary>', '## 追加', '## 修正'];

export function checkReleaseNotes(notes) {
  if (!notes) return ['リリースノートがありません'];
  const errors = RELEASE_NOTES_HEADINGS.filter((h) => !notes.includes(h)).map((h) => `「${h}」がありません`);
  // 英語の節を、折りたたんだ日本語より前に置く
  const english = notes.indexOf('## Added');
  const folded = notes.indexOf('<details>');
  if (english >= 0 && folded >= 0 && english > folded) errors.push('英語の節が、日本語の折りたたみより後ろにあります');
  return errors;
}

export function checkPermissions(manifest) {
  const errors = [];
  if (!same(manifest.permissions, REQUIRED_PERMISSIONS)) errors.push(`permissions が現在の一覧と違います: ${JSON.stringify(manifest.permissions)}`);
  if (!same(manifest.host_permissions, REQUIRED_HOST_PERMISSIONS)) errors.push(`host_permissions が現在の一覧と違います: ${JSON.stringify(manifest.host_permissions)}`);
  if (!same(manifest.optional_host_permissions, OPTIONAL_HOST_PERMISSIONS)) {
    errors.push(`optional_host_permissions が現在の一覧と違います: ${JSON.stringify(manifest.optional_host_permissions)}`);
  }
  if (!same(manifest.optional_permissions ?? [], OPTIONAL_PERMISSIONS)) {
    errors.push(`optional_permissions が現在の一覧と違います: ${JSON.stringify(manifest.optional_permissions)}`);
  }
  return errors;
}

/** localeMessages: { ja: {key: {message, placeholders?}}, ... } */
export function checkLocales(localeMessages) {
  const errors = [];
  const tokens = (e) => [...new Set([...(e.message.match(/\$[A-Za-z0-9_]+\$/g) ?? []), ...(e.message.match(/\$\d/g) ?? [])])].sort();
  const phs = (e) => Object.keys(e.placeholders ?? {}).sort();
  const base = localeMessages.en;
  for (const [loc, msgs] of Object.entries(localeMessages)) {
    if (loc === 'en') continue;
    for (const k of Object.keys(base)) if (!(k in msgs)) errors.push(`${loc}: キー ${k} がありません`);
    for (const k of Object.keys(msgs)) if (!(k in base)) errors.push(`${loc}: en にないキー ${k} があります`);
    for (const k of Object.keys(base)) {
      if (!(k in msgs)) continue;
      if (!same(tokens(base[k]), tokens(msgs[k])) || !same(phs(base[k]), phs(msgs[k]))) errors.push(`${loc}: ${k} のプレースホルダーが en と一致しません`);
    }
  }
  return errors;
}

const URL_ARG = String.raw`["'\x60]((?:https?|wss?):\/\/[^"'\x60\s]+)["'\x60]`;
/**
 * 通信の呼び出しで、引数が許可していないホストの文字列リテラルになっているもの。単純な形だけを見る:
 * fetch("https://...") / sendBeacon("https://...") / new WebSocket("wss://...") / XMLHttpRequest を使うファイルの .open("GET", "https://...")。
 * 変数・連結・テンプレートの式で URL を組み立てる書き方や、new Request(...) 経由は見つけられない。
 */
const NETWORK_RULES = [
  [new RegExp(String.raw`\bfetch\s*\(\s*${URL_ARG}`, 'g'), 'fetch'],
  [new RegExp(String.raw`\bsendBeacon\s*\(\s*${URL_ARG}`, 'g'), 'sendBeacon'],
  [new RegExp(String.raw`\bnew\s+WebSocket\s*\(\s*${URL_ARG}`, 'g'), 'WebSocket'],
  [
    new RegExp(String.raw`\.open\s*\(\s*["'\x60][A-Za-z]+["'\x60]\s*,\s*${URL_ARG}`, 'g'),
    'XMLHttpRequest',
    /\bnew\s+XMLHttpRequest\b/,
  ],
];

function disallowedHost(url) {
  if (url.includes('${')) return null; // テンプレートの式を含むものは、ホストを決められない
  if (ALLOWED_NETWORK_URLS.includes(url)) return null;
  try {
    const host = new URL(url).hostname;
    return ALLOWED_NETWORK_HOSTS.includes(host) ? null : host;
  } catch {
    return null;
  }
}

/** 外部のスクリプト URL、eval、new Function、リモートコードの読み込み、許可していないホストへの通信 */
export function checkNoRemoteCode(distDir) {
  const errors = [];
  const rules = [
    [/\beval\s*\(/, 'eval'],
    [/\bnew\s+Function\s*\(/, 'new Function'],
    [/\bimportScripts\s*\(/, 'importScripts'],
    [/\bimport\s*\(\s*["'`]https?:/, '外部の動的 import'],
    [/\bsrc\s*=\s*["'`]https?:/, '外部の src の代入'],
    [/<script[^>]+src\s*=\s*["']?(https?:)?\/\//i, '外部の <script src>'],
    [/\.src\s*=\s*["'`]https?:/, '外部の .src の代入'],
  ];
  for (const f of walk(distDir)) {
    if (!/\.(js|mjs|html)$/.test(f)) continue;
    const text = readFileSync(f, 'utf8');
    for (const [re, label] of rules) if (re.test(text)) errors.push(`${relative(distDir, f)}: ${label} が含まれています`);
    if (!f.endsWith('.js') && !f.endsWith('.mjs')) continue;
    for (const [re, label, guard] of NETWORK_RULES) {
      if (guard && !guard.test(text)) continue;
      for (const m of text.matchAll(re)) {
        const host = disallowedHost(m[1]);
        if (host) errors.push(`${relative(distDir, f)}: ${label} が許可していないホスト (${host}) を指しています`);
      }
    }
  }
  return errors;
}

/** TypeScript の型注釈・型宣言のノードか (実行時の参照だけを見るため、型定義は除外する) */
function isTypeOnlyNode(node) {
  return (
    ts.isTypeNode(node)
    || ts.isInterfaceDeclaration(node)
    || ts.isTypeAliasDeclaration(node)
    || ts.isPropertySignature(node)
    || ts.isMethodSignature(node)
  );
}

/** 式を囲む括弧や TS の型アサーション (as / <T> / !) を外す */
function unwrapExpr(node) {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isTypeAssertionExpression(cur)
    || ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

/** 文字列リテラル (テンプレートの置換なしを含む) なら中身を返す。それ以外は undefined */
function staticString(node) {
  const expr = unwrapExpr(node);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  return undefined;
}

/** プロパティ名の静的なテキスト (識別子・文字列リテラル・数値リテラル) */
function propertyNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return staticString(name.expression);
  return undefined;
}

/** ソースを TypeScript の AST に解析する (拡張子から JS/TS/TSX を選ぶ) */
function parseSource(fileName, text) {
  const kind = fileName.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : fileName.endsWith('.ts')
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JS;
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
}

/**
 * 同じファイルの再代入されない文字列定数 (var/let/const 名 = "値") を AST から集める。
 * 同じ名前が複数宣言されたり、あとから代入・更新されたりするものは undefined にして使わせない。
 */
function collectStringConstants(sf) {
  const defs = new Map();
  const mutated = new Set();
  const visit = (node) => {
    if (isTypeOnlyNode(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      const val = node.initializer ? staticString(node.initializer) : undefined;
      if (val === undefined) {
        mutated.add(name);
      } else if (defs.has(name) && defs.get(name) !== val) {
        mutated.add(name);
      } else {
        defs.set(name, val);
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const left = unwrapExpr(node.left);
      if (ts.isIdentifier(left)) mutated.add(left.text);
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      const target = unwrapExpr(node.operand);
      if (ts.isIdentifier(target)) mutated.add(target.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const name of mutated) defs.delete(name);
  return defs;
}

const NATIVE_APIS = new Set(['connectNative', 'sendNativeMessage']);
const GLOBAL_ROOTS = new Set(['globalThis', 'window', 'self']);
/** 単独の自由変数でもグローバルウィンドウを指し得る識別子 (ローカル束縛で隠れていない場合のみルート扱い) */
const SHADOWABLE_GLOBAL_ROOTS = new Set(['top', 'parent', 'frames']);
/** グローバルオブジェクト自身を返し得る静的プロパティ名 */
const GLOBAL_SELF_PROPS = new Set(['globalThis', 'window', 'self', 'top', 'parent', 'frames']);

/** 束縛パターン (変数・仮引数・分割代入) に指定名が含まれるか */
function bindingDeclaresName(binding, name) {
  if (!binding) return false;
  if (ts.isIdentifier(binding)) return binding.text === name;
  if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    return binding.elements.some((el) => ts.isBindingElement(el) && bindingDeclaresName(el.name, name));
  }
  return false;
}

/** 文の一覧の直下で指定名が宣言されているか */
function statementsDeclareName(statements, name) {
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      if (stmt.declarationList.declarations.some((d) => bindingDeclaresName(d.name, name))) return true;
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name?.text === name) {
      return true;
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const c = stmt.importClause;
      if (c.name?.text === name) return true;
      if (c.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings) && c.namedBindings.name.text === name) return true;
        if (ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.some((e) => e.name.text === name)) return true;
      }
    }
  }
  return false;
}

/** 識別子が現在の静的スコープ内でローカル変数・仮引数・関数名等として束縛されているか */
function isLexicallyBound(node, name) {
  let cur = node.parent;
  while (cur) {
    if ((ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isModuleBlock(cur)) && statementsDeclareName(cur.statements, name)) {
      return true;
    }
    if (ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      if (statementsDeclareName(cur.statements, name)) return true;
    }
    if ((ts.isForStatement(cur) || ts.isForInStatement(cur) || ts.isForOfStatement(cur))
      && cur.initializer && ts.isVariableDeclarationList(cur.initializer)) {
      if (cur.initializer.declarations.some((d) => bindingDeclaresName(d.name, name))) return true;
    }
    if (ts.isCatchClause(cur) && cur.variableDeclaration && bindingDeclaresName(cur.variableDeclaration.name, name)) {
      return true;
    }
    if (ts.isFunctionLike(cur)) {
      // メソッド名 (オブジェクトリテラルやクラスのメソッド名) は字句束縛を作らないため、関数宣言・関数式の名前に限定する
      if ((ts.isFunctionDeclaration(cur) || ts.isFunctionExpression(cur)) && cur.name && ts.isIdentifier(cur.name) && cur.name.text === name) {
        return true;
      }
      if (cur.parameters.some((p) => bindingDeclaresName(p.name, name))) return true;
    }
    cur = cur.parent;
  }
  return false;
}

/** 識別子ノードが非束縛のグローバルルート参照か */
function isGlobalRootIdentifier(ident, globalAliases) {
  if (GLOBAL_ROOTS.has(ident.text) || globalAliases.has(ident.text)) return true;
  if (SHADOWABLE_GLOBAL_ROOTS.has(ident.text) && !isLexicallyBound(ident, ident.text)) return true;
  return false;
}

/** 式がグローバルルート (globalThis / window / self / 非束縛の top・parent・frames、それら自身を指し直す静的参照、またはその別名) か */
function isGlobalRootExpr(node, globalAliases) {
  const expr = unwrapExpr(node);
  if (ts.isIdentifier(expr)) return isGlobalRootIdentifier(expr, globalAliases);
  if (ts.isPropertyAccessExpression(expr) && GLOBAL_SELF_PROPS.has(expr.name.text)) {
    return isGlobalRootExpr(expr.expression, globalAliases);
  }
  if (ts.isElementAccessExpression(expr)) {
    const key = staticString(expr.argumentExpression);
    if (key !== undefined && GLOBAL_SELF_PROPS.has(key)) {
      return isGlobalRootExpr(expr.expression, globalAliases);
    }
  }
  return false;
}

/** 式が chrome または追跡中の chrome 別名か */
function isChromeExpr(node, chromeAliases, globalAliases = new Set()) {
  const expr = unwrapExpr(node);
  if (ts.isIdentifier(expr)) return expr.text === 'chrome' || chromeAliases.has(expr.text);
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'chrome') {
    return isGlobalRootExpr(expr.expression, globalAliases);
  }
  if (ts.isElementAccessExpression(expr) && staticString(expr.argumentExpression) === 'chrome') {
    return isGlobalRootExpr(expr.expression, globalAliases);
  }
  return false;
}

/** 式が `chrome.runtime` または追跡中の runtime 別名か */
function isChromeRuntime(node, chromeAliases, runtimeAliases, globalAliases = new Set()) {
  const expr = unwrapExpr(node);
  if (ts.isIdentifier(expr)) return runtimeAliases.has(expr.text);
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'runtime') {
    return isChromeExpr(expr.expression, chromeAliases, globalAliases);
  }
  if (ts.isElementAccessExpression(expr) && staticString(expr.argumentExpression) === 'runtime') {
    return isChromeExpr(expr.expression, chromeAliases, globalAliases);
  }
  return false;
}

/**
 * ファイル内のグローバルルート (globalThis/window/self)・`chrome`・`chrome.runtime` の別名を固定点まで集める。
 */
function collectRuntimeAliases(sf) {
  const globalAliases = new Set();
  const chromeAliases = new Set();
  const runtimeAliases = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    const addGlobal = (name) => {
      if (!globalAliases.has(name)) {
        globalAliases.add(name);
        changed = true;
      }
    };
    const addChrome = (name) => {
      if (!chromeAliases.has(name)) {
        chromeAliases.add(name);
        changed = true;
      }
    };
    const addRuntime = (name) => {
      if (!runtimeAliases.has(name)) {
        runtimeAliases.add(name);
        changed = true;
      }
    };
    const recordBinding = (pattern, init) => {
      if (!init) return;
      if (ts.isIdentifier(pattern)) {
        if (isGlobalRootExpr(init, globalAliases)) addGlobal(pattern.text);
        else if (isChromeExpr(init, chromeAliases, globalAliases)) addChrome(pattern.text);
        else if (isChromeRuntime(init, chromeAliases, runtimeAliases, globalAliases)) addRuntime(pattern.text);
      } else if (ts.isObjectBindingPattern(pattern)) {
        const initIsGlobal = isGlobalRootExpr(init, globalAliases);
        const initIsChrome = isChromeExpr(init, chromeAliases, globalAliases);
        for (const el of pattern.elements) {
          const prop = el.propertyName ? propertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : undefined);
          if (initIsGlobal && prop !== undefined && GLOBAL_SELF_PROPS.has(prop) && ts.isIdentifier(el.name)) addGlobal(el.name.text);
          if (initIsGlobal && prop === 'chrome' && ts.isIdentifier(el.name)) addChrome(el.name.text);
          if (initIsChrome && prop === 'runtime' && ts.isIdentifier(el.name)) addRuntime(el.name.text);
        }
      }
    };
    const visit = (node) => {
      if (isTypeOnlyNode(node)) return;
      if (ts.isVariableDeclaration(node)) {
        recordBinding(node.name, node.initializer);
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = unwrapExpr(node.left);
        if (ts.isIdentifier(left)) {
          if (isGlobalRootExpr(node.right, globalAliases)) addGlobal(left.text);
          else if (isChromeExpr(node.right, chromeAliases, globalAliases)) addChrome(left.text);
          else if (isChromeRuntime(node.right, chromeAliases, runtimeAliases, globalAliases)) addRuntime(left.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { globalAliases, chromeAliases, runtimeAliases };
}

/** `Reflect.get` / `Reflect.apply` / `Object.getOwnPropertyDescriptor` の呼び出しか */
function isReflectOrDescriptorCall(call) {
  const callee = unwrapExpr(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const obj = unwrapExpr(callee.expression);
  if (!ts.isIdentifier(obj)) return false;
  if (obj.text === 'Reflect' && (callee.name.text === 'get' || callee.name.text === 'apply')) return true;
  if (obj.text === 'Object' && callee.name.text === 'getOwnPropertyDescriptor') return true;
  return false;
}

/** 括弧・型注釈を遡って外側の親ノードと、式としての最終ノードを返す */
function outerExprAndParent(node) {
  let cur = node;
  while (
    cur.parent
    && (
      ts.isParenthesizedExpression(cur.parent)
      || ts.isAsExpression(cur.parent)
      || ts.isTypeAssertionExpression(cur.parent)
      || ts.isNonNullExpression(cur.parent)
    )
  ) {
    cur = cur.parent;
  }
  return { cur, parent: cur.parent };
}

/** そのまま `chrome.runtime` (別名なし・添字なし) か */
function isLiteralChromeRuntime(node) {
  const expr = unwrapExpr(node);
  return (
    ts.isPropertyAccessExpression(expr)
    && expr.name.text === 'runtime'
    && ts.isIdentifier(unwrapExpr(expr.expression))
    && unwrapExpr(expr.expression).text === 'chrome'
  );
}

/** 式が真偽値判定だけに使われており、値自体が外へ返らないか (if / ?: 条件 / ! / while 等) */
function isBooleanOnlyContext(node) {
  const { cur, parent } = outerExprAndParent(node);
  if (!parent) return false;
  if (ts.isIfStatement(parent) && parent.expression === cur) return true;
  if (ts.isWhileStatement(parent) && parent.expression === cur) return true;
  if (ts.isDoStatement(parent) && parent.expression === cur) return true;
  if (ts.isForStatement(parent) && parent.condition === cur) return true;
  if (ts.isConditionalExpression(parent) && parent.condition === cur) return true;
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return true;
  if (
    ts.isBinaryExpression(parent)
    && (
      parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken
    )
  ) {
    return isBooleanOnlyContext(parent);
  }
  return false;
}

/** `chrome` または `chrome.runtime` を値として取り出さず、静的なプロパティ参照・存在確認だけに使っているか */
function isSafeApiPosition(node) {
  const { cur, parent } = outerExprAndParent(node);
  if (!parent) return false;
  // chrome.xxx / chrome.runtime.xxx の静的なプロパティ参照
  if (ts.isPropertyAccessExpression(parent) && parent.expression === cur) return true;
  // typeof chrome / typeof chrome.runtime
  if (ts.isTypeOfExpression(parent)) return true;
  // 厳密/緩い比較 (chrome.runtime === undefined 等は真偽値のみ返す)
  if (
    ts.isBinaryExpression(parent)
    && (
      parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken
      || parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
      || parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken
      || parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
    )
  ) {
    return true;
  }
  // && / || / if / ! などの真偽値専用文脈 (const x = chrome.runtime || null のような値返却は不可)
  return isBooleanOnlyContext(cur);
}

/**
 * AST を使って 1 ファイル内の Native Messaging API (connectNative / sendNativeMessage) の参照と呼び出しを検査する。
 * - sendNativeMessage は全ファイルで禁止。
 * - `chrome` および `chrome.runtime` を変数・オブジェクト・配列・関数引数・戻り値へ逃がす参照 (間接参照の入口) を全ファイルで禁止。
 * - allowed === false のファイルは、connectNative の参照・添字・分割代入を 1 つでも見つけたら失敗。
 * - allowed === true のファイルは、すべての connectNative 呼び出しが ALLOWED_NATIVE_HOST を直接渡しており、
 *   かつリテラル `chrome.runtime.connectNative(ALLOWED_NATIVE_HOST)` が直接呼ばれていることを確かめる。
 */
function inspectNativeAst(sf, label, { allowed, resolveArg }) {
  const errors = [];
  const { globalAliases, chromeAliases, runtimeAliases } = collectRuntimeAliases(sf);
  let resolvedCount = 0;
  let directRuntimeCount = 0;

  const visit = (node) => {
    if (isTypeOnlyNode(node)) return;

    // 0. `chrome` / `globalThis.chrome` / `chrome.runtime` / グローバルルート (非束縛の top・parent・frames や window.self 等の自己参照を含む) の値エスケープを禁止
    if (ts.isIdentifier(node) && (node.text === 'chrome' || GLOBAL_ROOTS.has(node.text) || SHADOWABLE_GLOBAL_ROOTS.has(node.text))) {
      const p = node.parent;
      const isNonValueName = (ts.isPropertyAccessExpression(p) && p.name === node)
        || (ts.isPropertyAssignment(p) && p.name === node)
        || (ts.isMethodDeclaration(p) && p.name === node)
        || (ts.isBindingElement(p) && p.propertyName === node)
        || (ts.isParameter(p) && p.name === node)
        || (ts.isVariableDeclaration(p) && p.name === node)
        || (ts.isImportSpecifier(p) && p.propertyName === node);
      const isRoot = node.text === 'chrome' || GLOBAL_ROOTS.has(node.text) || !isLexicallyBound(node, node.text);
      if (isRoot && !isNonValueName && !isSafeApiPosition(node)) {
        errors.push(`${label}: ${node.text} を直接のプロパティ参照以外 (別名・オブジェクト格納・引数渡し等) で参照しています`);
      }
    } else if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && isGlobalRootExpr(node, globalAliases)
      && !isSafeApiPosition(node)
    ) {
      errors.push(`${label}: グローバルオブジェクトへの静的参照 (${node.getText(sf)}) を直接のプロパティ参照以外で参照しています`);
    } else if (
      ts.isPropertyAccessExpression(node)
      && isChromeExpr(node, chromeAliases, globalAliases)
      && !isSafeApiPosition(node)
    ) {
      errors.push(`${label}: globalThis.chrome 等を直接のプロパティ参照以外で参照しています`);
    }
    if ((isLiteralChromeRuntime(node) || (ts.isPropertyAccessExpression(node) && isChromeRuntime(node, chromeAliases, runtimeAliases, globalAliases))) && !isSafeApiPosition(node)) {
      errors.push(`${label}: chrome.runtime を直接のプロパティ参照以外 (別名・オブジェクト格納・引数渡し等) で参照しています`);
    }

    // 1. 添字アクセス: obj['connectNative'|'sendNativeMessage'] と、chrome / chrome.runtime / グローバルルート (別名・自己参照含む) への動的添字を禁止
    if (ts.isElementAccessExpression(node)) {
      const key = staticString(node.argumentExpression);
      if (key !== undefined && NATIVE_APIS.has(key)) {
        errors.push(`${label}: ${key} を添字アクセスで参照しています`);
      } else if (key === undefined && (isChromeRuntime(node.expression, chromeAliases, runtimeAliases, globalAliases) || isChromeExpr(node.expression, chromeAliases, globalAliases))) {
        errors.push(`${label}: chrome / chrome.runtime (またはその別名) への動的な添字アクセスは禁止です`);
      } else if ((key === 'chrome' || key === undefined || GLOBAL_SELF_PROPS.has(key)) && isGlobalRootExpr(node.expression, globalAliases)) {
        errors.push(`${label}: globalThis / window / self (またはその別名・自己参照) への chrome・自己参照・動的な添字アクセスは禁止です`);
      }
    }

    // 2. Reflect.get / Reflect.apply / Object.getOwnPropertyDescriptor で chrome / runtime / グローバルルート (別名含む) を参照する行為を禁止
    if (ts.isCallExpression(node) && isReflectOrDescriptorCall(node)) {
      const firstArg = node.arguments[0];
      if (firstArg && (isChromeRuntime(firstArg, chromeAliases, runtimeAliases, globalAliases) || isChromeExpr(firstArg, chromeAliases, globalAliases) || isGlobalRootExpr(firstArg, globalAliases))) {
        errors.push(`${label}: chrome / chrome.runtime / グローバルルートへの間接的なプロパティ参照 (${node.expression.getText(sf)}) は禁止です`);
      }
    }

    // 3. 分割代入: const { connectNative } = ... / const { sendNativeMessage } = ... を禁止
    if (ts.isBindingElement(node)) {
      const prop = node.propertyName ? propertyNameText(node.propertyName) : (ts.isIdentifier(node.name) ? node.name.text : undefined);
      if (prop !== undefined && NATIVE_APIS.has(prop)) {
        errors.push(`${label}: ${prop} を分割代入で取り出しています`);
      }
    }

    // 4. 文字列リテラル "connectNative" / "sendNativeMessage" (Reflect.get 等での間接参照を防ぐ)
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && NATIVE_APIS.has(node.text)) {
      const parent = node.parent;
      const alreadyReported = ts.isElementAccessExpression(parent) && parent.argumentExpression === node;
      if (!alreadyReported) {
        errors.push(`${label}: 文字列 "${node.text}" がコードに含まれています (間接参照は禁止)`);
      }
    }

    // 5. オブジェクトのプロパティ定義 `connectNative: ...` / `sendNativeMessage: ...`
    if (ts.isPropertyAssignment(node)) {
      const name = propertyNameText(node.name);
      if (name === 'sendNativeMessage') {
        errors.push(`${label}: sendNativeMessage を使っています (禁止)`);
      } else if (name === 'connectNative' && !allowed) {
        errors.push(`${label}: connectNative を使っています`);
      }
    }
    if (ts.isShorthandPropertyAssignment(node) && NATIVE_APIS.has(node.name.text)) {
      errors.push(`${label}: ${node.name.text} をプロパティ短縮記法で参照しています`);
    }

    // 6. プロパティ参照 `*.connectNative` / `*.sendNativeMessage`
    if (ts.isPropertyAccessExpression(node) && NATIVE_APIS.has(node.name.text)) {
      const api = node.name.text;
      if (api === 'sendNativeMessage') {
        errors.push(`${label}: sendNativeMessage を使っています (禁止)`);
      } else if (!allowed) {
        errors.push(`${label}: connectNative を使っています`);
      } else {
        const { cur, parent } = outerExprAndParent(node);
        const call = parent && ts.isCallExpression(parent) && parent.expression === cur ? parent : null;
        if (!call) {
          errors.push(`${label}: connectNative を直接呼び出さずに参照しています (別名への代入は禁止)`);
        } else if (call.arguments.length !== 1 || ts.isSpreadElement(call.arguments[0])) {
          errors.push(`${label}: connectNative の引数が 1 つではありません`);
        } else {
          const arg = call.arguments[0];
          const host = resolveArg(arg);
          if (host === undefined) {
            errors.push(`${label}: connectNative の引数 (${arg.getText(sf)}) のホスト名を決められません`);
          } else if (host !== ALLOWED_NATIVE_HOST) {
            errors.push(`${label}: connectNative が許可していないホスト名 (${host}) を呼んでいます`);
          } else {
            resolvedCount++;
            // 直接呼び出しの計上は、別名を含めずリテラルの `chrome.runtime.connectNative(...)` のみ
            if (isLiteralChromeRuntime(node.expression)) directRuntimeCount++;
          }
        }
      }
    }

    // 7. 単独の識別子 `connectNative` / `sendNativeMessage` (プロパティ名・アクセス先以外の変数参照や直接呼び出し)
    if (ts.isIdentifier(node) && NATIVE_APIS.has(node.text)) {
      const p = node.parent;
      const isPropName = (ts.isPropertyAccessExpression(p) && p.name === node)
        || (ts.isPropertyAssignment(p) && p.name === node)
        || (ts.isShorthandPropertyAssignment(p) && p.name === node)
        || (ts.isBindingElement(p) && (p.name === node || p.propertyName === node));
      if (!isPropName) {
        errors.push(`${label}: ${node.text} を識別子として直接参照しています`);
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (allowed && (!resolvedCount || !directRuntimeCount)) {
    errors.push(`${label}: ${ALLOWED_NATIVE_HOST} を呼ぶ connectNative がありません`);
  }
  return { errors, resolvedCount };
}

/** src/shared/mcpprotocol.ts の AST から `export const MCP_HOST_NAME = '...'` の値を取り出す */
export function readProtocolHostName(srcDir) {
  const protocolPath = join(srcDir, 'shared', 'mcpprotocol.ts');
  if (!existsSync(protocolPath)) return undefined;
  const sf = parseSource(protocolPath, readFileSync(protocolPath, 'utf8'));
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === 'MCP_HOST_NAME' && decl.initializer) {
        return staticString(decl.initializer);
      }
    }
  }
  return undefined;
}

/** src の connectNative は background/mcpbridge.ts の 1 ファイルだけ。引数は MCP_HOST_NAME の定数だけ */
function checkNativeSource(srcDir) {
  const errors = [];
  const hostName = readProtocolHostName(srcDir);
  if (hostName === undefined) errors.push('src/shared/mcpprotocol.ts に MCP_HOST_NAME の定数がありません');
  const resolveArg = (arg) => {
    const expr = unwrapExpr(arg);
    return ts.isIdentifier(expr) && expr.text === 'MCP_HOST_NAME' ? hostName : undefined;
  };
  let bridgeFound = false;
  for (const f of walk(srcDir)) {
    if (!/\.(ts|tsx)$/.test(f)) continue;
    const rel = relative(srcDir, f).split(sep).join('/');
    const text = readFileSync(f, 'utf8');
    const sf = parseSource(f, text);
    const allowed = rel === 'background/mcpbridge.ts';
    if (allowed) bridgeFound = true;
    const res = inspectNativeAst(sf, `src/${rel}`, { allowed, resolveArg });
    if (!allowed && res.errors.length) {
      errors.push(...res.errors.map((e) => `${e} (使ってよいのは background/mcpbridge.ts だけです)`));
    } else {
      errors.push(...res.errors);
    }
  }
  if (!bridgeFound) errors.push('src/background/mcpbridge.ts に connectNative の呼び出しがありません');
  return errors;
}

/**
 * Native Messaging (v86)。TypeScript の AST で dist と src を検査する。
 * dist で connectNative を使うのは background.js だけ、src は background/mcpbridge.ts だけ。
 * 呼ぶホスト名は ALLOWED_NATIVE_HOST だけに限る。添字アクセス・動的キー・分割代入・別名への代入も検出する。
 */
export function checkNativeMessaging(distDir, srcDir) {
  const errors = [];
  let backgroundFound = false;
  for (const f of walk(distDir)) {
    if (!/\.(js|mjs|html)$/.test(f)) continue;
    const rel = relative(distDir, f).split(sep).join('/');
    const text = readFileSync(f, 'utf8');
    if (f.endsWith('.html')) {
      const htmlErrors = [];
      for (const m of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
        const sf = parseSource(`${rel}.js`, m[1]);
        htmlErrors.push(...inspectNativeAst(sf, rel, { allowed: false, resolveArg: () => undefined }).errors);
      }
      if (htmlErrors.length) {
        errors.push(...htmlErrors);
      } else if (/\b(?:connectNative|sendNativeMessage)\b/.test(text)) {
        errors.push(`${rel}: connectNative / sendNativeMessage を使っています (使ってよいのは background.js の connectNative だけです)`);
      }
      continue;
    }
    const sf = parseSource(f, text);
    const allowed = rel === 'background.js';
    if (allowed) backgroundFound = true;
    const defs = allowed ? collectStringConstants(sf) : new Map();
    const resolveArg = (arg) => {
      const lit = staticString(arg);
      if (lit !== undefined) return lit;
      const expr = unwrapExpr(arg);
      return ts.isIdentifier(expr) ? defs.get(expr.text) : undefined;
    };
    const res = inspectNativeAst(sf, rel, { allowed, resolveArg });
    if (!allowed && res.errors.length) {
      errors.push(...res.errors.map((e) => `${e} (使ってよいのは background.js だけです)`));
    } else {
      errors.push(...res.errors);
    }
  }
  if (!backgroundFound) errors.push('dist/background.js に connectNative の呼び出しがありません');
  if (srcDir) errors.push(...checkNativeSource(srcDir));
  return errors;
}

/** manifest が指すファイル (パス) の一覧。web_accessible_resources の glob は前置きのディレクトリ/ファイルを返す */
export function manifestFiles(manifest) {
  const files = new Set();
  const add = (p) => p && files.add(p);
  Object.values(manifest.icons ?? {}).forEach(add);
  Object.values(manifest.action?.default_icon ?? {}).forEach(add);
  add(manifest.action?.default_popup);
  add(manifest.background?.service_worker);
  add(manifest.side_panel?.default_path);
  for (const cs of manifest.content_scripts ?? []) [...(cs.js ?? []), ...(cs.css ?? [])].forEach(add);
  for (const w of manifest.web_accessible_resources ?? []) for (const r of w.resources) files.add(r);
  return [...files];
}

export function checkManifestFilesInZip(manifest, zipNames) {
  const errors = [];
  const set = new Set(zipNames);
  if (!set.has('manifest.json')) errors.push('zip の直下に manifest.json がありません');
  if (!set.has('_locales/en/messages.json')) errors.push('zip に _locales/en/messages.json がありません');
  for (const f of manifestFiles(manifest)) {
    const ok = f.includes('*') ? zipNames.some((n) => n.startsWith(f.slice(0, f.indexOf('*')))) : set.has(f);
    if (!ok) errors.push(`manifest が指す ${f} が zip にありません`);
  }
  for (const n of zipNames) {
    if (/\.map$|\.ts$|\.tsx$/.test(n) || n.split('/').includes('node_modules') || /^(test|src)\//.test(n)) errors.push(`zip に入れてはいけないファイル: ${n}`);
  }
  return errors;
}

export function checkKeyId(manifest, installMd) {
  if (!manifest.key) return ['manifest に key がありません'];
  const id = extensionIdFromKey(manifest.key);
  const doc = idFromDoc(installMd);
  if (!doc) return ['docs/INSTALL.md に拡張機能 ID が見つかりません'];
  return doc === id ? [] : [`key から求めた ID (${id}) が docs/INSTALL.md の ID (${doc}) と違います`];
}

export function distNames(distDir) {
  return walk(distDir).map((f) => relative(distDir, f).split(sep).join('/'));
}
export { existsSync, listZip };

/** 通常版の基準は変えず、候補版に明示した差分だけを許す。 */
export function checkServerManifest(manifest, version, baseline = readJson('test/fixtures/parity-update.json')) {
  const errors = [];
  if (!manifest.key || extensionIdFromKey(manifest.key) !== baseline.id) errors.push('拡張 ID');
  const expected = {
    ...baseline.manifest,
    version: version.split('-')[0],
    version_name: version,
    options_page: 'settings.html',
    optional_host_permissions: ['https://pbs.twimg.com/*', 'http://127.0.0.1/*', 'https://*.ts.net/*'],
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'none'; form-action 'none'; " +
        "connect-src 'self' http://127.0.0.1:17323 https://*.ts.net https://pbs.twimg.com https://api.github.com",
    },
  };
  for (const key of new Set([...Object.keys(expected), ...Object.keys(manifest)])) {
    if (key !== 'key' && !isDeepStrictEqual(expected[key], manifest[key])) errors.push(key);
  }
  return errors;
}

/** 動的な通信先は URL の文字列検査だけでは判別できない。ビルド後の通信と権限要求を入口ごとに照合する。 */
export function serverNetworkSurface(file, source) {
  const sf = parseSource(file, source);
  const entries = [];
  const bindings = new Set([
    'TWIMG_URL', 'isTwimgUrl', 'permission', 'loopback', 'defaultEndpoint', 'IMAGE_ORIGINS', 'NATIVE_MESSAGING_PERMISSIONS', 'RELEASES_API_URL',
  ]);
  const record = node => entries.push(node.getText(sf).replace(/\r\n/g, '\n'));
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && /^(destination|normalizeEndpoint|permissionFor)$/.test(node.name?.text)) {
      record(node);
    }
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText(sf);
      if (/^(fetch|isTwimgUrl|fetchImageBlob|.*\.fetch|.*permissions\??\.request|destination|permissionFor)$/.test(name)) record(node);
    }
    if (ts.isIdentifier(node) && /^(WebSocket|XMLHttpRequest|EventSource|sendBeacon|WebTransport)$/.test(node.text)) {
      record(node);
    }
    // 関数を別名で保持してから呼ぶ形、分割代入、call・bind 経由も入口の追加として扱う。
    if (ts.isIdentifier(node) && ['fetch', 'permissions'].includes(node.text)) {
      const parent = node.parent;
      const ref = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
      if (ts.isCallExpression(ref.parent) && ref.parent.expression === ref) {
        // 直接の呼び出しは引数ごと上で記録する。
      } else if (ts.isPropertyAccessExpression(ref.parent) && ref.parent.expression === ref) {
        record(ref.parent);
      } else if (ts.isVariableDeclaration(parent) || ts.isBindingElement(parent)) {
        record(parent);
      } else {
        record(ref);
      }
    }
    if (ts.isStringLiteralLike(node) && /^(fetch|permissions|request|WebSocket|sendBeacon|XMLHttpRequest)$/.test(node.text) &&
        ts.isElementAccessExpression(node.parent)) record(node.parent);
    if (ts.isVariableDeclaration(node) && bindings.has(node.name.getText(sf))) record(node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        bindings.has(node.left.getText(sf))) record(node);
    if (ts.isIfStatement(node) && /^(normalizeEndpoint\(endpoint\)|!\["pair"|!await chrome\.permissions\.contains\(permissionFor)/.test(
      node.expression.getText(sf))) record(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return entries.sort();
}

/** 再審査した通信箇所だけを許す。通常版・候補版のビルドで基準を書き換えない。 */
export function checkServerNetwork(file, source, baseline = readJson('test/fixtures/server-network.json')) {
  const expected = baseline.files[file]?.map(index => baseline.entries[index]).sort();
  const actual = serverNetworkSurface(file, source);
  if (isDeepStrictEqual(actual, expected)) return [];
  const before = expected ?? [];
  const changes = [];
  for (const entry of new Set([...before, ...actual])) {
    const delta = actual.filter(item => item === entry).length - before.filter(item => item === entry).length;
    if (delta) changes.push((delta > 0 ? '+' : '') + delta + ' ' + entry.slice(0, 160));
  }
  return [file + ': 通信・権限要求が基準と不一致', ...changes];
}
