'use strict';

const zlib = require('zlib');
const XLSX = require('xlsx');

const MAX_CHARS = 20000;
const HEX_PREVIEW_BYTES = 512;

const SHEET_EXTENSIONS = ['xlsx', 'xls', 'xlsm', 'xltx', 'xlsb', 'ods'];
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'tif', 'tiff', 'heic', 'avif'];

function cleanText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch (e) { return ''; }
    })
    .replace(/&#(\d+);/g, (m, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)); } catch (e) { return ''; }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

// 通用 ZIP 读取：filter 用于只解压需要的条目，避免大文件全部解压
function unzipEntries(buffer, filter) {
  const entries = {};
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66000); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('文件不是有效的 ZIP 压缩格式');
  const count = Math.min(buffer.readUInt16LE(eocd + 10), 5000);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen).replace(/\\/g, '/');
    const wanted = typeof filter === 'function' ? filter(name) : true;
    if (wanted && localOffset + 30 <= buffer.length) {
      const lNameLen = buffer.readUInt16LE(localOffset + 26);
      const lExtraLen = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + lNameLen + lExtraLen;
      const raw = buffer.subarray(start, Math.min(buffer.length, start + compSize));
      try {
        entries[name] = method === 0 ? raw : zlib.inflateRawSync(raw);
      } catch (e) {
        // 单个条目解压失败不影响其他条目
      }
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function truncate(text, label) {
  const value = String(text || '');
  return {
    text: value.slice(0, MAX_CHARS),
    note: value.length > MAX_CHARS ? label + '较长，仅提取了前 ' + MAX_CHARS + ' 个字符。' : ''
  };
}

// ===== Office Open XML =====
function extractDocx(buffer) {
  const files = unzipEntries(buffer, name => name === 'word/document.xml');
  const xmlBuf = files['word/document.xml'];
  if (!xmlBuf) throw new Error('Word 文档中未找到正文内容');
  let xml = xmlBuf.toString('utf8');
  xml = xml
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<w:cr[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(xml);
}

function extractPptx(buffer) {
  const files = unzipEntries(buffer, name => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  const names = Object.keys(files)
    .filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => {
      const na = parseInt((a.match(/slide(\d+)\.xml$/) || [])[1], 10) || 0;
      const nb = parseInt((b.match(/slide(\d+)\.xml$/) || [])[1], 10) || 0;
      return na - nb;
    });
  if (!names.length) throw new Error('演示文稿中未找到幻灯片内容');
  const slides = [];
  for (let i = 0; i < names.length; i++) {
    const xml = files[names[i]].toString('utf8');
    const paragraphs = [];
    const blocks = xml.split(/<\/a:p>/);
    for (const block of blocks) {
      let text = '';
      const re = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g;
      let m;
      while ((m = re.exec(block))) text += decodeXmlEntities(m[1]);
      if (text.trim()) paragraphs.push(text.trim());
    }
    if (paragraphs.length) slides.push('【第 ' + (i + 1) + ' 页】\n' + paragraphs.join('\n'));
  }
  return slides.join('\n\n');
}

// ===== PDF =====
function decodePdfLiteral(raw) {
  return raw.replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r?\n)/g, (m, code) => {
    if (/^[0-7]+$/.test(code)) return String.fromCharCode(parseInt(code, 8));
    if (code === 'n') return '\n';
    if (code === 'r') return '\r';
    if (code === 't') return '\t';
    if (code === 'b' || code === 'f') return '';
    if (code === '\n' || code === '\r\n') return '';
    return code;
  });
}

function pdfHexToString(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  if (!clean) return '';
  const bytes = [];
  for (let i = 0; i + 1 < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
  if (bytes.length > 1 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return out;
  }
  return Buffer.from(bytes).toString('latin1');
}

function pdfTextFromStream(content) {
  const lines = [];
  const blocks = content.match(/BT[\s\S]*?ET/g) || [];
  for (const block of blocks) {
    let text = '';
    const pattern = /\(((?:\\.|[^\\()])*)\)|<([0-9a-fA-F\s]+)>/g;
    let m;
    while ((m = pattern.exec(block))) {
      if (m[1] != null) text += decodePdfLiteral(m[1]);
      else text += pdfHexToString(m[2]);
    }
    text = text.replace(/[ \t]+/g, ' ').trim();
    if (text) lines.push(text);
  }
  return lines.join('\n');
}

function extractPdf(buffer) {
  const source = buffer.toString('latin1');
  const chunks = [];
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(source))) {
    const start = m.index + m[0].length;
    const end = source.indexOf('endstream', start);
    if (end < 0) break;
    const dict = source.slice(Math.max(0, m.index - 500), m.index);
    if (/\/Subtype\s*\/Image/.test(dict)) {
      re.lastIndex = end + 9;
      continue;
    }
    let data = null;
    if (/FlateDecode/.test(dict)) {
      let stop = end;
      while (stop > start && (buffer[stop - 1] === 10 || buffer[stop - 1] === 13 || buffer[stop - 1] === 32)) stop--;
      const raw = buffer.subarray(start, stop);
      try { data = zlib.inflateSync(raw); } catch (e) {
        try { data = zlib.inflateRawSync(raw); } catch (e2) { data = null; }
      }
    } else if (!/\/Filter/.test(dict)) {
      data = buffer.subarray(start, end);
    }
    if (data) {
      const content = data.toString('latin1');
      if (content.indexOf('BT') >= 0) chunks.push(pdfTextFromStream(content));
    }
    re.lastIndex = end + 9;
  }
  return chunks.filter(Boolean).join('\n');
}

