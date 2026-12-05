/* tests/ux_gw_files.test.mjs — gw-files 真机实测修复专项回归测试
 *
 * 覆盖：
 *   1. /gw/file/ 支持 active 挂载工作区中的 .html/.css/.js/.py 等文本/前端产物，
 *      强制 attachment + sandbox CSP + nosniff + no-store + referrer-policy，
 *      同时守住 .. 穿越、软链接越界、未认证、禁用挂载与危险扩展名 403 边界；
 *   2. web/file-source.js + web/file-urls.js 在手机端隐去 nativeRootPath 时通过
 *      可用挂载 label、session cwd 与 Agent desk 路径映射出白名单 workspace content 下载地址；
 *   3. web/file-card.js + web/file-preview.js 支持无 ext 网页文件元信息展示与 404 → /gw/file 回退预览；
 *   4. web/workspace-view.js + web/workspace.css 修复安全区顶/底遮挡、友好助手名（禁止暴露 Agent: id）、
 *      浅深色预览弹窗色阶统一、以及顶栏 复制 / 下载 / 自动换行切换 快捷操作。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  matchAgentDeskPath,
  matchWorkspaceRootsByLabel,
  isHanaStoragePath,
} from '../web/file-source.js';
import { b64url as webB64url, createSessionFileUrls } from '../web/file-urls.js';
import { fileCardsOf, fileMetaText, renderFileCard } from '../web/file-card.js';
import { openFilePreview, closeFilePreview, previewKind } from '../web/file-preview.js';
import { createWorkspaceView } from '../web/workspace-view.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY = path.resolve(__dirname, '..', 'gateway', 'server.mjs');
const COOKIE = 'hana_session=valid';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function request(port, rawPath, { method = 'GET', cookie, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { connection: 'close' };
    if (cookie) headers.cookie = cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`request timeout: ${rawPath}`)));
    req.on('error', reject);
    req.end();
  });
}

function waitTcp(port, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) reject(new Error(`gateway not ready on port ${port}`));
        else setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function fileRoute(p) {
  return `/gw/file/${webB64url(p)}`;
}

/* ------------------------------------------------------------------ */
/* 轻量 DOM 测试替身                                                   */
/* ------------------------------------------------------------------ */

