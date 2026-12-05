#!/usr/bin/env node
/**
 * 前端打包：把 web/ 的模块图与样式表各合成一份，产物落在 web/dist/。
 *
 * 为什么要有这一步：前端原本是「几十个 ES 模块 + 20 份样式表」直接裸跑，
 * 网关对文本资源发 no-store（改完必须立刻生效），于是每次冷启动都要重走
 * 几十个往返。在 200ms 级别的移动链路上，这笔开销比传输字节本身贵得多。
 *
 * 约定：
 *  - 入口固定 web/app.js，产物名带内容哈希：app.<8位hex>.js / app.<8位hex>.css
 *    （带哈希才敢让浏览器长期缓存；同一个 URL 的内容必须永不变化）
 *  - 每次构建写 web/dist/manifest.json 记录「这一批产物叫什么」，网关据此
 *    在响应首页时把 `/dist/app.js`、`/dist/app.css` 换成哈希名
 *  - 产物是构建物，不进仓库；网关启动时会按 manifest.builtAt 自动重建
 *  - 样式表顺序 = 层叠顺序，见 STYLES；新增样式表必须登记在这里（有测试兜底）
 *
 * 用法：
 *   node scripts/build-web.mjs            构建一次
 *   node scripts/build-web.mjs --watch    监听改动重建
 *   node scripts/build-web.mjs --silent   只在出错时出声（网关自动构建用）
 */

import { build, context } from 'esbuild';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress as brotliCompressCb, constants as zlibConstants, gzip as gzipCb } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ASSET_NAME, DIST_DIRNAME, MANIFEST_NAME, readDistManifest, webBundleState } from '../gateway/web-build.mjs';

const compressBrotli = promisify(brotliCompressCb);
const compressGzip = promisify(gzipCb);
const PRECOMPRESS_MIN_BYTES = 1024;
const PRECOMPRESS_TARGET = /^(app\.[0-9a-f]{8}\.(?:js|css)|chunk-[A-Z0-9]+\.js)$/;

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..');
export const webRoot = path.join(repoRoot, 'web');
export const outDir = path.join(webRoot, DIST_DIRNAME);

/**
 * 样式表的层叠顺序。改成别的顺序会改到真实渲染结果，
 * 尤其 themes/dark.css 必须在最后（它靠顺序 + 特异性双重覆盖）。
 */
export const STYLES = [
  'themes/warm-paper.css',
  'style.css',
  'home.css',
  'workspace.css',
  'action-confirmation.css',
  'settings.css',
  'session-actions.css',
  'message-actions.css',
  'casual.css',
  'casual-stickers.css',
  'casual-call.css',
  'card-height.css',
  'code-copy.css',
  'lightbox.css',
  'code-folder-picker.css',
  'code-panel.css',
  'connection-banner.css',
  'pending-state.css',
  'pixel-bloom.css',
  'feed/feed.css',
  'subagent-sheet.css',
  // 文件预览：docx 用 file-preview 自带样式；xlsx / pptx / pdf 各自一份，
  // 只在打开对应文件时才用得上，但样式表不切分（总量小于 10KB，合并比多一次请求划算）。
  'xlsx-preview.css',
  'pptx-preview.css',
  'pdf-preview.css',
  'toast.css',
  'diagnostics.css',
  // 技能选择面板：底部浮层 + 输入框上方的已选 chip，独立命名空间。
  'skill-picker.css',
  // 快捷选模型与思考级别底部弹层（复用 settings 列表与分段样式）。
  'model-picker.css',
  'session-controls.css',
  'tool-approval.css',
  'session-export.css',
  'activity.css',
  'slash-commands.css',
  'governance-panel.css',
  'math.css',
  'session-branches.css',
  'themes/dark.css',
];

export const JS_ENTRY = 'app.js';

/**
 * 构建期的临时产物名：带一个进程内唯一标记（pid + 时间）。
 * 为什么不再用固定名：网关自构建、测试预构建、开发者手敲的构建可能同时跑，
 * 固定名会让两个进程互相覆盖对方半写的 app.js —— 读到的就是半截产物。
 * 产物出来才知道哈希，这些临时名字不会留在 dist 里。
 */
