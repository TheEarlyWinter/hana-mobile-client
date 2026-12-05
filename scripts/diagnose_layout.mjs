// 调试脚本：使用 Edge Headless 测量聊天页布局尺寸
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

// 等 Edge 真正把 CDP 端口开起来；固定 sleep 在冷启动时不够用。
async function waitForCdpPage(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
      const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl) || pages[0];
      if (page?.webSocketDebuggerUrl) return page;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Edge CDP 端口 ${port} 在 ${timeoutMs}ms 内未就绪${lastError ? `：${lastError.message}` : ''}`);
}

async function main() {
  // 1. 启动 msedge headless，开启 remote debugging port 9223
  // 不给 --user-data-dir 时 Edge 会在系统 TEMP 里自建 HeadlessEdge<随机数> 且不清理。
  const profile = await mkdtemp(join(tmpdir(), 'hana-edge-diagnose-'));
  const browser = spawn(edgePath, [
    '--headless=new',
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=9223',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank'
  ]);

  try {
    // 获取 websocket 调试地址
    const page = await waitForCdpPage(9223);
    const versionRes = await fetch('http://127.0.0.1:9223/json/version').then(r => r.json()).catch(() => null);
    console.log('Browser connected:', versionRes?.Browser || page.webSocketDebuggerUrl);

    const wsUrl = page.webSocketDebuggerUrl;

    const ws = new WebSocket(wsUrl);
    // 没有 onerror/超时的话，握手失败时这个 Promise 永不 settle：脚本挂在原地，
    // finally 里的 browser.kill() 也不会执行，残余 headless Edge 占上 9223。
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`连接 CDP ${wsUrl} 超时（10s）`)), 10000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(`WebSocket 连接 CDP 失败：${event?.message || wsUrl}`));
      };
    });

    let id = 1;
    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const curId = id++;
        const handler = (evt) => {
          const data = JSON.parse(evt.data);
          if (data.id === curId) {
            ws.removeEventListener('message', handler);
            if (data.error) reject(data.error);
            else resolve(data.result);
          }
        };
        ws.addEventListener('message', handler);
        ws.send(JSON.stringify({ id: curId, method, params }));
      });
    }

    await send('Page.enable');
    await send('Page.navigate', { url: 'http://127.0.0.1:24000/' });
    await new Promise(r => setTimeout(r, 2000));

    await send('Emulation.setDeviceMetricsOverride', {
      width: 411,
      height: 817,
      deviceScaleFactor: 2.625,
      mobile: true,
    });
    await new Promise(r => setTimeout(r, 500));

    // 测试不同安全区和滚动场景
    const evalWithParams = async (desc, prepFn) => {
      await send('Runtime.evaluate', { expression: `(${prepFn.toString()})()` });
      const res = await send('Runtime.evaluate', {
        expression: `(() => {
          const btnAttach = document.getElementById('btnAttach');
          const composer = document.getElementById('composer');
          const transcript = document.getElementById('transcript');
          const chatPage = document.querySelector('.chat-page');
          const chatHead = document.querySelector('.chat-head');
          const r = (el) => {
            if (!el) return null;
            const b = el.getBoundingClientRect();
            return {
              top: Math.round(b.top), bottom: Math.round(b.bottom),
              height: Math.round(b.height),
              physTop: Math.round(b.top * window.devicePixelRatio),
              physBottom: Math.round(b.bottom * window.devicePixelRatio),
              physHeight: Math.round(b.height * window.devicePixelRatio),
            };
          };
          return {
            desc: ${JSON.stringify(desc)},
            scrollY: window.scrollY,
            docScrollTop: document.documentElement.scrollTop,
            bodyScrollTop: document.body.scrollTop,
            chatHead: r(chatHead),
            chatPage: r(chatPage),
            transcript: r(transcript),
            composer: r(composer),
            btnAttach: r(btnAttach),
          };
        })()`,
        returnByValue: true
      });
      console.log(desc, JSON.stringify(res.result.value, null, 2));
    };

    // 场景 A: 原状（空白聊天）
    await evalWithParams('场景A: 初始空白聊天', () => {
      for (const v of ['view-login', 'view-list', 'view-chat']) {
        const el = document.getElementById(v);
        if (el) el.hidden = (v !== 'view-chat');
      }
    });

    // 场景 B: 注入许多长消息（模拟真实聊天）
    await evalWithParams('场景B: 很多聊天消息并触发滚动', () => {
      const t = document.getElementById('transcript');
      t.innerHTML = '';
      for (let i = 0; i < 30; i++) {
        const div = document.createElement('div');
        div.className = 'turn';
        div.innerHTML = `<div class="turn-head"><span class="turn-name">Agent</span></div><div class="turn-main"><div class="bubble">这是第 \${i} 条消息，包含很多文字测试排版和滚动问题，看看是否会撑开容器。</div></div>`;
        t.appendChild(div);
      }
      t.scrollTop = t.scrollHeight;
    });

    // 场景 C: 模拟 Android 13 的 safe-area-inset
    // 在 Android 13 上状态栏高度约 107px (40.76 CSS px)，手势导航条约 148px (56.38 CSS px)
    await evalWithParams('场景C: 设置 CSS 变量模拟 safe-top=41px, safe-bottom=56px', () => {
      document.documentElement.style.setProperty('--safe-top', '40.76px');
      document.documentElement.style.setProperty('--safe-bottom', '56.38px');
    });

    // 场景 D: 仅 safe-top = 40.76px, safe-bottom = 0
    await evalWithParams('场景D: 仅 safe-top=40.76px, safe-bottom=0', () => {
      document.documentElement.style.setProperty('--safe-top', '40.76px');
      document.documentElement.style.setProperty('--safe-bottom', '0px');
    });

    // 场景 H: 修复验证 —— 在 858 视口下，应用 bottom: var(--kb, 0px) 与 --kb=41px
    await evalWithParams('场景H: 修复方案验证 (bottom: var(--kb) + --kb=41px)', () => {
      const v = document.getElementById('view-chat');
      if (v) v.style.bottom = 'var(--kb, 0px)';
      document.documentElement.style.setProperty('--kb', '41px');
    });

    ws.close();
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

main().catch(err => {
  console.error(err);
  process.exit(1);
});