function createDomEnv() {
  const listenersByDoc = new Map();

  function matchesSelector(el, selector) {
    if (!selector) return false;
    if (selector.startsWith('.')) {
      const classes = selector.slice(1).split('.').filter(Boolean);
      return classes.every((c) => el.classList.contains(c));
    }
    return el.tagName.toLowerCase() === selector.toLowerCase();
  }

  function makeEl(tag, cls = '') {
    const listeners = new Map();
    const children = [];
    const classSet = new Set(cls ? String(cls).split(/\s+/).filter(Boolean) : []);
    let innerHtmlValue = '';
    let textValue = '';

    const el = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      hidden: false,
      disabled: false,
      scrollTop: 0,
      value: '',
      title: '',
      type: '',
      src: '',
      href: '',
      alt: '',
      dataset: {},
      style: {},
      attributes: new Map(),
      children,
      parentNode: null,
      get className() {
        return Array.from(classSet).join(' ');
      },
      set className(val) {
        classSet.clear();
        if (val) String(val).split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
      },
      classList: {
        add: (...names) => names.forEach((n) => n && classSet.add(n)),
        remove: (...names) => names.forEach((n) => classSet.delete(n)),
        contains: (n) => classSet.has(n),
      },
      get textContent() {
        return textValue;
      },
      set textContent(val) {
        textValue = val == null ? '' : String(val);
        innerHtmlValue = '';
        children.length = 0;
      },
      get innerHTML() {
        return innerHtmlValue;
      },
      set innerHTML(val) {
        innerHtmlValue = val == null ? '' : String(val);
        children.length = 0;
        textValue = '';
        if (innerHtmlValue.includes('file-preview-backdrop')) {
          const backdrop = makeEl('div', 'file-preview-backdrop');
          const sheet = makeEl('div', 'file-preview-sheet');
          const head = makeEl('div', 'file-preview-head');
          const titleWrap = makeEl('div', 'file-preview-title-wrap');
          const title = makeEl('span', 'file-preview-title');
          const sub = makeEl('span', 'file-preview-sub');
          const close = makeEl('button', 'file-preview-close');
          const body = makeEl('div', 'file-preview-body');
          titleWrap.appendChild(title);
          titleWrap.appendChild(sub);
          head.appendChild(titleWrap);
          head.appendChild(close);
          sheet.appendChild(head);
          sheet.appendChild(body);
          el.appendChild(backdrop);
          el.appendChild(sheet);
        }
      },
      appendChild(child) {
        child.parentNode = this;
        children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) {
          children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      remove() {
        this.parentNode?.removeChild(this);
      },
      setAttribute(name, value) {
        const str = String(value);
        this.attributes.set(name, str);
        if (name === 'href') this.href = str;
        if (name === 'src') this.src = str;
      },
      getAttribute(name) {
        return this.attributes.has(name) ? this.attributes.get(name) : null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        const evt = {
          type: ev?.type || '',
          target: ev?.target || this,
          stopPropagation() {},
          preventDefault() {},
        };
        for (const fn of listeners.get(evt.type) || []) fn(evt);
        return true;
      },
      click() {
        this.dispatchEvent({ type: 'click', target: this });
      },
      focus() {},
      blur() {},
      contains(node) {
        if (node === this) return true;
        return children.some((c) => c.contains(node));
      },
      querySelector(selector) {
        for (const child of children) {
          if (matchesSelector(child, selector)) return child;
          const nested = child.querySelector(selector);
          if (nested) return nested;
        }
        return null;
      },
      querySelectorAll(selector) {
        const out = [];
        for (const child of children) {
          if (matchesSelector(child, selector)) out.push(child);
          out.push(...child.querySelectorAll(selector));
        }
        return out;
      },
    };
    return el;
  }

  const body = makeEl('body');
  const document = {
    body,
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    addEventListener(type, fn) {
      if (!listenersByDoc.has(type)) listenersByDoc.set(type, []);
      listenersByDoc.get(type).push(fn);
    },
  };
  return { document };
}

function withDomEnv(fn) {
  const { document } = createDomEnv();
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  globalThis.document = document;
  return Promise.resolve()
    .then(() => fn({ document }))
    .finally(() => {
      closeFilePreview();
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = prevFetch;
    });
}

/* ------------------------------------------------------------------ */
/* 1. 网关 /gw/file：active 挂载内 HTML/代码产物 + 严格安全头/边界      */
/* ------------------------------------------------------------------ */

