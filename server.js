#!/usr/bin/env node
/**
 * Folio Mist 书籍雾化器后端
 * 零第三方依赖：node server.js 即可启动。
 * 数据：data/users/<访客ID>/（按 Cookie folio_uid 隔离，每位访客独立书库与进度）
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const os = require('os');

const ROOT = __dirname;
const DATA_DIR = process.env.FOLIO_DATA_DIR ? path.resolve(process.env.FOLIO_DATA_DIR) : path.join(ROOT, 'data');
const PUBLIC_DIR = ROOT;
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY = 64 * 1024 * 1024;
const SUPPORTED_BOOK_EXTENSIONS = ['.txt', '.md', '.epub', '.pdf'];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

const COVER_COLORS = ['#647a67', '#a8875e', '#885d63', '#697957', '#587089', '#7d6a8a'];

function createEmptyLibrary() {
  return { books: [], selectedId: null };
}

// 每个访客一个匿名 ID（Cookie folio_uid），数据按 ID 分目录，互不干扰
const VISITOR_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

function resolveUserDataDir(request, response) {
  const cookies = {};
  for (const part of String(request.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  let uid = cookies.folio_uid;
  if (!uid || !VISITOR_ID_RE.test(uid)) {
    uid = `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  // 每次响应都续期 cookie，一年内不访问也不失效
  response.setHeader('Set-Cookie', `folio_uid=${uid}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly`);
  return path.join(DATA_DIR, 'users', uid);
}

// 全局数据锁：单进程内串行化所有书库读写。
// 前端会并发发起多个进度保存（定时 + 切书 + 关页 beacon），并发 writeFile 互相穿插会把 JSON 写坏。
let dataLock = Promise.resolve();
function withDataLock(task) {
  const run = dataLock.then(task, task);
  dataLock = run.then(() => {}, () => {});
  return run;
}

// 原子写：先写临时文件再 rename，读取方永远不会看到半截文件。
// Windows 对已存在目标的 rename 偶发 EPERM，此时退回直接覆盖。
async function atomicWriteJson(filePath, content) {
  const tmpPath = `${filePath}.tmp`;
  await fsp.writeFile(tmpPath, content, 'utf8');
  try {
    await fsp.rename(tmpPath, filePath);
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EEXIST') {
      await fsp.writeFile(filePath, content, 'utf8');
      await fsp.rm(tmpPath, { force: true });
    } else {
      throw error;
    }
  }
}

function parseLibrary(raw) {
  const parsed = JSON.parse(raw);
  return {
    books: Array.isArray(parsed.books) ? parsed.books : [],
    selectedId: typeof parsed.selectedId === 'string' ? parsed.selectedId : null
  };
}

async function readLibraryIndex(dataDir) {
  const dataFile = path.join(dataDir, 'library.json');
  try {
    const raw = await fsp.readFile(dataFile, 'utf8');
    try {
      return parseLibrary(raw);
    } catch (parseError) {
      // 兼容历史并发写坏的数据："...after JSON at position N" 说明 N 前是完整 JSON，截掉脏尾巴即可救回
      const match = /position (\d+)/.exec(String(parseError.message));
      if (!match) throw parseError;
      console.error(`[folio] 书库索引有脏尾数据，自动截取修复（position ${match[1]}）: ${dataFile}`);
      return parseLibrary(raw.slice(0, Number(match[1])));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[folio] 读取书库失败:', error.message);
    return createEmptyLibrary();
  }
}

function bookContentPath(dataDir, id) {
  // id 在 normalizeStoredBook 里已清洗；basename 再防一次路径拼接意外
  return path.join(dataDir, 'books', `${path.basename(String(id))}.json`);
}

async function readBookContent(dataDir, id) {
  try {
    const parsed = JSON.parse(await fsp.readFile(bookContentPath(dataDir, id), 'utf8'));
    const fragments = Array.isArray(parsed.fragments) ? parsed.fragments.map(String).filter(Boolean) : [];
    return fragments.length ? fragments : null;
  } catch (_) {
    return null;
  }
}

async function writeBookContent(dataDir, id, fragments) {
  await fsp.mkdir(path.join(dataDir, 'books'), { recursive: true });
  await atomicWriteJson(bookContentPath(dataDir, id), `${JSON.stringify({ fragments }, null, 2)}\n`);
}

async function writeLibraryIndex(dataDir, library) {
  await fsp.mkdir(dataDir, { recursive: true });
  const slim = {
    books: library.books.map(book => {
      const meta = { ...book };
      delete meta.fragments; // 全文单独存 data/books/<id>.json，索引只留元数据
      return meta;
    }),
    selectedId: library.selectedId
  };
  await atomicWriteJson(path.join(dataDir, 'library.json'), `${JSON.stringify(slim, null, 2)}\n`);
}

// 兼容旧版单文件书库：发现内嵌全文时自动拆分到 books/（一次性行为）
async function migrateLegacyLibrary(dataDir, library) {
  let migrated = false;
  for (const book of library.books) {
    if (Array.isArray(book.fragments) && book.fragments.length) {
      await writeBookContent(dataDir, book.id, book.fragments);
      migrated = true;
    }
  }
  if (migrated) await writeLibraryIndex(dataDir, library);
  return migrated;
}

async function readLibrary(dataDir) {
  const library = await readLibraryIndex(dataDir);
  await migrateLegacyLibrary(dataDir, library);
  const books = [];
  for (const meta of library.books) {
    const fragments = await readBookContent(dataDir, meta.id)
      || (Array.isArray(meta.fragments) ? meta.fragments : null)
      || ['这本书的正文文件丢失了，重新导入即可恢复'];
    books.push({ ...meta, fragments });
  }
  return { books, selectedId: library.selectedId };
}

function clampInteger(value, min, max, fallback = min) {
  const parsed = Math.round(Number(value));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeStoredBook(input) {
  const source = input && typeof input === 'object' ? input : {};
  const fragments = Array.isArray(source.fragments) && source.fragments.length
    ? source.fragments.map(item => String(item)).filter(Boolean)
    : ['这本书还没有可雾化的文字'];
  const originalWords = clampInteger(
    source.originalWords ?? source.totalWords ?? source.words,
    1,
    5_000_000,
    Math.max(1, fragments.join('').length)
  );
  const originalPages = clampInteger(
    source.originalPages ?? source.totalPages ?? source.pages,
    1,
    100_000,
    Math.max(1, Math.ceil(originalWords / 240))
  );
  const id = String(source.id || `book-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .slice(0, 100);

  return {
    id,
    title: String(source.title || '未命名书籍').slice(0, 120),
    author: String(source.author || '佚名').slice(0, 120),
    cover: /^#[0-9a-f]{6}$/i.test(String(source.cover || '')) ? String(source.cover) : COVER_COLORS[0],
    words: clampInteger(source.words, 0, originalWords, originalWords),
    pages: clampInteger(source.pages, 0, originalPages, originalPages),
    originalWords,
    originalPages,
    elapsed: clampInteger(source.elapsed, 0, 86_400, 0),
    quote: String(source.quote || fragments[0]).slice(0, 180),
    source: String(source.source || `— 《${source.title || '未命名书籍'}》`).slice(0, 180),
    mood: String(source.mood || '私人书架 · 新雾').slice(0, 120),
    fragments
  };
}

function countReadableWords(text) {
  return text
    .replace(/[，。、“”‘’！？；：,.!?;:\s]/g, '')
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '')
    .length;
}

function decodeTextBuffer(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  let text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  if ((text.match(/\uFFFD/g) || []).length > Math.max(8, text.length * .004)) {
    try {
      text = new TextDecoder('gbk').decode(buffer);
    } catch (_) {
      // Node 运行时若不含 GBK 解码表，则保留 UTF-8 结果。
    }
  }
  return text.replace(/^\uFEFF/, '');
}

function stripMarkdown(content) {
  return String(content)
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^```[\s\S]*?^```$/gm, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\r\n?/g, '\n');
}

function readZipEntries(buffer) {
  const raw = buffer.toString('latin1');
  const eocdIndex = raw.lastIndexOf('PK\x05\x06');
  if (eocdIndex < 0) throw Object.assign(new Error('EPUB 压缩包损坏'), { statusCode: 400 });

  const entryCount = buffer.readUInt16LE(eocdIndex + 10);
  const centralOffset = buffer.readUInt32LE(eocdIndex + 16);
  let position = centralOffset;
  const entries = new Map();

  for (let index = 0; index < entryCount; index++) {
    if (buffer.readUInt32LE(position) !== 0x02014b50) break;
    const flags = buffer.readUInt16LE(position + 8);
    const method = buffer.readUInt16LE(position + 10);
    const compressedSize = buffer.readUInt32LE(position + 20);
    const nameLength = buffer.readUInt16LE(position + 28);
    const extraLength = buffer.readUInt16LE(position + 30);
    const commentLength = buffer.readUInt16LE(position + 32);
    const localOffset = buffer.readUInt32LE(position + 42);
    const nameBuffer = buffer.subarray(position + 46, position + 46 + nameLength);
    // 部分打包工具（如 .NET ZipFile）会用反斜杠作为目录分隔符，统一归一化。
    const name = ((flags & 0x800) ? nameBuffer.toString('utf8') : nameBuffer.toString('latin1')).replace(/\\/g, '/');

    if (!name.endsWith('/')) {
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
      entries.set(name.replace(/^\/+/, ''), method === 0
        ? Buffer.from(compressed)
        : zlib.inflateRawSync(compressed));
    }

    position += 46 + nameLength + extraLength + commentLength;
  }

  if (!entries.size) throw Object.assign(new Error('EPUB 内没有可读文件'), { statusCode: 400 });
  return entries;
}

function decodeHtmlEntities(text) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&([a-z]+);/gi, (value, name) => entities[name.toLowerCase()] || value);
}

function stripHtml(content) {
  return decodeHtmlEntities(String(content)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\s*(script|style|title)[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/(p|div|h[1-6]|li|blockquote|section)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n');
}

function extractEpubText(buffer) {
  const entries = readZipEntries(buffer);
  const container = entries.get('META-INF/container.xml');
  if (!container) throw Object.assign(new Error('EPUB 缺少 container.xml'), { statusCode: 400 });

  const containerText = container.toString('utf8');
  const opfPathMatch = containerText.match(/<rootfile[^>]+full-path=["']([^"']+)["']/i);
  if (!opfPathMatch) throw Object.assign(new Error('EPUB 缺少 OPF 描述文件'), { statusCode: 400 });

  const opfPath = opfPathMatch[1].replace(/^\/+/, '');
  const opf = entries.get(opfPath);
  if (!opf) throw Object.assign(new Error('EPUB OPF 文件不存在'), { statusCode: 400 });

  const opfText = opf.toString('utf8');
  const manifest = new Map();
  for (const item of opfText.match(/<item\s+[^>]*>/gi) || []) {
    const id = item.match(/\bid=["']([^"']+)["']/i);
    const href = item.match(/\bhref=["']([^"']+)["']/i);
    if (id && href) manifest.set(id[1], href[1].replace(/^\/+/, ''));
  }

  const spineMatch = opfText.match(/<spine\b[\s\S]*?<\/spine>/i);
  const idrefs = [...((spineMatch && spineMatch[0].match(/idref=["']([^"']+)["']/gi)) || [])]
    .map(value => value.replace(/idref=["']|['"]$/g, ''));
  const baseDirectory = path.posix.dirname(opfPath);
  const chunks = [];

  for (const idref of idrefs) {
    const href = manifest.get(idref);
    if (!href) continue;
    const relative = href.split('#')[0];
    const fullPath = path.posix.normalize(baseDirectory === '.' ? relative : `${baseDirectory}/${relative}`);
    const entry = entries.get(fullPath);
    if (!entry) continue;
    chunks.push(stripHtml(entry.toString('utf8')));
  }

  if (!chunks.length) {
    for (const [name, entry] of entries) {
      if (/\.(x?html?)$/i.test(name)) chunks.push(stripHtml(entry.toString('utf8')));
    }
  }

  const text = chunks.join('\n').trim();
  if (countReadableWords(text) < 1) throw Object.assign(new Error('EPUB 内没有找到可雾化文字'), { statusCode: 400 });
  return text;
}

function readLiteralPdfString(content, start) {
  let result = '';
  let depth = 1;
  let index = start + 1;
  while (index < content.length) {
    const character = content[index];
    if (character === '\\') {
      const next = content[index + 1];
      if (next === undefined) break;
      if (/[0-7]/.test(next)) {
        const octal = content.slice(index + 1, index + 4).match(/^[0-7]{1,3}/)[0];
        result += String.fromCharCode(parseInt(octal, 8));
        index += 1 + octal.length;
        continue;
      }
      result += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' })[next] || next;
      index += 2;
      continue;
    }
    if (character === '(') depth++;
    if (character === ')') {
      depth--;
      if (!depth) return { value: result, endIndex: index + 1 };
    }
    result += character;
    index++;
  }
  return { value: result, endIndex: index };
}

function decodePdfHexString(value) {
  const hex = value.replace(/[^0-9a-f]/gi, '');
  if (!hex) return '';
  if (hex.length % 4 === 0) {
    const codes = [];
    for (let index = 0; index < hex.length; index += 4) {
      codes.push(parseInt(hex.slice(index, index + 4), 16));
    }
    const printable = codes.filter(code => code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 0xfffd)).length;
    if (printable / codes.length > .72) {
      return codes.map(code => String.fromCharCode(code)).join('');
    }
  }
  let result = '';
  const normalized = hex.length % 2 ? `${hex}0` : hex;
  for (let index = 0; index < normalized.length; index += 2) {
    result += String.fromCharCode(parseInt(normalized.slice(index, index + 2), 16));
  }
  return result;
}

function extractPdfTextFromContent(content) {
  const pieces = [];
  let arrayPieces = null;
  let pending = [];
  let index = 0;

  while (index < content.length) {
    const character = content[index];
    if (character === '(') {
      const { value, endIndex } = readLiteralPdfString(content, index);
      pending.push(value);
      index = endIndex;
      continue;
    }
    if (character === '<' && content[index + 1] !== '<') {
      const end = content.indexOf('>', index + 1);
      if (end >= 0) {
        pending.push(decodePdfHexString(content.slice(index + 1, end)));
        index = end + 1;
        continue;
      }
    }
    if (character === '[') {
      arrayPieces = [];
      index++;
      continue;
    }
    if (character === ']') {
      index++;
      continue;
    }

    const operator = content.slice(index, index + 12).match(/^\s*(TJ|Tj|'|"|ET)\b/);
    if (operator) {
      const values = Array.isArray(arrayPieces) && operator[1] === 'TJ' ? arrayPieces : pending;
      const text = values.join('');
      if (text.trim()) pieces.push(text);
      pending = [];
      arrayPieces = null;
      index += operator.index + operator[0].length;
      continue;
    }

    index++;
  }

  return pieces.join('\n');
}

function extractPdfText(buffer) {
  const raw = buffer.toString('latin1');
  const chunks = [];
  const streamRegex = /stream\r?\n/g;
  let match;

  while ((match = streamRegex.exec(raw))) {
    const objectStart = raw.lastIndexOf(' obj', match.index);
    const dictionary = objectStart >= 0 ? raw.slice(objectStart, match.index) : '';
    const end = raw.indexOf('endstream', match.index + match[0].length);
    if (end < 0) continue;
    const compressed = buffer.subarray(match.index + match[0].length, end);
    let content = '';

    if (/FlateDecode/.test(dictionary)) {
      try {
        content = zlib.inflateSync(compressed).toString('latin1');
      } catch (_) {
        try {
          content = zlib.inflateRawSync(compressed).toString('latin1');
        } catch {
          content = '';
        }
      }
    } else {
      content = compressed.toString('latin1');
    }

    if (/\bBT\b|\bTj\b|\bTJ\b/.test(content)) chunks.push(extractPdfTextFromContent(content));
    streamRegex.lastIndex = end + 'endstream'.length;
  }

  const text = chunks.join('\n').trim();
  if (countReadableWords(text) < 1) {
    throw Object.assign(new Error('PDF 没有可提取的文字；扫描版 PDF 需要先做 OCR'), { statusCode: 400 });
  }
  return text;
}

function extractBookText(buffer, filename) {
  const extension = path.extname(filename || '').toLowerCase();
  if (extension === '.txt') return decodeTextBuffer(buffer);
  if (extension === '.md' || extension === '.markdown') return stripMarkdown(decodeTextBuffer(buffer));
  if (extension === '.epub') return extractEpubText(buffer);
  if (extension === '.pdf') return extractPdfText(buffer);
  throw Object.assign(new Error('仅支持 TXT、Markdown、EPUB 或 PDF'), { statusCode: 400 });
}

function splitContent(content) {
  const normalized = String(content).replace(/\r\n?/g, '\n');
  const roughParts = normalized
    .split(/\n+|(?<=[。！？!?；;…])/g)
    .map(part => part.trim())
    .filter(Boolean);
  const fragments = [];

  for (let part of roughParts) {
    part = part.replace(/\s+/g, ' ').trim();
    while (part.length > 56) {
      let cut = part.slice(0, 56).search(/[，,、：:]([^，,、：:]*)$/);
      if (cut < 18) cut = 40;
      fragments.push(part.slice(0, cut).trim());
      part = part.slice(cut).trim();
    }
    if (part) fragments.push(part);
  }

  return fragments.filter(fragment => countReadableWords(fragment) > 0);
}

async function createBookFromImport(dataDir, body, library, importedFile) {
  let title = String(body.title || '').trim();
  const author = String(body.author || '').trim() || '佚名';
  let content = String(body.content || '').trim();

  if (importedFile && Buffer.isBuffer(importedFile.content)) {
    const filename = importedFile.filename || 'book.txt';
    if (!SUPPORTED_BOOK_EXTENSIONS.includes(path.extname(filename).toLowerCase())) {
      throw Object.assign(new Error('仅支持 TXT、Markdown、EPUB 或 PDF'), { statusCode: 400 });
    }
    content = extractBookText(importedFile.content, filename);
    if (!title) title = path.basename(filename, path.extname(filename)).trim();
  }

  if (!title) throw Object.assign(new Error('书名不能为空'), { statusCode: 400 });
  if (content.length < 10) throw Object.assign(new Error('书籍内容太短'), { statusCode: 400 });

  const fragments = splitContent(content);
  const words = fragments.reduce((sum, fragment) => sum + countReadableWords(fragment), 0);
  if (!words) throw Object.assign(new Error('没有找到可雾化的文字'), { statusCode: 400 });

  const pages = Math.max(1, Math.ceil(words / 240));
  const book = normalizeStoredBook({
    id: `book-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    title,
    author,
    cover: COVER_COLORS[library.books.length % COVER_COLORS.length],
    words,
    pages,
    originalWords: words,
    originalPages: pages,
    elapsed: 0,
    quote: fragments[0].slice(0, 120),
    source: `— 《${title}》`,
    mood: '私人导入 · 纸页 · 新雾',
    fragments
  });

  library.books.push(book);
  library.selectedId = book.id;
  await writeBookContent(dataDir, book.id, book.fragments);
  await writeLibraryIndex(dataDir, library);
  return book;
}

function sendJson(response, statusCode, payload) {
  const data = JSON.stringify(payload);
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(data)
  });
  response.end(data);
}

function sendError(response, error) {
  const statusCode = Number(error.statusCode) || 500;
  if (statusCode >= 500) console.error('[folio]', error);
  sendJson(response, statusCode, { message: error.message || '服务器内部错误' });
}

async function readRawBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('文件超过 64MB 限制'), { statusCode: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

async function readJsonBody(request) {
  const buffer = await readRawBody(request);
  if (!buffer.length) return {};
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch (error) {
    throw Object.assign(new Error('JSON 格式不正确'), { statusCode: 400 });
  }
}

function parseMultipartBody(buffer, contentType) {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) throw Object.assign(new Error('上传格式不正确'), { statusCode: 400 });
  const boundary = `--${(boundaryMatch[1] || boundaryMatch[2]).trim()}`;
  const delimiter = Buffer.from(boundary);
  const fields = {};
  let position = buffer.indexOf(delimiter);

  while (position >= 0) {
    const next = buffer.indexOf(delimiter, position + delimiter.length);
    if (next < 0) break;
    let part = buffer.subarray(position + delimiter.length + 2, next);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const head = part.subarray(0, headerEnd).toString('utf8');
      // 去掉分段末尾的 CRLF；Buffer 没有 replace，只能手动截断。
      let content = part.subarray(headerEnd + 4);
      if (content.length >= 2 && content[content.length - 2] === 13 && content[content.length - 1] === 10) {
        content = content.subarray(0, content.length - 2);
      } else if (content.length >= 1 && content[content.length - 1] === 10) {
        content = content.subarray(0, content.length - 1);
      }
      const nameMatch = head.match(/name="([^"]+)"/i);
      const filenameMatch = head.match(/filename="([^"]*)"/i);
      if (nameMatch) {
        const name = nameMatch[1];
        if (filenameMatch && filenameMatch[1]) {
          fields[name] = { filename: filenameMatch[1], content };
        } else {
          fields[name] = content.toString('utf8');
        }
      }
    }
    position = next;
  }

  return fields;
}

async function handleApi(request, response, pathname) {
  // 所有 API 读写都落到当前访客的数据目录（Cookie folio_uid 决定），并通过数据锁串行化
  const dataDir = resolveUserDataDir(request, response);

  if (request.method === 'GET' && pathname === '/api/library') {
    return sendJson(response, 200, await withDataLock(() => readLibrary(dataDir)));
  }

  if (request.method === 'GET' && pathname === '/api/books') {
    const library = await withDataLock(() => readLibrary(dataDir));
    return sendJson(response, 200, library.books);
  }

  if (request.method === 'POST' && pathname === '/api/library/seed') {
    const body = await readJsonBody(request);
    const inputBooks = Array.isArray(body.books) ? body.books : [];
    if (!inputBooks.length) throw Object.assign(new Error('种子书库不能为空'), { statusCode: 400 });
    const library = await withDataLock(async () => {
      const next = { books: inputBooks.map(normalizeStoredBook), selectedId: null };
      const selectedId = String(body.selectedId || '');
      next.selectedId = next.books.some(book => book.id === selectedId)
        ? selectedId
        : next.books[0].id;
      for (const book of next.books) await writeBookContent(dataDir, book.id, book.fragments);
      await writeLibraryIndex(dataDir, next);
      return next;
    });
    return sendJson(response, 200, library);
  }

  if ((request.method === 'POST' && pathname === '/api/books') || (request.method === 'POST' && pathname === '/api/books/import')) {
    // 请求体下载不占锁，落盘操作才占锁
    const contentType = String(request.headers['content-type'] || '');
    let body;
    let importedFile = null;
    if (/multipart\/form-data/i.test(contentType)) {
      const fields = parseMultipartBody(await readRawBody(request), contentType);
      importedFile = Object.values(fields).find(value => value && Buffer.isBuffer(value.content));
      body = {
        title: typeof fields.title === 'string' ? fields.title : '',
        author: typeof fields.author === 'string' ? fields.author : ''
      };
    } else {
      body = await readJsonBody(request);
    }

    const book = await withDataLock(async () => {
      const library = await readLibraryIndex(dataDir);
      await migrateLegacyLibrary(dataDir, library);
      return createBookFromImport(dataDir, body, library, importedFile);
    });
    return sendJson(response, 201, book);
  }

  const progressMatch = pathname.match(/^\/api\/books\/([^/]+)\/progress$/);
  // sendBeacon 只能发 POST，这里同时接受 PATCH/POST，保证关页时进度也能落盘。
  if ((request.method === 'PATCH' || request.method === 'POST') && progressMatch) {
    const id = decodeURIComponent(progressMatch[1]);
    const body = await readJsonBody(request);
    // 读-改-写整体占锁，避免并发保存互相覆盖或写坏索引
    const library = await withDataLock(async () => {
      const current = await readLibraryIndex(dataDir);
      await migrateLegacyLibrary(dataDir, current);
      const book = current.books.find(item => item.id === id);
      if (!book) throw Object.assign(new Error('书籍不存在'), { statusCode: 404 });
      if (body.words !== undefined) book.words = clampInteger(body.words, 0, book.originalWords, book.words);
      if (body.pages !== undefined) book.pages = clampInteger(body.pages, 0, book.originalPages, book.pages);
      if (body.elapsed !== undefined) book.elapsed = clampInteger(body.elapsed, 0, 86_400, book.elapsed);
      if (body.selected) current.selectedId = book.id;
      await writeLibraryIndex(dataDir, current);
      return current;
    });
    return sendJson(response, 200, library);
  }

  throw Object.assign(new Error('接口不存在'), { statusCode: 404 });
}

async function serveStatic(request, response, pathname) {
  const decoded = decodeURIComponent(pathname);
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const filePath = path.normalize(path.join(PUBLIC_DIR, relative));
  if (filePath !== ROOT && !filePath.startsWith(`${ROOT}${path.sep}`)) {
    throw Object.assign(new Error('禁止访问'), { statusCode: 403 });
  }

  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
  }

  const ext = path.extname(filePath).toLowerCase();
  response.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache'
  });
  if (request.method === 'HEAD') return response.end();
  fs.createReadStream(filePath).pipe(response);
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (pathname.startsWith('/api/')) {
      await handleApi(request, response, pathname);
    } else if (request.method === 'GET' || request.method === 'HEAD') {
      await serveStatic(request, response, pathname);
    } else {
      throw Object.assign(new Error('不支持的请求方法'), { statusCode: 405 });
    }
  } catch (error) {
    if (!response.headersSent) sendError(response, error);
    else response.end();
  }
});

function lanAddresses() {
  const addresses = [];
  for (const nets of Object.values(os.networkInterfaces())) {
    for (const net of nets || []) {
      // 只取 IPv4，跳过内部回环和虚拟网卡的非常规地址段
      if (net.family === 'IPv4' && !net.internal && /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(net.address)) {
        addresses.push(net.address);
      }
    }
  }
  return [...new Set(addresses)];
}

server.listen(PORT, HOST, () => {
  console.log(`Folio Mist 已启动`);
  console.log(`本机访问:   http://localhost:${PORT}`);
  for (const address of lanAddresses()) {
    console.log(`局域网访问: http://${address}:${PORT}`);
  }
  console.log(`书库根目录: ${DATA_DIR}（按访客隔离：data/users/<访客ID>/）`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
