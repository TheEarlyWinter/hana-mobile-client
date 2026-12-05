/* zip-reader.js — 只读 zip 解析（docx / xlsx / pptx 共用）
 *
 * Office 的 OOXML 格式本质就是 zip：一份 xml + 若干资源。手机上要预览它们，
 * 第一步都是「从二进制里取出某个条目再解压」。这段逻辑原来长在 file-preview.js
 * 里只服务 docx，现在表格和幻灯也要用，抽出来单独一份，谁也不依赖谁。
 *
 * 不引第三方库：
 *  - 中央目录、条目头按 zip 规范自己读（只读，不支持写、不支持加密、不支持分卷）
 *  - 解压用浏览器自带的 DecompressionStream('deflate-raw')，method 0（store）直接切片
 *
 * 用法：
 *   const zip = openZip(await res.arrayBuffer());
 *   zip.names                     // 全部条目名（顺序即中央目录顺序）
 *   zip.has('word/document.xml')
 *   await zip.text('word/document.xml')
 *   await zip.bytes('xl/media/image1.png')
 *
 * 取不到就返回 null，不抛异常；条目存在但格式不对（压缩方式不支持 / 结构损坏）才抛。
 * 解压有预算（MAX_ENTRY_BYTES / MAX_TOTAL_BYTES），超了也抛——见下面 tooLarge 的说明。
 */

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/* 解压预算：单个条目 64MB、一次打开累计 128MB。
 * 取值依据：OOXML 里最大的条目（sheet / slide 正文、sharedStrings）正常都远小于 10MB，
 * 64MB 放得下正常文档；而 DEFLATE 最大压缩比约 1032:1，几百 KB 就能声明出几个 GB，
 * 不设预算的话「解压」这一步本身就能把 WebView 撑爆（zip bomb）。 */
export const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

/** 预算超限的提示：调用方会把 message 直接给用户看。 */
function tooLarge(what) {
  const entryMb = Math.round(MAX_ENTRY_BYTES / (1024 * 1024));
  const totalMb = Math.round(MAX_TOTAL_BYTES / (1024 * 1024));
  return new Error(`${what}超过解压上限（单个条目 ${entryMb}MB / 累计 ${totalMb}MB），不预览`);
}

function findEocd(view) {
  // 连 EOCD 都放不下：后面 getUint32 会抛 RangeError，这里直接判不是 zip
  if (view.byteLength < 22) return -1;
  // End of central directory：签名在后面，注释最长 65535，从尾部往前找
  const max = Math.min(view.byteLength, 66_000);
  for (let i = view.byteLength - 22; i >= view.byteLength - max; i -= 1) {
    if (view.getUint32(i, true) === EOCD_SIG) return i;
  }
  return -1;
}

function listEntries(buffer) {
  const view = new DataView(buffer);
  const eocd = findEocd(view);
  if (eocd < 0) throw new Error('不是有效的 zip');
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder('utf-8');
  const entries = new Map();

  for (let i = 0; i < count; i += 1) {
    // 条目头本身也可能被截断：越界时 getUint32 会抛 RangeError，统一报成「不是有效的 zip」
    if (offset < 0 || offset + 46 > view.byteLength) throw new Error('不是有效的 zip');
    if (view.getUint32(offset, true) !== CENTRAL_SIG) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    // 未压缩大小：解压前就能拿到（偏移 +24），zip bomb 靠它挡在分配之前
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    if (offset + 46 + nameLen > view.byteLength) throw new Error('不是有效的 zip');
    const name = decoder.decode(new Uint8Array(buffer, offset + 46, nameLen));
    entries.set(name, { method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * 边解边数，超过 cap 立刻停。
 * 中央目录里的 uncompressedSize 可以撒谎，这里按真实产出兜底。
 */
async function inflateWithCap(stream, cap) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || !value.length) continue;
    total += value.length;
    if (total > cap) {
      try {
        await reader.cancel();
      } catch {
        // 流已经结束 / 已取消
      }
      throw tooLarge('这个条目解压后');
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * 读出条目的原始字节（解压后）。
 * budget 是这个 zip 的累计解压预算（跨条目共享），由 openZip 持有。
 */
async function readEntryBytes(buffer, meta, budget) {
  const view = new DataView(buffer);
  const at = meta.localOffset;
  if (at < 0 || at + 30 > view.byteLength) throw new Error('zip 条目头损坏');
  if (view.getUint32(at, true) !== LOCAL_SIG) throw new Error('zip 条目头损坏');
  const nameLen = view.getUint16(at + 26, true);
  const extraLen = view.getUint16(at + 28, true);
  const start = at + 30 + nameLen + extraLen;
  if (start + meta.compressedSize > view.byteLength) throw new Error('zip 条目数据越界');

  // 声明大小先挡一道：正常 OOXML 条目的尺寸是真的，能挡住绝大多数膨胀包
  const declared = Number(meta.uncompressedSize) || 0;
  if (declared > MAX_ENTRY_BYTES) throw tooLarge('这个条目解压后');
  const room = MAX_TOTAL_BYTES - budget.used;
  if (declared > room) throw tooLarge('这个文件解压后累计');

  const raw = new Uint8Array(buffer, start, meta.compressedSize);
  if (meta.method === 0) {
    if (raw.length > MAX_ENTRY_BYTES) throw tooLarge('这个条目');
    if (raw.length > room) throw tooLarge('这个文件累计');
    budget.used += raw.length;
    return raw;
  }
  if (meta.method !== 8) throw new Error('不支持的压缩方式');
  if (typeof DecompressionStream !== 'function') throw new Error('浏览器不支持解压');
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const out = await inflateWithCap(stream, Math.min(MAX_ENTRY_BYTES, room));
  budget.used += out.length;
  return out;
}

/**
 * @param {ArrayBuffer|Uint8Array} input zip 的完整字节
 */
export function openZip(input) {
  const buffer = input instanceof Uint8Array
    ? input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength)
    : input;
  const entries = listEntries(buffer);
  const decoder = new TextDecoder('utf-8');
  // 解压预算跟着这个 zip 走：同一份文档里所有条目的产出加起来不能超过 MAX_TOTAL_BYTES
  const budget = { used: 0 };

  return {
    names: Array.from(entries.keys()),
    has(name) {
      return entries.has(name);
    },
    /** 按名字前缀找条目名（例如所有 `ppt/slides/slide` 开头的），按名字排序便于按页号读。 */
    match(prefix) {
      return Array.from(entries.keys())
        .filter((name) => name.startsWith(prefix))
        .sort();
    },
    async bytes(name) {
      const meta = entries.get(name);
      if (!meta) return null;
      return readEntryBytes(buffer, meta, budget);
    },
    async text(name) {
      const raw = await this.bytes(name);
      return raw ? decoder.decode(raw) : null;
    },
  };
}