test('gateway /gw/file: serves HTML/CSS/JS/PY inside active mount with sandboxed attachment headers while holding all security boundaries', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-ux-gw-files-'));
  const hanaHome = path.join(tmpRoot, 'hana-home');
  const mediaRoot = path.join(tmpRoot, 'MediaLib');
  const disabledRoot = path.join(tmpRoot, 'disabled-dir');
  const outsideRoot = path.join(tmpRoot, 'outside');

  await Promise.all([
    fsp.mkdir(path.join(hanaHome, 'session-files'), { recursive: true }),
    fsp.mkdir(path.join(hanaHome, 'uploads'), { recursive: true }),
    fsp.mkdir(path.join(hanaHome, 'attachments'), { recursive: true }),
    fsp.mkdir(mediaRoot, { recursive: true }),
    fsp.mkdir(disabledRoot, { recursive: true }),
    fsp.mkdir(outsideRoot, { recursive: true }),
  ]);

  const htmlPath = path.join(mediaRoot, '鹈鹕骑自行车.html');
  const htmlBytes = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>', 'utf8');
  const cssPath = path.join(mediaRoot, 'theme.css');
  const cssBytes = Buffer.from('body { color: #24201d; }', 'utf8');
  const pyPath = path.join(mediaRoot, 'demo.py');
  const pyBytes = Buffer.from('print("ok")\n', 'utf8');
  const exePath = path.join(mediaRoot, 'bad.exe');
  const disabledHtml = path.join(disabledRoot, 'hidden.html');
  const outsideHtml = path.join(outsideRoot, 'secret.html');
  const escapeLink = path.join(mediaRoot, 'escape-link');

  await Promise.all([
    fsp.writeFile(htmlPath, htmlBytes),
    fsp.writeFile(cssPath, cssBytes),
    fsp.writeFile(pyPath, pyBytes),
    fsp.writeFile(exePath, Buffer.from('MZ')),
    fsp.writeFile(disabledHtml, Buffer.from('<p>disabled</p>')),
    fsp.writeFile(outsideHtml, Buffer.from('<p>secret</p>')),
  ]);
  await fsp.symlink(outsideRoot, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');

  await fsp.writeFile(
    path.join(hanaHome, 'studio-mounts.json'),
    JSON.stringify({
      mounts: [
        { mountId: 'mount_media', label: 'MediaLib', provider: 'local_fs', status: 'active', rootLocator: { path: mediaRoot } },
        { mountId: 'mount_off', label: 'Disabled', provider: 'local_fs', status: 'disabled', rootLocator: { path: disabledRoot } },
      ],
    }),
    'utf8',
  );

  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/web-auth/session') {
      const authed = String(req.headers.cookie || '').includes(COOKIE);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ authenticated: authed, principal: authed ? { kind: 'local_user' } : null }));
    }
    if (url.pathname === '/api/studio/workspaces') {
      res.writeHead(200, { 'content-type': 'application/json' });
      // 模拟远程手机态响应：不含 nativeRootPath
      return res.end(JSON.stringify({ ok: true, workspaces: [{ mountId: 'mount_media', label: 'MediaLib', rootAvailable: true }] }));
    }
    res.writeHead(404).end('not found');
  });

  const upstreamPort = await listen(upstream);
  const gwPort = await freePort();
  const gateway = spawn(process.execPath, [GATEWAY], {
    env: {
      ...process.env,
      HANA_GATEWAY_LOG: 'off',
      HANA_HOME: hanaHome,
      HANA_UPSTREAM_HOST: '127.0.0.1',
      HANA_UPSTREAM_PORT: String(upstreamPort),
      HANA_GW_HOST: '127.0.0.1',
      HANA_GW_PORT: String(gwPort),
      HANA_GW_AUTH_MODE: 'upstream',
      HANA_GW_LOG_WS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitTcp(gwPort);

    // 1. HTML in active mount -> 200 with sandbox + attachment + nosniff + utf-8 filename*
    const htmlRes = await request(gwPort, fileRoute(htmlPath), { cookie: COOKIE });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(htmlRes.headers['cache-control'], 'no-store');
    assert.equal(htmlRes.headers['referrer-policy'], 'no-referrer');
    assert.equal(htmlRes.headers['content-security-policy'], "sandbox; default-src 'none'; frame-ancestors 'none'");
    assert.ok(String(htmlRes.headers['content-disposition']).startsWith('attachment;'));
    assert.ok(String(htmlRes.headers['content-disposition']).includes(encodeURIComponent('鹈鹕骑自行车.html')));
    assert.ok(htmlRes.body.equals(htmlBytes));

    // 2. CSS and PY inside active mount -> 200 with attachment + sandbox CSP
    const cssRes = await request(gwPort, fileRoute(cssPath), { cookie: COOKIE });
    assert.equal(cssRes.status, 200);
    assert.equal(cssRes.headers['content-type'], 'text/css; charset=utf-8');
    assert.ok(String(cssRes.headers['content-disposition']).startsWith('attachment;'));
    assert.equal(cssRes.headers['content-security-policy'], "sandbox; default-src 'none'; frame-ancestors 'none'");
    assert.ok(cssRes.body.equals(cssBytes));

    const pyRes = await request(gwPort, fileRoute(pyPath), { cookie: COOKIE });
    assert.equal(pyRes.status, 200);
    assert.equal(pyRes.headers['content-type'], 'text/plain; charset=utf-8');
    assert.ok(String(pyRes.headers['content-disposition']).startsWith('attachment;'));
    assert.ok(pyRes.body.equals(pyBytes));

    // 3. Security boundaries stay 403 / 401 / 400
    assert.equal((await request(gwPort, fileRoute(htmlPath))).status, 401);
    assert.equal((await request(gwPort, fileRoute(disabledHtml), { cookie: COOKIE })).status, 403);
    assert.equal((await request(gwPort, fileRoute(outsideHtml), { cookie: COOKIE })).status, 403);
    assert.equal((await request(gwPort, fileRoute(path.join(mediaRoot, '..', 'outside', 'secret.html')), { cookie: COOKIE })).status, 403);
    assert.equal((await request(gwPort, fileRoute(path.join(escapeLink, 'secret.html')), { cookie: COOKIE })).status, 403);
    assert.equal((await request(gwPort, fileRoute(exePath), { cookie: COOKIE })).status, 403);
    assert.equal((await request(gwPort, fileRoute('\0bad'), { cookie: COOKIE })).status, 400);
  } finally {
    if (gateway.exitCode === null) {
      gateway.kill();
      await new Promise((resolve) => gateway.once('exit', resolve));
    }
    await new Promise((resolve) => upstream.close(resolve));
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 2. file-source + file-urls：手机态工作区挂载映射                     */
/* ------------------------------------------------------------------ */

test('file-urls & file-source: resolves redacted mounted root for Code/Chat sessions and avoids HANA storage false matches', async () => {
  const urls = createSessionFileUrls({
    service: {
      listRoots: async () => ({
        workspaces: [
          { mountId: 'mount_off', label: 'MediaLib', rootAvailable: false },
          { mountId: 'mount_code', label: 'hana-mobile', rootAvailable: true },
          { mountId: 'mount_media', label: 'MediaLib', rootAvailable: true },
        ],
      }),
    },
    getSession: () => ({
      agentId: 'hanako',
      workspaceMountId: 'mount_code',
      workspaceLabel: 'hana-mobile',
      cwd: 'C:\\Users\\TestUser\\Desktop\\WorkSpace\\hana-mobile',
    }),
    getPrincipal: () => ({ id: 'u1' }),
  });

  // File created in another active mount (MediaLib) while session cwd is hana-mobile
  const mediaRes = await urls.forFile({
    fileId: 'sf_pelican',
    filePath: 'C:\\Users\\TestUser\\Desktop\\WorkSpace\\MediaLib\\鹈鹕骑自行车.html',
    label: '鹈鹕骑自行车.html',
  });
  const expectedMediaUrl = '/api/mobile/workspace/content?mountId=mount_media&agentId=hanako&name=%E9%B9%88%E9%B9%95%E9%AA%91%E8%87%AA%E8%A1%8C%E8%BD%A6.html';
  assert.equal(mediaRes.downloadUrl, expectedMediaUrl);
  assert.equal(mediaRes.readUrl, expectedMediaUrl);

  // File inside Agent default desk (.hanako/agents/hanako/desk/sub/note.html)
  const deskRes = await urls.forFile({
    fileId: 'sf_desk',
    filePath: 'C:\\Users\\TestUser\\.hanako\\agents\\hanako\\desk\\sub\\note.html',
  });
  assert.equal(deskRes.downloadUrl, '/api/mobile/workspace/content?mountId=default&agentId=hanako&subdir=sub&name=note.html');
  assert.deepEqual(matchAgentDeskPath('/tmp/.hanako/agents/coder/desk/a.html'), {
    mountId: 'default',
    agentId: 'coder',
    subdir: '',
    name: 'a.html',
  });

  // Internal .hanako/uploads path must NOT match a workspace named "uploads"
  assert.equal(isHanaStoragePath('C:\\Users\\TestUser\\.hanako\\uploads\\uploads.html'), true);
  assert.equal(
    matchWorkspaceRootsByLabel('C:\\Users\\TestUser\\.hanako\\uploads\\a.html', [{ mountId: 'm1', label: 'uploads' }]),
    null,
  );

  // Ambiguous equal-depth mounts do not guess wrong mount
  assert.equal(
    matchWorkspaceRootsByLabel('C:\\Work\\Same\\doc.html', [
      { mountId: 'm1', label: 'Same' },
      { mountId: 'm2', label: 'Same' },
    ]),
    null,
  );
});

/* ------------------------------------------------------------------ */
/* 3. file-card + file-preview：HTML 元信息识别与 404 → /gw/file 回退   */
/* ------------------------------------------------------------------ */

test('file-card & file-preview: labels .html cards cleanly and falls back to /gw/file when workspace content returns 404', async () => {
  await withDomEnv(async ({ document }) => {
    const file = {
      fileId: 'sf_pelican',
      filePath: 'C:\\Users\\TestUser\\Desktop\\WorkSpace\\MediaLib\\鹈鹕骑自行车.html',
      label: '鹈鹕骑自行车.html',
      size: 2048,
    };
    assert.equal(fileCardsOf({ details: { files: [file] } }).length, 1);
    assert.equal(fileMetaText(file), '网页 · HTML · 2 KB');
    assert.equal(previewKind('html'), 'text');

    const card = renderFileCard(file, { href: '/api/mobile/workspace/content?mountId=m1&name=a.html' });
    assert.equal(card.querySelector('.file-card-icon').textContent, 'HTML');

    const seenUrls = [];
    globalThis.fetch = async (url) => {
      seenUrls.push(String(url));
      if (String(url).startsWith('/api/mobile/workspace/content')) {
        return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => '32' },
        text: async () => '<h1>Pelican</h1><script>x()</script>',
      };
    };

    await openFilePreview({
      file,
      readUrl: '/api/mobile/workspace/content?mountId=m1&name=%E9%B9%88%E9%B9%95.html',
      downloadUrl: '/api/mobile/workspace/content?mountId=m1&name=%E9%B9%88%E9%B9%95.html',
    });

    assert.equal(seenUrls.length, 2);
    assert.ok(seenUrls[0].startsWith('/api/mobile/workspace/content'));
    assert.equal(seenUrls[1], `/gw/file/${webB64url(file.filePath)}`);
    const pre = document.body.querySelector('.file-preview-text');
    assert.ok(pre);
    assert.equal(pre.textContent, '<h1>Pelican</h1><script>x()</script>');
    assert.equal(pre.innerHTML, '');
  });
});

/* ------------------------------------------------------------------ */
/* 4. workspace-view & workspace.css：安全区/助手名/预览快捷操作        */
/* ------------------------------------------------------------------ */

test('workspace-view: resolves friendly agentName cleanly without leaking Agent: id, and supports copy/download/nowrap header actions', async () => {
  await withDomEnv(async ({ document }) => {
    const copiedTexts = [];
    const downloadedHrefs = [];
    const service = {
      listFiles: async () => ({ files: [{ name: 'index.html', isDir: false, size: 120 }, { name: 'archive.zip', isDir: false, size: 99 }] }),
      readTextPreview: async (_ctx, { name }) => ({
        text: name === 'index.html' ? '<html>\n  <body>very-long-line</body>\n</html>' : '',
        truncated: false,
      }),
      downloadUrl: (ctx, { name }) => `/api/mobile/workspace/content?mountId=${ctx.mountId}&name=${encodeURIComponent(name)}`,
    };

    const view = createWorkspaceView({
      service,
      document,
      toast: () => {},
      download: (href) => downloadedHrefs.push(href),
      getAgentName: (agentId) => (agentId === 'hanako' ? '小鲸鱼' : ''),
      copyText: async (text) => {
        copiedTexts.push(text);
        return true;
      },
    });

    await view.open({ mountId: 'default', agentId: 'hanako', label: 'Agent 默认工作区' });
    const subtitle = document.body.querySelector('.workspace-subtitle');
    assert.equal(subtitle.textContent, '助手：小鲸鱼');
    assert.equal(subtitle.hidden, false);
    assert.equal(subtitle.textContent.includes('Agent:'), false);

    // Fallback with unknown agentId hides subtitle instead of showing "Agent: unknown-id"
    await view.open({ mountId: 'default', agentId: 'unknown-id', label: 'Agent 默认工作区' });
    assert.equal(subtitle.textContent, '');
    assert.equal(subtitle.hidden, true);

    await view.open({ mountId: 'default', agentId: 'hanako', label: 'Agent 默认工作区', agentName: '显式小鲸鱼' });
    assert.equal(subtitle.textContent, '助手：显式小鲸鱼');

    // Open text/html preview: Copy, Download, Wrap toggle, Edit all visible
    await view.previewFile('index.html');
    const copyBtn = document.body.querySelector('.workspace-preview-copy-btn');
    const dlBtn = document.body.querySelector('.workspace-preview-download-btn');
    const wrapBtn = document.body.querySelector('.workspace-preview-wrap-btn');
    const editBtn = document.body.querySelector('.workspace-preview-edit-btn');
    assert.equal(copyBtn.hidden, false);
    assert.equal(dlBtn.hidden, false);
    assert.equal(wrapBtn.hidden, false);
    assert.equal(editBtn.hidden, false);

    // Toggle nowrap -> pre gets .is-nowrap & aria-pressed="true"
    assert.equal(wrapBtn.textContent, '不换行');
    assert.equal(document.body.querySelector('.workspace-preview-text').classList.contains('is-nowrap'), false);
    wrapBtn.click();
    assert.equal(wrapBtn.textContent, '自动换行');
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(document.body.querySelector('.workspace-preview-text').classList.contains('is-nowrap'), true);

    // Copy & Download work cleanly
    copyBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(copiedTexts, ['<html>\n  <body>very-long-line</body>\n</html>']);
    assert.equal(copyBtn.textContent, '已复制');

    dlBtn.click();
    assert.deepEqual(downloadedHrefs, ['/api/mobile/workspace/content?mountId=default&name=index.html']);

    // Unsupported preview hides text quick actions + header download
    await view.previewFile('archive.zip');
    assert.equal(copyBtn.hidden, true);
    assert.equal(wrapBtn.hidden, true);
    assert.equal(dlBtn.hidden, true);
    assert.equal(editBtn.hidden, true);
  });
});

test('workspace.css & workspace-view.js: unifies light/dark preview modal surfaces and covers bottom safe-area without hardcoded light close text', () => {
  const css = readFileSync(new URL('../web/workspace.css', import.meta.url), 'utf8');
  const viewJs = readFileSync(new URL('../web/workspace-view.js', import.meta.url), 'utf8');

  assert.equal(viewJs.includes("prevCloseBtn.style.color = '#FFFDF9'"), false);
  assert.match(css, /\.workspace-preview-modal\s*\{[^}]*inset:\s*0;[^}]*background:\s*var\(--bg,/);
  assert.match(css, /\.workspace-preview-head\s*\{[^}]*background:\s*var\(--surface-raised,[^}]*color:\s*var\(--text,/);
  assert.match(css, /\.workspace-preview-text\.is-nowrap\s*\{[^}]*white-space:\s*pre;[^}]*overflow-x:\s*auto;/);
  assert.match(css, /:root\[data-theme='dark'\]\s+\.workspace-preview-head\s*\{/);
  assert.match(css, /:root\[data-theme='dark'\]\s+\.workspace-preview-modal\s*\{/);
});