// ===== 表格（xlsx/xls/xlsb/ods 等统一交由 SheetJS）=====
function extractXlsx(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const names = Array.isArray(wb.SheetNames) ? wb.SheetNames : [];
  const parts = [];
  let truncated = false;
  for (const name of names.slice(0, 8)) {
    const sheet = wb.Sheets[name];
    if (!sheet) continue;
    let csv = '';
    try {
      csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
    } catch (e) {
      continue;
    }
    const lines = csv.split(/\r?\n/).filter(line => line.trim());
    if (!lines.length) continue;
    const kept = lines.slice(0, 300);
    if (kept.length < lines.length) truncated = true;
    parts.push('【工作表：' + name + '】\n' + kept.join('\n'));
    const size = parts.join('\n\n').length;
    if (size > MAX_CHARS) { truncated = true; break; }
  }
  return { text: parts.join('\n\n'), note: truncated ? '表格较大，仅提取了前 8 个工作表、每个工作表前 300 行。' : '' };
}

// ===== OpenDocument（odt/ods/odp）=====
function extractOdf(buffer) {
  const files = unzipEntries(buffer, name => name === 'content.xml');
  const xmlBuf = files['content.xml'];
  if (!xmlBuf) throw new Error('未在文档中找到正文内容');
  let xml = xmlBuf.toString('utf8');
  xml = xml
    .replace(/<text:tab[^>]*\/>/g, '\t')
    .replace(/<text:line-break[^>]*\/>/g, '\n')
    .replace(/<text:s[^>]*\/>/g, ' ')
    .replace(/<\/text:p>/g, '\n')
    .replace(/<\/text:h>/g, '\n')
    .replace(/<\/table:table-cell>/g, '\t')
    .replace(/<\/table:table-row>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(xml);
}

// ===== EPUB 电子书 =====
function extractEpub(buffer) {
  const files = unzipEntries(buffer, name => /\.(x?html?|xhtml)$/i.test(name));
  const names = Object.keys(files).sort();
  const parts = [];
  for (const name of names) {
    let html = files[name].toString('utf8');
    html = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
    const text = cleanText(decodeXmlEntities(html));
    if (text) parts.push(text);
    if (parts.join('\n\n').length > MAX_CHARS) break;
  }
  if (!parts.length) throw new Error('电子书中未找到文字内容');
  return parts.join('\n\n');
}

// ===== RTF =====
function extractRtf(buffer) {
  let source = decodeTextBuffer(buffer);
  source = source.replace(/\\'([0-9a-fA-F]{2})/g, (m, hex) => {
    const code = parseInt(hex, 16);
    return code >= 0x20 ? String.fromCharCode(code) : '';
  });
  source = source.replace(/\\u(-?\d+)\s?\??/g, (m, num) => {
    let code = parseInt(num, 10);
    if (code < 0) code += 65536;
    try { return String.fromCharCode(code); } catch (e) { return ''; }
  });
  source = source
    .replace(/\\par[d]?\b/g, '\n')
    .replace(/\\line\b/g, '\n')
    .replace(/\\tab\b/g, '\t')
    .replace(/\\[a-zA-Z]+-?\d*\s?/g, '')
    .replace(/\\[^a-zA-Z\n]/g, '')
    .replace(/[{}]/g, '');
  return source;
}

// ===== 旧版二进制 Office（doc/ppt）=====
function isReadableCodeUnit(code) {
  return (code >= 0x20 && code <= 0x7e) ||
    code === 0x09 || code === 0x0a || code === 0x0d ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef);
}

