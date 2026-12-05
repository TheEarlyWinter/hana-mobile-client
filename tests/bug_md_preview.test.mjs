import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceView } from '../web/workspace-view.js';

function createDomEnvironment() {
  const bodyChildren = [];
  let currentUrl = 'http://localhost/';

  function matchesSelector(el, selector) {
    if (!selector) return false;
    if (selector.startsWith('.')) {
      const classes = selector.slice(1).split('.').filter(Boolean);
      return classes.every((c) => el.classList.contains(c));
    }
    return el.tagName.toLowerCase() === selector.toLowerCase();
  }

  function createMockElement(tag, cls = '') {
    const listeners = new Map();
    const children = [];
    const classSet = new Set(cls ? String(cls).split(/\s+/).filter(Boolean) : []);
    let innerHtmlValue = '';
    let textValue = '';

    const el = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      hidden: false,
      scrollTop: 99,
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
        // file-preview ensureSheet builds its shell via innerHTML; materialize queried nodes
        if (innerHtmlValue.includes('file-preview-backdrop')) {
          const backdrop = createMockElement('div', 'file-preview-backdrop');
          const sheet = createMockElement('div', 'file-preview-sheet');
          const head = createMockElement('div', 'file-preview-head');
          const titleWrap = createMockElement('div', 'file-preview-title-wrap');
          const title = createMockElement('span', 'file-preview-title');
          const sub = createMockElement('span', 'file-preview-sub');
          const close = createMockElement('button', 'file-preview-close');
          const body = createMockElement('div', 'file-preview-body');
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
        if (idx !== -1) {
          children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      },
      getAttribute(k) {
        return this.attributes.has(k) ? this.attributes.get(k) : null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click() {
        const list = listeners.get('click') || [];
        for (const fn of [...list]) {
          fn.call(this, { type: 'click', preventDefault() {}, stopPropagation() {} });
        }
      },
      querySelector(selector) {
        for (const child of children) {
          if (matchesSelector(child, selector)) return child;
          const found = child.querySelector(selector);
          if (found) return found;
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

  const body = {
    children: bodyChildren,
    classList: (() => {
      const set = new Set();
      return {
        add: (...names) => names.forEach((n) => set.add(n)),
        remove: (...names) => names.forEach((n) => set.delete(n)),
        contains: (n) => set.has(n),
      };
    })(),
    appendChild(child) {
      child.parentNode = this;
      bodyChildren.push(child);
      return child;
    },
    removeChild(child) {
      const idx = bodyChildren.indexOf(child);
      if (idx !== -1) {
        bodyChildren.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    querySelector(selector) {
      for (const child of bodyChildren) {
        if (matchesSelector(child, selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    },
  };

  const doc = {
    body,
    createElement: (tag) => createMockElement(tag),
    querySelector: (selector) => body.querySelector(selector),
  };

  return { doc, currentUrl };
}

function createMockWorkspaceService(filesByName) {
  return {
    async list() {
      return {
        ok: true,
        agentId: 'main',
        subdir: '',
        entries: Object.keys(filesByName).map((name) => ({
          name,
          kind: 'file',
          size: filesByName[name].text.length,
          mtime: 1000,
        })),
      };
    },
    async readTextPreview(_ctx, { name }) {
      const entry = filesByName[name];
      if (!entry) throw new Error(`missing ${name}`);
      return {
        ok: true,
        filename: name,
        text: entry.text,
        truncated: !!entry.truncated,
        totalBytes: entry.text.length,
      };
    },
    downloadUrl(_ctx, { name }) {
      return `/api/workspace/file?name=${encodeURIComponent(name)}`;
    },
  };
}

const SAMPLE_MD = [
  '# Mobile Preview Test',
  '',
  '> Quote line',
  '',
  '1. **Bold item** with [link](https://example.com)',
  '',
  '| Col A | Col B |',
  '| --- | --- |',
  '| 1 | `code` |',
  '',
  '<script>alert("xss")</script>',
].join('\n');

test('workspace-view: .md/.markdown files render formatted Markdown inside single-scroll .workspace-preview-body.is-doc and toggle raw source cleanly', async () => {
  const { doc } = createDomEnvironment();
  const service = createMockWorkspaceService({
    'mobile_preview_test.md': { text: SAMPLE_MD, truncated: false },
    'NOTES.MARKDOWN': { text: '## Uppercase Extension\n\n- item', truncated: true },
  });

  const view = createWorkspaceView({ service, document: doc, toast: () => {} });
  await view.open({ agentId: 'main' });
  await view.previewFile('mobile_preview_test.md');

  const previewBody = doc.body.querySelector('.workspace-preview-body');
  assert.ok(previewBody, 'preview body must exist');
  assert.equal(previewBody.classList.contains('is-doc'), true, 'document preview adds .is-doc');
  assert.equal(previewBody.scrollTop, 0, 'scrollTop resets when opening preview');

  const mdDoc = previewBody.querySelector('.workspace-preview-md.md');
  assert.ok(mdDoc, 'rendered markdown uses .workspace-preview-md.md container');
  assert.equal(previewBody.querySelector('.workspace-preview-text'), null, 'no <pre> alongside rendered markdown');
  assert.match(mdDoc.innerHTML, /<h1 class="md-h">Mobile Preview Test<\/h1>/);
  assert.match(mdDoc.innerHTML, /<strong>Bold item<\/strong>/);
  assert.match(mdDoc.innerHTML, /<table class="md-table">/);
  assert.equal(mdDoc.innerHTML.includes('<script>'), false, 'raw script tag must stay escaped');
  assert.match(mdDoc.innerHTML, /&lt;script&gt;/);

  const modeBtn = doc.body.querySelector('.workspace-preview-mode-btn');
  assert.ok(modeBtn, 'raw/rendered toggle button exists');
  assert.equal(modeBtn.hidden, false, 'toggle button is visible for rendered markdown');
  assert.equal(modeBtn.textContent, '源码');

  // Toggle to raw source view
  modeBtn.click();
  assert.equal(modeBtn.textContent, '排版');
  assert.equal(previewBody.querySelector('.workspace-preview-md'), null);
  const rawPre = previewBody.querySelector('.workspace-preview-text');
  assert.ok(rawPre, 'raw toggle displays <pre class="workspace-preview-text">');
  assert.equal(rawPre.textContent, SAMPLE_MD);
  assert.equal(rawPre.innerHTML, '');

  // Toggle back to rendered view
  modeBtn.click();
  assert.equal(modeBtn.textContent, '源码');
  assert.ok(previewBody.querySelector('.workspace-preview-md.md'));

  // Case-insensitive .MARKDOWN + truncated banner stacks cleanly in .is-doc
  await view.previewFile('NOTES.MARKDOWN');
  assert.equal(previewBody.classList.contains('is-doc'), true);
  assert.equal(previewBody.children.length, 2);
  assert.ok(previewBody.children[0].classList.contains('workspace-preview-truncated'));
  assert.ok(previewBody.children[1].classList.contains('workspace-preview-md'));
  assert.ok(previewBody.children[1].classList.contains('md'));
  assert.match(previewBody.children[1].innerHTML, /<h2 class="md-h">Uppercase Extension<\/h2>/);

  // Close resets .is-doc and hides toggle button
  view.closePreview();
  assert.equal(previewBody.classList.contains('is-doc'), false);
  assert.equal(modeBtn.hidden, true);
});

test('workspace-view: plain text and code files remain raw <pre> and non-markdown unsupported types clear .is-doc', async () => {
  const { doc } = createDomEnvironment();
  const rawCode = '# not a markdown heading\nconst x = "**not bold**";\n';
  const service = createMockWorkspaceService({
    'script.js': { text: rawCode },
    'notes.txt': { text: '# plain txt' },
  });

  const view = createWorkspaceView({ service, document: doc, toast: () => {} });
  await view.open({ agentId: 'main' });

  for (const name of ['script.js', 'notes.txt']) {
    await view.previewFile(name);
    const previewBody = doc.body.querySelector('.workspace-preview-body');
    const modeBtn = doc.body.querySelector('.workspace-preview-mode-btn');
    assert.equal(previewBody.classList.contains('is-doc'), true);
    assert.equal(previewBody.querySelector('.workspace-preview-md'), null);
    const pre = previewBody.querySelector('.workspace-preview-text');
    assert.ok(pre, `${name} renders inside .workspace-preview-text`);
    assert.equal(pre.innerHTML, '');
    assert.equal(modeBtn.hidden, true, `${name} keeps raw toggle hidden`);
  }

  await view.previewFile('archive.zip');
  const previewBody = doc.body.querySelector('.workspace-preview-body');
  assert.equal(previewBody.classList.contains('is-doc'), false);
  assert.ok(previewBody.querySelector('.workspace-preview-unsupported'));
});

test('workspace-view: falls back gracefully to <pre> when renderMarkdown throws or is disabled', async () => {
  const { doc } = createDomEnvironment();
  const service = createMockWorkspaceService({
    'broken.md': { text: '# Broken\n**raw**' },
  });

  const throwingView = createWorkspaceView({
    service,
    document: doc,
    toast: () => {},
    renderMarkdown: () => {
      throw new Error('renderer crash');
    },
  });
  await throwingView.open({ agentId: 'main' });
  await throwingView.previewFile('broken.md');

  const body1 = doc.body.querySelector('.workspace-preview-body');
  assert.equal(body1.classList.contains('is-doc'), true);
  assert.equal(body1.querySelector('.workspace-preview-md'), null);
  assert.equal(body1.querySelector('.workspace-preview-text').textContent, '# Broken\n**raw**');
  assert.equal(doc.body.querySelector('.workspace-preview-mode-btn').hidden, true);
  throwingView.close();

  const { doc: doc2 } = createDomEnvironment();
  const disabledView = createWorkspaceView({
    service,
    document: doc2,
    toast: () => {},
    renderMarkdown: null,
  });
  await disabledView.open({ agentId: 'main' });
  await disabledView.previewFile('broken.md');
  const body2 = doc2.body.querySelector('.workspace-preview-body');
  assert.equal(body2.querySelector('.workspace-preview-md'), null);
  assert.equal(body2.querySelector('.workspace-preview-text').textContent, '# Broken\n**raw**');
});

test('file-preview: openFilePreview defaults to md.js renderMarkdown, handles missing/dotted ext, emits .md class, and keeps code raw', async () => {
  const origDocument = globalThis.document;
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  const origLocation = globalThis.location;

  const { doc } = createDomEnvironment();
  let mockText = SAMPLE_MD;
  globalThis.document = doc;
  globalThis.location = { href: 'http://localhost/', origin: 'http://localhost' };
  globalThis.window = { location: globalThis.location };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/plain; charset=utf-8' }),
    text: async () => mockText,
  });

  try {
    // Cache-bust import so ensureSheet uses this test's fresh mock document
    const { openFilePreview } = await import(`../web/file-preview.js?md_preview_test=${Date.now()}`);

    // 1. Standard markdown without explicitly passing renderMarkdown
    await openFilePreview({
      file: { label: 'mobile_preview_test.md', ext: 'md', size: 2048 },
      readUrl: '/api/files/1',
    });
    const bodyEl = doc.body.querySelector('.file-preview-body');
    const mdNode = bodyEl.querySelector('.file-preview-doc.markdown.md');
    assert.ok(mdNode, 'file-preview emits .file-preview-doc.markdown.md');
    assert.match(mdNode.innerHTML, /<h1 class="md-h">Mobile Preview Test<\/h1>/);
    assert.match(mdNode.innerHTML, /<table class="md-table">/);

    // 2. Missing ext + uppercase filename fallback
    mockText = '## From Filename';
    await openFilePreview({
      file: { label: 'README.MARKDOWN' },
      readUrl: '/api/files/2',
    });
    assert.equal(doc.body.querySelector('.file-preview-sub').textContent, 'MARKDOWN');
    assert.match(
      bodyEl.querySelector('.file-preview-doc.markdown.md').innerHTML,
      /<h2 class="md-h">From Filename<\/h2>/
    );

    // 3. Fallback when renderMarkdown throws
    mockText = '# Fallback text';
    await openFilePreview({
      file: { label: 'fallback.md', ext: '.md' },
      readUrl: '/api/files/3',
      renderMarkdown: () => {
        throw new Error('boom');
      },
    });
    assert.equal(bodyEl.querySelector('.file-preview-doc'), null);
    assert.equal(bodyEl.querySelector('.file-preview-text').textContent, '# Fallback text');

    // 4. Plain source file remains raw <pre>
    mockText = '# code comment\nconsole.log(1);';
    await openFilePreview({
      file: { label: 'index.js', ext: 'js' },
      readUrl: '/api/files/4',
    });
    assert.equal(bodyEl.querySelector('.file-preview-doc'), null);
    assert.equal(bodyEl.querySelector('.file-preview-text').textContent, mockText);
  } finally {
    globalThis.document = origDocument;
    globalThis.fetch = origFetch;
    globalThis.window = origWindow;
    globalThis.location = origLocation;
  }
});