const TMP_TAG = `${process.pid}-${Date.now().toString(36)}`;
const TMP_BASE = `app.tmp-${TMP_TAG}`;
const TMP_JS = `${TMP_BASE}.js`;
const TMP_MAP = `${TMP_BASE}.js.map`;
const TMP_CSS = `styles.tmp-${TMP_TAG}.css`;

/** 构建锁：同一时刻只允许一个进程往 dist 里发布产物（见 withBuildLock）。 */
const LOCK_NAME = 'build.lock';
/** 持有锁时多久刷一次 mtime / 多久不刷算残留 / 等锁最多多久。 */
const LOCK_HEARTBEAT_MS = 10_000;
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 60_000;

const SOURCE_MAP_COMMENT = /^\/\/# sourceMappingURL=.*$/m;

/** 样式入口用 stdin 喂给 esbuild：@import 会被内联，顺序即数组顺序。 */
function styleEntrySource() {
  return STYLES.map((rel) => `@import ${JSON.stringify(`./${rel.replace(/\\/g, '/')}`)};`).join('\n');
}

/**
 * watch 下两个 esbuild 上下文各有一个 onEnd。这里只告诉 finalize「哪一侧重建了」，
 * 由它发布那一侧、把另一侧的产物名从清单里继承下来。
 * 不要在这两个回调里各跑一次全量发布：先跑完的那个会去读对方还没生成（或已被自己删掉）的
 * 临时文件，于是清单更新失败、页面上还挂着旧哈希名。
 */
function manifestPlugin(side) {
  return {
    name: `dist-manifest-${side}`,
    setup(buildApi) {
      buildApi.onEnd((result) => {
        if (result.errors.length) return;
        scheduleFinalize(side);
      });
    },
  };
}

function jsOptions({ watch = false } = {}) {
  return {
    absWorkingDir: webRoot,
    // 临时产物名带进程标记，两个构建进程同时跑也不会互相覆盖半写的文件。
    entryPoints: [{ in: JS_ENTRY, out: TMP_BASE }],
    bundle: true,
    format: 'esm',
    target: ['chrome100', 'safari15'],
    platform: 'browser',
    outdir: outDir,
    // 按需加载的分块：PDF 预览要引 pdf.js（1MB 级），不能塞进主包拖慢每次冷启动。
    // 开切分后，`await import()` 的模块会单独出一个包；包名自带内容哈希（chunk-XXXXXXXX.js），
    // 所以它们也能按 immutable 缓存——前提是清单里登记（网关靠清单认「内容寻址」）。
    splitting: true,
    chunkNames: 'chunk-[hash]',
    // 弱网下字节数也算钱：网关不做 gzip，就靠这里压掉空白与注释
    minify: true,
    sourcemap: 'linked',
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
    plugins: [outputsPlugin(), katexStylePlugin(), ...(watch ? [manifestPlugin('js')] : [])],
  };
}

function cssOptions({ watch = false } = {}) {
  return {
    absWorkingDir: webRoot,
    stdin: {
      contents: styleEntrySource(),
      resolveDir: webRoot,
      sourcefile: 'styles.entry.css',
      loader: 'css',
    },
    outfile: path.join(outDir, TMP_CSS),
    bundle: true,
    minify: true,
    target: ['chrome100', 'safari15'],
    logLevel: 'warning',
    plugins: watch ? [manifestPlugin('css')] : [],
  };
}

/** 产物是否比源文件旧（网关启动时据此决定要不要重建）。 */
export async function isStale() {
  const state = await webBundleState(webRoot);
  return state.missing || state.stale;
}

function hash8(input) {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
}

/**
 * 哈希只算代码本体，不算 sourceMappingURL 那一行：
 * 那行要跟着哈希名改写，把它算进去就成了「名字决定内容、内容决定名字」的循环。
 * 剩下的映射是一一对应的，改了代码一定换名。
 */