function extractLegacyBinary(buffer) {
  const parts = [];
  const seen = new Set();
  const pushRun = (run) => {
    const text = run.trim();
    if (text.length < 4 || seen.has(text)) return;
    seen.add(text);
    parts.push(text);
  };
  // UTF-16LE 文本段（旧版 Office 中文通常以 UTF-16LE 存储）
  let run = '';
  for (let i = 0; i + 1 < buffer.length; i += 2) {
    const code = buffer.readUInt16LE(i);
    if (isReadableCodeUnit(code)) run += String.fromCharCode(code);
    else { pushRun(run); run = ''; }
    if (parts.length > 4000) break;
  }
  pushRun(run);
  // 单字节 ANSI/ASCII 文本段
  run = '';
  for (let i = 0; i < buffer.length; i++) {
    const byte = buffer[i];
    if ((byte >= 0x20 && byte <= 0x7e) || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
      run += String.fromCharCode(byte);
    } else {
      pushRun(run);
      run = '';
    }
    if (parts.length > 6000) break;
  }
  pushRun(run);
  return parts.join('\n');
}

// ===== 编码探测与二进制兜底 =====
function decodeTextBuffer(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8');
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    try { return new TextDecoder('utf-16le').decode(buffer.subarray(2)); } catch (e) {}
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    try { return new TextDecoder('utf-16be').decode(buffer.subarray(2)); } catch (e) {}
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (e) {}
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch (e) {}
  return buffer.toString('utf8');
}

function looksBinary(buffer) {
  const sample = buffer.subarray(0, 4096);
  if (!sample.length) return false;
  let nul = 0;
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) nul++;
  }
  return (nul / sample.length) > 0.02;
}

function buildHexPreview(buffer) {
  const bytes = buffer.subarray(0, HEX_PREVIEW_BYTES);
  const lines = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const row = bytes.subarray(offset, offset + 16);
    const hex = Array.prototype.map.call(row, b => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.prototype.map.call(row, b => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.')).join('');
    lines.push(offset.toString(16).padStart(8, '0') + '  ' + hex.padEnd(47, ' ') + '  |' + ascii + '|');
  }
  return lines.join('\n');
}

function hasTextBom(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return true;
  if (buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))) return true;
  return false;
}

function extractPlainOrBinary(buffer, ext) {
  // 带 BOM 的 UTF-16 文本含大量 0 字节，需先于二进制判定处理
  if (hasTextBom(buffer) || !looksBinary(buffer)) {
    const text = cleanText(decodeTextBuffer(buffer));
    if (text) return { text: text, note: '' };
  }
  return {
    text: '【只读十六进制预览，前 ' + HEX_PREVIEW_BYTES + ' 字节】\n' + buildHexPreview(buffer),
    note: '该文件（.' + (ext || '未知') + '）属于二进制格式，AI 只能查看只读预览，不会直接改写二进制文件。如需修改请使用对应专业软件。'
  };
}

function extractFile(payload) {
  const name = String((payload && payload.name) || '').slice(0, 200);
  const buffer = payload && Buffer.isBuffer(payload.buffer) ? payload.buffer : Buffer.alloc(0);
  if (!buffer.length) throw new Error('文件为空');
  const ext = (name.split('.').pop() || '').toLowerCase();

  if (SHEET_EXTENSIONS.indexOf(ext) >= 0) {
    const result = extractXlsx(buffer);
    return truncate(cleanText(result.text), '表格');
  }
  if (ext === 'docx') {
    return truncate(cleanText(extractDocx(buffer)), '文档');
  }
  if (ext === 'pptx') {
    return truncate(cleanText(extractPptx(buffer)), '演示文稿');
  }
  if (ext === 'pdf') {
    const text = cleanText(extractPdf(buffer));
    const note = text.replace(/\s/g, '').length < 20
      ? '没有从 PDF 中提取到可用文字，可能是扫描版 PDF（图片型），当前无法识别其内容。'
      : '';
    const result = truncate(text, '文档');
    if (note) result.note = note;
    return result;
  }
  if (ext === 'odt' || ext === 'ods' || ext === 'odp' || ext === 'odg') {
    return truncate(cleanText(extractOdf(buffer)), '文档');
  }
  if (ext === 'epub') {
    return truncate(cleanText(extractEpub(buffer)), '电子书');
  }
  if (ext === 'rtf') {
    return truncate(cleanText(extractRtf(buffer)), '文档');
  }
  if (ext === 'doc' || ext === 'ppt') {
    const text = cleanText(extractLegacyBinary(buffer));
    if (!text) {
      return { text: '', note: '未能从旧版 .' + ext + ' 文件中提取到可读文字，建议另存为 .' + (ext === 'doc' ? 'docx' : 'pptx') + ' 后重试。' };
    }
    const result = truncate(text, '文档');
    result.note = '旧版二进制文档只能提取可读文字片段，版式与部分内容可能丢失；建议另存为新格式后获得更完整的识别效果。';
    return result;
  }
  if (IMAGE_EXTENSIONS.indexOf(ext) >= 0) {
    return { text: '', note: '图片文件需要由支持视觉的模型直接识别，请切换到支持图片的模型后重试。' };
  }
  return extractPlainOrBinary(buffer, ext);
}

module.exports = { extractFile };
