/* 临时布局探针契约：仅带 ?debug=1 时显示，并报告当前执行脚本与真实布局读数。 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const probeBuild = 'layout-probe-20261102-a';

// 测试目标网关。默认打生产 :24000；阶段验收要测候选版本时用 HANA_TEST_GATEWAY_URL 指到
// 非生产端口（例如 :24099），否则会拿正在跑的生产网关当被测对象，得到一个「绿但没测到新东西」的结果。
const GATEWAY_URL = (process.env.HANA_TEST_GATEWAY_URL || 'http://127.0.0.1:24000').replace(/\/+$/, '');

// 这条是集成测试：它要访问**本机正在跑的真实网关**（默认 127.0.0.1:24000），
// 再用浏览器 CDP 读布局读数。CI 上没有网关，也没必要为它起一个。
async function shouldSkip() {
  if (process.env.HANA_SKIP_BROWSER_TESTS === '1') return '设置 HANA_SKIP_BROWSER_TESTS=1';
  if (!existsSync(edgePath)) return `找不到 Edge：${edgePath}`;
  try {
    const res = await fetch(`${GATEWAY_URL}/`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return `网关 ${GATEWAY_URL} 返回 ${res.status}`;
    return null;
  } catch {
    return `网关没在跑（${GATEWAY_URL}）`;
  }
}

const skipReason = await shouldSkip();
if (skipReason) {
  console.log(`SKIP  需要本机网关 + 真实浏览器：${skipReason}`);
  process.exit(0);
}

// 等 Edge 真正把 CDP 端口开起来。固定 sleep 在冷启动或机器忙时不够用，
// 会让测试以 ECONNREFUSED 失败，所以改成轮询直到 /json/list 返回可用目标。
async function waitForCdpPage(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
      const page = pages.find((item) => item.type === 'page' && item.webSocketDebuggerUrl) || pages[0];
      if (page?.webSocketDebuggerUrl) return page;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Edge CDP 端口 ${port} 在 ${timeoutMs}ms 内未就绪${lastError ? `：${lastError.message}` : ''}`);
}

async function main() {
  // 不给 --user-data-dir 时 Edge 会在系统 TEMP 里自建 HeadlessEdge<随机数> 且不清理。
  const profile = await mkdtemp(join(tmpdir(), 'hana-edge-diagnostic-'));
  const browser = spawn(edgePath, [
    '--headless=new',
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=9226',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ]);

  try {
    const page = await waitForCdpPage(9226);
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve) => { ws.onopen = resolve; });

    let id = 1;
    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const currentId = id++;
        const listener = (event) => {
          const data = JSON.parse(event.data);
          if (data.id !== currentId) return;
          ws.removeEventListener('message', listener);
          if (data.error) reject(data.error);
          else resolve(data.result);
        };
        ws.addEventListener('message', listener);
        ws.send(JSON.stringify({ id: currentId, method, params }));
      });
    }

    await send('Page.enable');
    async function navigate(url) {
      await send('Page.navigate', { url });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const response = await send('Runtime.evaluate', {
        expression: `(() => {
          const panel = document.getElementById('layoutDebugProbe');
          return {
            panelText: panel?.textContent || '',
            probe: window.__hanaLayoutProbe || null,
          };
        })()`,
        returnByValue: true,
      });
      return response.result.value;
    }

    const ordinary = await navigate(`${GATEWAY_URL}/`);
    assert.equal(ordinary.panelText, '', '布局诊断面板不得在普通页面出现');
    assert.equal(ordinary.probe, null, '普通页面不得暴露诊断对象');

    await navigate(`${GATEWAY_URL}/?debug=1`);
    await send('Runtime.evaluate', {
      expression: `(() => {
        for (const id of ['view-login', 'view-list', 'view-chat']) {
          const view = document.getElementById(id);
          if (view) view.hidden = id !== 'view-chat';
        }
      })()`,
      returnByValue: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const debug = await send('Runtime.evaluate', {
      expression: `(() => ({
        panelText: document.getElementById('layoutDebugProbe')?.textContent || '',
        probe: window.__hanaLayoutProbe || null,
      }))()`,
      returnByValue: true,
    }).then((response) => response.result.value);
    assert.ok(debug.panelText.includes(probeBuild), '面板必须显示本次探针构建标记');
    assert.ok(debug.probe, 'debug 参数下必须导出当前几何读数');
    // 打包后入口是 /dist/app.<hash>.js，未打包是 /app.js，两种都算对。
  assert.match(debug.probe.moduleUrl, /\/app(\.[0-9a-f]{8})?\.js$/, '必须报告实际执行的 app 入口 URL');
    assert.ok(Number.isFinite(debug.probe.innerHeight), '必须报告 window.innerHeight');
    assert.ok(Number.isFinite(debug.probe.documentClientHeight), '必须报告 documentElement.clientHeight');
    assert.ok(debug.probe.visualViewport, '必须报告 VisualViewport 高度与偏移');
    assert.ok(debug.probe.viewChatRect && debug.probe.btnAttachRect, '必须报告聊天视图和附件按钮矩形');
    assert.ok(debug.probe.btnAttachRect.height > 0, '聊天视图显示后附件按钮矩形必须非零');
    assert.ok(debug.panelText.includes('VisualViewport') && debug.panelText.includes('btnAttach'), '面板文字必须包含可人工读取的视口和按钮数据');

    ws.close();
    console.log('PASS  普通页面不注入布局诊断面板或全局读数');
    console.log('PASS  ?debug=1 显示构建标记、脚本 URL 与布局几何读数');
    console.log('\nALL PASS');
  } finally {
    browser.kill();
    await new Promise((resolveExit) => {
      if (browser.exitCode !== null) return resolveExit();
      const timer = setTimeout(resolveExit, 3000);
      browser.once('exit', () => { clearTimeout(timer); resolveExit(); });
    });
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