async function publishScript() {
  const code = await fsp.readFile(path.join(outDir, TMP_JS), 'utf8');
  const name = `app.${hash8(code.replace(SOURCE_MAP_COMMENT, ''))}.js`;
  const mapName = `${name}.map`;
  const body = code.replace(SOURCE_MAP_COMMENT, `//# sourceMappingURL=${mapName}`);
  await fsp.writeFile(path.join(outDir, name), body);
  await fsp.rename(path.join(outDir, TMP_MAP), path.join(outDir, mapName));
  await fsp.rm(path.join(outDir, TMP_JS), { force: true });
  return { name, mapName, bytes: Buffer.byteLength(body) };
}

async function publishStyles() {
  const css = await fsp.readFile(path.join(outDir, TMP_CSS));
  const name = `app.${hash8(css)}.css`;
  await fsp.writeFile(path.join(outDir, name), css);
  await fsp.rm(path.join(outDir, TMP_CSS), { force: true });
  return { name, bytes: css.length };
}

/**
 * 名字形状是网关注入时的信任边界：构建端先自己挡一道，
 * 免得写出一个网关拒认的名字（那时页面会一直指着稳定名，静默跑旧代码）。
 */
function assertName(kind, name) {
  if (!ASSET_NAME[kind].test(name)) throw new Error(`产物名不符合约定（${kind}）：${name}`);
}

/** 为静态文本构建产物并发产出 .br 和 .gz 伴生文件（仅小于原文件且 >= 1KB 时写入）。 */
async function precompressAsset(fileName) {
  if (!PRECOMPRESS_TARGET.test(fileName)) return [];
  const raw = await fsp.readFile(path.join(outDir, fileName));
  if (raw.length < PRECOMPRESS_MIN_BYTES) return [];
  const [brBuf, gzBuf] = await Promise.all([
    compressBrotli(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    }),
    compressGzip(raw, { level: 6 }),
  ]);
  const generated = [];
  if (brBuf.length < raw.length) {
    const brName = `${fileName}.br`;
    await fsp.writeFile(path.join(outDir, brName), brBuf);
    generated.push(brName);
  }
  if (gzBuf.length < raw.length) {
    const gzName = `${fileName}.gz`;
    await fsp.writeFile(path.join(outDir, gzName), gzBuf);
    generated.push(gzName);
  }
  return generated;
}

/**
 * 当前进程发布过的产物名。watch 下 js / css 两个上下文各自发布自己那一侧，
 * 另一侧的名字从这里（或磁盘上的清单）继承 —— 它对应的哈希文件一直在 dist 里，没被删。
 */
const published = { js: '', css: '', chunks: [], compressed: [] };

/** 读磁盘上现有的清单（缺失/写坏都当没有），只用来接续另一侧的产物名。 */
async function previousManifest() {
  const previous = await readDistManifest(webRoot);
  if (!previous) return { js: '', css: '', chunks: [], compressed: [] };
  return {
    js: previous.js,
    css: previous.css,
    chunks: previous.chunks,
    compressed: previous.compressed || [],
  };
}

