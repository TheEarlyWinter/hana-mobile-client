/* 文件预览的三处缺口（P1-11）
 *
 * 11a 域代码进正文：docxToParagraphs 原来「剥掉所有标签」，把 Word 存在
 *     <w:instrText> 里的域代码字面量留了下来——页脚「第 PAGE 2 页」。
 *     fldSimple 的指令在属性里（w:instr="..."），剥标签时自然没了，一直是好的。
 *
 * 11b PDF 没有 404 回退：docx / xlsx / pptx / 图片都能在 workspace content 失配时
 *     换 /gw/file 再试一次，只有 PDF 直接把原地址交给 pdf.js，404 就是打不开。
 *
 * 11c 预检缺两类：PDF 要等响应回来才按 content-length 拦（已经白发了请求），
 *     图片走 <img src> 交给浏览器解码，任何一道 assertWithinLimit 都不经过。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { docxToParagraphs, MAX_IMAGE_BYTES, MAX_PDF_PREVIEW_BYTES } from '../web/file-preview.js';
import { MAX_PDF_BYTES } from '../web/pdf-preview.js';

const fpSrc = fs.readFileSync(fileURLToPath(new URL('../web/file-preview.js', import.meta.url)), 'utf8');
const pdfSrc = fs.readFileSync(fileURLToPath(new URL('../web/pdf-preview.js', import.meta.url)), 'utf8');

let bad = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

/* ---------------------------- 11a 域代码 ---------------------------- */

t('w:instrText 的内容不进正文（「第 PAGE 2 页」回到「第 2 页」）', () => {
  const xml = '<w:body><w:p><w:r><w:t>第 </w:t></w:r>'
    + '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>'
    + '<w:r><w:t>2 页</w:t></w:r></w:p></w:body>';
  const paras = docxToParagraphs(xml);
  assert.equal(paras.length, 1);
  assert.equal(paras[0].text, '第 2 页', `实际：${JSON.stringify(paras[0].text)}`);
  assert.ok(!/PAGE/.test(paras[0].text), '域代码不能出现在正文里');
});

t('自闭合的空 instrText 不制造残渣', () => {
  const xml = '<w:p><w:r><w:t>甲</w:t></w:r><w:r><w:instrText/></w:r><w:r><w:t>乙</w:t></w:r></w:p>';
  assert.equal(docxToParagraphs(xml)[0].text, '甲乙');
});

t('fldSimple 仍然只留显示文字（指令在属性里）', () => {
  const xml = '<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>2</w:t></w:r></w:fldSimple></w:p>';
  assert.equal(docxToParagraphs(xml)[0].text, '2');
});

t('多段域代码不会跨段误删（每个 w:p 各自处理）', () => {
  const xml = '<w:p><w:r><w:t>正文</w:t></w:r></w:p>'
    + '<w:p><w:r><w:instrText>TOC \\o "1-3"</w:instrText></w:r></w:p>'
    + '<w:p><w:r><w:t>结尾</w:t></w:r></w:p>';
  const paras = docxToParagraphs(xml);
  assert.deepEqual(paras.map((p) => p.text), ['正文', '结尾'], '只有域代码的那一段应被整段跳过');
});

/* ---------------------------- 11b PDF 回退 --------------------------- */

t('pdf-preview 的取字节路径带 404 回退', () => {
  assert.match(
    pdfSrc,
    /async function readPdfBytes\(\{ url, fallbackUrl = null,/,
    'readPdfBytes 应接受 fallbackUrl',
  );
  const at = pdfSrc.indexOf('async function readPdfBytes');
  const body = pdfSrc.slice(at, at + 1800);
  assert.match(body, /if \(\(!res \|\| res\.ok === false\) && fallbackUrl && fallbackUrl !== url\)/, '应只在失败且地址不同时回退');
  assert.match(body, /fetchImpl\(fallbackUrl/, '回退要用同一个 fetchImpl（同源凭据不能丢）');
});

t('mountPdf 把 fallbackUrl 透传到取字节', () => {
  assert.match(pdfSrc, /fallbackUrl = null,/, 'mountPdf 应接受 fallbackUrl');
  assert.match(pdfSrc, /readPdfBytes\(\{ url, fallbackUrl, headers, win \}\)/, '应透传给 readPdfBytes');
});

t('file-preview 打开 PDF 时带上 filePath 派生地址', () => {
  const at = fpSrc.indexOf('mountPdf({');
  assert.ok(at > 0, '没找到 mountPdf 调用');
  const call = fpSrc.slice(at, at + 260);
  assert.match(call, /fallbackUrl: fileUrlFor\(file\?\.filePath\)/, '应传 fallbackUrl');
});

/* ---------------------------- 11c 体积预检 --------------------------- */

t('PDF 和图片都进了声明体积预检', () => {
  const at = fpSrc.indexOf('const declaredLimit =');
  assert.ok(at > 0, '没找到 declaredLimit');
  const block = fpSrc.slice(at, at + 460);
  assert.match(block, /kind === 'pdf' \? MAX_PDF_PREVIEW_BYTES/, 'PDF 应有预检上限');
  assert.match(block, /kind === 'image' \? MAX_IMAGE_BYTES/, '图片应有预检上限');
});

t('预检上限与 pdf-preview 的实际上限一致', () => {
  assert.equal(MAX_PDF_PREVIEW_BYTES, MAX_PDF_BYTES, '两处数字必须相同，否则预检和实际拦截口径打架');
  assert.ok(MAX_IMAGE_BYTES > 0 && MAX_IMAGE_BYTES <= 32 * 1024 * 1024, '图片上限应是个合理的数');
});

t('图片分支在设 src 之前就被预检挡住', () => {
  // declaredLimit 的检查必须在 img.src = readTarget 之前：<img> 一旦拿到地址就开始下。
  const limitAt = fpSrc.indexOf("if (declaredLimit) assertWithinLimit(Number(file?.size) || 0, declaredLimit, '文件');");
  const srcAt = fpSrc.indexOf('img.src = readTarget;');
  assert.ok(limitAt > 0, '没找到预检调用');
  assert.ok(srcAt > 0, '没找到 img.src 赋值');
  assert.ok(limitAt < srcAt, '预检必须早于 img.src');
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