async function writeMergedManifest({ js, css, chunks, compressed, builtAt }) {
  assertName('js', js);
  assertName('css', css);
  const normalizedChunks = Array.isArray(chunks) ? chunks : [];
  const normalizedCompressed = Array.isArray(compressed) ? [...compressed].sort() : [];
  const manifest = {
    js,
    css,
    // 动态 import 切出来的分块（含按需分块与 .map）。没有就是空数组。
    chunks: normalizedChunks,
    // 与 js / css / 非 .map 分块伴生的 .br/.gz 预压缩产物，供网关零 CPU 协商直吐
    compressed: normalizedCompressed,
    builtAt: builtAt.toISOString(),
    hash: hash8(`${js}:${css}:${normalizedChunks.join(',')}:${normalizedCompressed.join(',')}`),
  };
  await fsp.writeFile(path.join(outDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/**
 * 记下这次构建到底产了哪些文件（以 esbuild 的 metafile 为准）。
 * 不能用「扫 outdir」的写法：上一版的分块还在目录里，会被当成本次产物保留下来，
 * 跨构建越积越多（实测积到 2.5MB 且全进了清单）。
 */
let lastOutputs = [];

function recordBuildOutputs(result) {
  const outputs = result?.metafile?.outputs;
  if (!outputs) return;
  lastOutputs = Object.keys(outputs).map((abs) => path.basename(abs));
}

function outputsPlugin() {
  return {
    name: 'capture-outputs',
    setup(buildApi) {
      buildApi.onEnd((result) => {
        if (result?.errors?.length) return;
        recordBuildOutputs(result);
      });
    },
  };
}

const KATEX_STYLE_MODULE = path.normalize(path.join(webRoot, 'katex-style-text.js')).toLowerCase();

/**
 * 构建期把 node_modules/katex/dist/katex.min.css（裁剪 .woff/.ttf 仅留内联 base64 的 .woff2）
 * 注入 web/katex-style-text.js，使整个 KaTeX 运行时 + 字体只落在按需 chunk 内，不向 web/dist 散落字体文件。
 */
function katexStylePlugin() {
  return {
    name: 'katex-inline-styles',
    setup(buildApi) {
      buildApi.onLoad({ filter: /katex-style-text\.js$/ }, async (args) => {
        if (path.normalize(args.path).toLowerCase() !== KATEX_STYLE_MODULE) return undefined;
        const katexDist = path.join(repoRoot, 'node_modules', 'katex', 'dist');
        const cssPath = path.join(katexDist, 'katex.min.css');
        const fontsDir = path.join(katexDist, 'fonts');
        const rawCss = await fsp.readFile(cssPath, 'utf8');
        const woff2OnlyCss = rawCss.replace(
          /,?\s*url\(fonts\/[^)]+\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g,
          '',
        );
        const fontCache = new Map();
        const matches = [...woff2OnlyCss.matchAll(/url\(fonts\/([^)]+\.woff2)\)/g)];
        for (const m of matches) {
          const fileName = m[1];
          if (fontCache.has(fileName)) continue;
          const fontBuf = await fsp.readFile(path.join(fontsDir, fileName)).catch(() => null);
          if (!fontBuf) {
            throw new Error(`[build-web] KaTeX 缺少字体文件：${path.join(fontsDir, fileName)}`);
          }
          fontCache.set(fileName, `url(data:font/woff2;base64,${fontBuf.toString('base64')})`);
        }
        const inlinedCss = woff2OnlyCss.replace(
          /url\(fonts\/([^)]+\.woff2)\)/g,
          (_, fileName) => fontCache.get(fileName),
        );
        if (/url\(fonts\//i.test(inlinedCss)) {
          throw new Error('[build-web] katex.min.css 中仍有未内联的 url(fonts/...) 引用');
        }
        return {
          contents: `export const KATEX_CSS_TEXT = ${JSON.stringify(inlinedCss)};\n`,
          loader: 'js',
        };
      });
    },
  };
}

/**
 * esbuild 切出来的分块：除入口与样式之外，本次构建真正产出的 js / map。
 * 名字已经带内容哈希，不再改名——改一次就要连带改写入口里的引用，得不偿失。
 */
async function collectChunks() {
  const names = new Set();
  for (const entry of lastOutputs) {
    if (!entry.endsWith('.js') && !entry.endsWith('.js.map')) continue;
    if (entry === TMP_JS || entry === TMP_MAP) continue;
    // 入口已经发布成哈希名，不是分块。
    if (/^app\.[0-9a-f]{8}\.js(\.map)?$/.test(entry)) continue;
    names.add(entry);
  }
  return Array.from(names).sort();
}

const delay = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms).unref?.();
});

/** 锁文件的年龄（看 mtime：活着的构建每 10 秒心跳刷新一次）。 */
async function lockAgeMs(lockPath) {
  try {
    const stat = await fsp.stat(lockPath);
    return Date.now() - stat.mtimeMs;
  } catch {
    return null;
  }
}

/**
 * 拿构建锁：`build.lock` 用 wx 创建（内容写 pid/时间，方便人工判断是谁占着）。
 * 拿到锁的进程每 10 秒刷一次 mtime；超过 LOCK_STALE_MS 没刷新就判定为残留
 * （进程崩了 / 被 kill），直接抢占 —— 不能因为一个死锁就把开发者永久挡在门外。
 * @returns {Promise<() => Promise<void>>} 释放函数
 */
async function acquireBuildLock() {
  const lockPath = path.join(outDir, LOCK_NAME);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let handle = null;
    try {
      handle = await fsp.open(lockPath, 'wx');
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    if (handle) {
      try {
        await handle.writeFile(`${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, 'utf8');
      } finally {
        await handle.close();
      }
      const heartbeat = setInterval(() => {
        const now = new Date();
        fsp.utimes(lockPath, now, now).catch(() => {});
      }, LOCK_HEARTBEAT_MS);
      heartbeat.unref?.();
      return async () => {
        clearInterval(heartbeat);
        await fsp.rm(lockPath, { force: true }).catch(() => {});
      };
    }

    const age = await lockAgeMs(lockPath);
    if (age !== null && age > LOCK_STALE_MS) {
      // 残留锁：上一个构建崩了。删掉重试（force 会把“已被别人删了”当成功）。
      await fsp.rm(lockPath, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `web/dist/build.lock 被另一个构建进程占着超过 ${Math.round(LOCK_WAIT_MS / 1000)} 秒`
        + '（锁文件里写了 pid）；确认没有构建在跑后删掉它',
      );
    }
    await delay(100);
  }
}

/** 拿着锁跑一段构建/发布。锁必须释放，否则后面的构建要等到它变陈旧。 */
async function withBuildLock(task) {
  await fsp.mkdir(outDir, { recursive: true });
  const release = await acquireBuildLock();
  try {
    return await task();
  } finally {
    await release();
  }
}

/**
 * 只留清单点名的那一套：固定名的旧产物、上一版的哈希文件都清掉，不留垃圾。
 * `since` 是本次构建开始的时间：那之后出现的文件一律不动 —— 万一锁没拿到、
 * 有另一个构建进程正在发布，也不能把它刚发出来的产物删掉（那会让它的清单 404）。
 */
async function pruneOutDir(manifest, since = 0) {
  const keep = new Set([
    MANIFEST_NAME,
    LOCK_NAME,
    manifest.js,
    `${manifest.js}.map`,
    manifest.css,
    ...manifest.chunks,
    ...(manifest.compressed || []),
  ]);
  for (const entry of await fsp.readdir(outDir)) {
    if (keep.has(entry)) continue;
    const full = path.join(outDir, entry);
    let stat = null;
    try {
      stat = await fsp.stat(full);
    } catch {
      continue;
    }
    if (since > 0 && stat.mtimeMs >= since) continue;
    await fsp.rm(full, { recursive: true, force: true });
  }
}

function compressedBaseName(compressedName) {
  return compressedName.replace(/\.(br|gz)$/, '');
}

/**
 * 发布一侧产物（js 或 css）并把清单落成完整的一套。
 * watch 下两个 esbuild 上下文各自触发一次，谁先完成都能立刻生效：
 * 自己这一侧重新发布，另一侧沿用清单里已有的哈希名（磁盘上那份文件本来就没被删）。
 * 另一侧从来没见过（全新 dist）时先不写清单，等它发布时一起落地。
 *
 * @param {'js'|'css'} side
 * @param {{ builtAt?: Date, since?: number }} [options]
 * @returns {Promise<{ manifest: object|null, sizes: Record<string, number> }>}
 */
async function publishSide(side, { builtAt = new Date(), since = 0 } = {}) {
  const previous = await previousManifest();
  const state = {
    js: published.js || previous.js,
    css: published.css || previous.css,
    chunks: published.chunks.length > 0 ? published.chunks : previous.chunks,
    compressed: published.compressed.length > 0 ? published.compressed : previous.compressed,
  };

  const sizes = {};
  if (side === 'js') {
    const script = await publishScript();
    state.js = script.name;
    state.chunks = await collectChunks();
    sizes[script.name] = script.bytes;
    const jsTargets = [state.js, ...state.chunks.filter((n) => !n.endsWith('.map'))];
    const freshJsCompressed = (await Promise.all(jsTargets.map((n) => precompressAsset(n)))).flat();
    const keptCssCompressed = state.css
      ? state.compressed.filter((n) => compressedBaseName(n) === state.css)
      : [];
    state.compressed = Array.from(new Set([...keptCssCompressed, ...freshJsCompressed])).sort();
  } else {
    const styles = await publishStyles();
    state.css = styles.name;
    sizes[styles.name] = styles.bytes;
    const freshCssCompressed = await precompressAsset(state.css);
    const jsBaseSet = new Set([state.js, ...state.chunks.filter((n) => !n.endsWith('.map'))].filter(Boolean));
    const keptJsCompressed = state.compressed.filter((n) => jsBaseSet.has(compressedBaseName(n)));
    state.compressed = Array.from(new Set([...keptJsCompressed, ...freshCssCompressed])).sort();
  }
  published.js = state.js;
  published.css = state.css;
  published.chunks = state.chunks;
  published.compressed = state.compressed;

  if (!state.js || !state.css) return { manifest: null, sizes };

  const manifest = await writeMergedManifest({
    js: state.js,
    css: state.css,
    chunks: state.chunks,
    compressed: state.compressed,
    builtAt,
  });
  await pruneOutDir(manifest, since);
  return { manifest, sizes };
}

/** watch 模式下两个 esbuild 上下文各自触发；串起来跑，避免同一个进程里两个发布交叠。 */
let finalizeChain = Promise.resolve();
function scheduleFinalize(side) {
  const builtAt = new Date();
  finalizeChain = finalizeChain
    .then(() => withBuildLock(() => publishSide(side, { builtAt, since: builtAt.getTime() })))
    .catch((err) => console.error('[build-web] 产物清单更新失败：', err?.message || err));
  return finalizeChain;
}

export async function buildOnce({ silent = false } = {}) {
  const builtAt = new Date();
  const started = Date.now();

  // 锁包住“构建 + 发布 + 清理”整段：两个进程同时进来时，后到的那个看到的只会是一整套新产物。
  const { manifest, sizes } = await withBuildLock(async () => {
    await build(jsOptions());
    await build(cssOptions());
    // 各侧只发布自己的产物，再合并成一份清单；单次构建两侧都在，最终一定是一套完整的清单。
    const jsPart = await publishSide('js', { builtAt, since: started });
    const cssPart = await publishSide('css', { builtAt, since: started });
    const merged = cssPart.manifest || jsPart.manifest;
    if (!merged) throw new Error('构建结束但没有写出 web/dist/manifest.json');
    return { manifest: merged, sizes: { ...jsPart.sizes, ...cssPart.sizes } };
  });

  const ms = Date.now() - started;
  if (!silent) {
    const parts = Object.entries(sizes).map(([name, bytes]) => `${name} ${(bytes / 1024).toFixed(0)}KB`);
    console.log(`[build-web] ${parts.join('  ')}  (${ms}ms)`);
  }
  return { ms, sizes, manifest };
}

export async function watch() {
  await fsp.mkdir(outDir, { recursive: true });
  const jsCtx = await context(jsOptions({ watch: true }));
  await jsCtx.watch();
  const cssCtx = await context(cssOptions({ watch: true }));
  await cssCtx.watch();
  console.log('[build-web] watching web/ …');
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--watch')) {
    await watch();
  } else {
    try {
      await buildOnce({ silent: args.has('--silent') });
    } catch (err) {
      console.error('[build-web] 打包失败：', err?.message || err);
      process.exit(1);
    }
  }
}
