(function () {
  'use strict';

  var STORAGE_KEY = 'class-service-ai-chats-v1';
  var MAX_HISTORY = 30;
  var MAX_ATTACHMENTS = 6;
  var MAX_ATTACH_SIZE = 20 * 1024 * 1024;
  var MAX_TOTAL_ATTACH = 30 * 1024 * 1024;
  var MAX_TEXT_CHARS = 16000;
  var TEXT_EXTENSIONS = ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx', 'vue', 'svelte', 'py', 'java', 'kt', 'kts', 'c', 'h', 'cpp', 'cc', 'hpp', 'cs', 'go', 'rs', 'php', 'rb', 'swift', 'dart', 'lua', 'r', 'pl', 'sql', 'log', 'bat', 'cmd', 'ps1', 'sh', 'tex', 'diff', 'patch', 'gradle', 'gitignore', 'svg', 'text'];

  var AI = {
    initialized: false,
    messages: [],
    history: [],
    conversationId: null,
    config: null,
    editingProviderId: null,
    busy: false,
    requestId: '',
    pendingConfirm: null,
    typing: false,
    attachments: [],
    attachBusy: 0,
    els: {}
  };

  var AGENT = {
    mode: 'chat',
    enabled: false,
    license: null,
    workspace: '',
    name: '',
    tree: [],
    expanded: {},
    tabs: [],
    activePath: '',
    files: {},
    messages: [],
    busy: false,
    requestId: '',
    editing: false,
    applied: {},
    discarded: {},
    view: 'home',
    tasks: [],
    autoApprove: true,
    artifacts: [],
    currentTaskTitle: '',
    attachments: []
  };

  var FA = {
    ready: false,
    status: null,
    diagnosing: false,
    busy: false,
    requestId: '',
    messages: [],
    toolEvents: []
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function extOf(name) {
    var parts = String(name || '').split('.');
    return parts.length > 1 ? parts.pop().toLowerCase() : '';
  }

  function formatSize(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function formatTime(value) {
    var d = new Date(Number(value) || Date.now());
    try {
      return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    } catch (e) {
      return '';
    }
  }

  function isImageFile(file) {
    var ext = extOf(file.name);
    if (ext === 'svg') return false;
    return /^image\//i.test(file.type || '') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].indexOf(ext) >= 0;
  }

  function isTextFile(file) {
    var ext = extOf(file.name);
    var mime = String(file.type || '').toLowerCase();
    return TEXT_EXTENSIONS.indexOf(ext) >= 0 || /^text\//.test(mime) || /json|xml|javascript/.test(mime);
  }

  function readAsDataURL(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error('读取文件失败')); };
      reader.readAsDataURL(file);
    });
  }

  function readAsText(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error('读取文件失败')); };
      reader.readAsText(file, 'utf-8');
    });
  }

  function readAsBase64(file) {
    return readAsDataURL(file).then(function (url) {
      var idx = url.indexOf(',');
      return idx >= 0 ? url.slice(idx + 1) : '';
    });
  }

  function loadImageElement(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('图片格式无法识别')); };
      img.src = src;
    });
  }

  function canvasDataUrl(img, maxSide, mime, quality) {
    var w0 = img.naturalWidth || img.width || 1;
    var h0 = img.naturalHeight || img.height || 1;
    var scale = Math.min(1, maxSide / Math.max(w0, h0));
    var w = Math.max(1, Math.round(w0 * scale));
    var h = Math.max(1, Math.round(h0 * scale));
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    if (!ctx) return '';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    try { return canvas.toDataURL(mime, quality); } catch (e) { return ''; }
  }

  async function prepareImage(file) {
    var original = await readAsDataURL(file);
    var img = await loadImageElement(original);
    var longSide = Math.max(img.naturalWidth || 0, img.naturalHeight || 0);
    var supported = /^image\/(png|jpe?g|webp|gif)$/i.test(file.type || '');
    var sendUrl = original;
    if (!supported || longSide > 1800 || file.size > 2 * 1024 * 1024) {
      var png = supported && /png/i.test(file.type || '');
      var compressed = canvasDataUrl(img, 1600, png ? 'image/png' : 'image/jpeg', png ? undefined : 0.86);
      if (compressed) sendUrl = compressed;
    }
    var thumb = canvasDataUrl(img, 240, 'image/jpeg', 0.72) || sendUrl;
    return { kind: 'image', dataUrl: sendUrl, thumb: thumb };
  }

  async function prepareAttachment(file) {
    var ext = extOf(file.name);
    if (isImageFile(file)) return prepareImage(file);
    if (isTextFile(file)) {
      var raw = await readAsText(file);
      // UTF-8 读取出现乱码时交给主进程按 BOM/GBK 重新探测编码
      if (raw.indexOf('\ufffd') < 0) {
        if (!raw.trim()) throw new Error('文件内容为空');
        return {
          kind: 'file',
          text: raw.slice(0, MAX_TEXT_CHARS),
          note: raw.length > MAX_TEXT_CHARS ? '文本较长，仅发送前 ' + MAX_TEXT_CHARS + ' 个字符。' : ''
        };
      }
    }
    // 其余文件（Office、PDF、旧版文档、二进制等）统一由主进程解析，二进制只返回只读预览
    if (!window.electronAPI || !window.electronAPI.aiExtractFile) {
      throw new Error('当前环境无法解析 ' + (ext ? ext.toUpperCase() : '该') + ' 文件');
    }
    var result = await window.electronAPI.aiExtractFile({
      name: file.name,
      mime: file.type || '',
      data: await readAsBase64(file)
    });
    if (!result || !result.success) throw new Error((result && result.error) || '解析文件失败');
    var text = String(result.text || '');
    var note = String(result.note || '');
    if (!text.trim()) throw new Error(note || '没有从文件中提取到文字');
    return { kind: 'file', text: text.slice(0, MAX_TEXT_CHARS), note: note };
  }

  function addFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    var room = MAX_ATTACHMENTS - AI.attachments.length;
    if (room <= 0) {
      setStatus('最多添加 ' + MAX_ATTACHMENTS + ' 个附件。', true);
      return;
    }
    if (files.length > room) {
      files = files.slice(0, room);
      setStatus('最多添加 ' + MAX_ATTACHMENTS + ' 个附件，已忽略多余文件。', true);
    }
    var total = 0;
    for (var i = 0; i < AI.attachments.length; i++) total += Number(AI.attachments[i].size) || 0;
    AI.attachBusy++;
    updateComposer();
    processFiles(files, total).catch(function (e) {
      setStatus(e && e.message ? e.message : '读取附件失败', true);
    }).then(function () {
      AI.attachBusy = Math.max(0, AI.attachBusy - 1);
      updateComposer();
    });
  }

  async function processFiles(files, startTotal) {
    var total = startTotal;
    var hadError = false;
    setStatus('正在读取附件…', false);
    for (var i = 0; i < files.length; i++) {
      var file = files[i];
      if (total + file.size > MAX_TOTAL_ATTACH) {
        setStatus('附件总大小不能超过 30MB。', true);
        hadError = true;
        continue;
      }
      var item = {
        id: 'att-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        kind: 'file',
        name: file.name || '未命名文件',
        mime: file.type || '',
        size: file.size || 0,
        status: 'reading',
        dataUrl: '',
        thumb: '',
        text: '',
        note: '',
        error: ''
      };
      if (item.size > MAX_ATTACH_SIZE) {
        item.status = 'error';
        item.error = '文件超过 20MB';
        AI.attachments.push(item);
        renderAttachments();
        hadError = true;
        continue;
      }
      AI.attachments.push(item);
      total += item.size;
      renderAttachments();
      try {
        var prepared = await prepareAttachment(file);
        item.kind = prepared.kind || 'file';
        item.dataUrl = prepared.dataUrl || '';
        item.thumb = prepared.thumb || '';
        item.text = prepared.text || '';
        item.note = prepared.note || '';
        item.status = 'ready';
      } catch (e) {
        item.status = 'error';
        item.error = e && e.message ? e.message : '读取失败';
        setStatus(item.name + '：' + item.error, true);
        hadError = true;
      }
      renderAttachments();
      updateComposer();
    }
    if (!hadError) setStatus('', false);
  }

  function renderAttachments() {
    var host = AI.els.attachments;
    if (!host) return;
    if (!AI.attachments.length) {
      host.innerHTML = '';
      host.classList.remove('show');
      return;
    }
    host.classList.add('show');
    var html = '';
    for (var i = 0; i < AI.attachments.length; i++) {
      var a = AI.attachments[i];
      var ext = extOf(a.name);
      var sub = a.status === 'reading'
        ? '正在读取…'
        : (a.status === 'error' ? a.error : formatSize(a.size) + (a.kind === 'image' ? ' · 图片' : ' · 已提取文字'));
      html += '<div class="aw-att ' + (a.kind === 'image' ? 'image' : 'file') + ' ' + escapeHtml(a.status) + '" data-id="' + escapeHtml(a.id) + '" title="' + escapeHtml(a.note || a.name) + '">';
      if (a.kind === 'image' && a.thumb) {
        html += '<span class="aw-att-thumb"><img src="' + escapeHtml(a.thumb) + '" alt=""></span>';
      } else {
        html += '<span class="aw-att-icon">' + escapeHtml((ext || 'FILE').slice(0, 4).toUpperCase()) + '</span>';
      }
      html += '<span class="aw-att-meta"><b>' + escapeHtml(a.name) + '</b><small>' + escapeHtml(sub) + '</small></span>';
      html += '<button type="button" class="aw-att-x" data-del="' + escapeHtml(a.id) + '" title="移除附件">×</button>';
      html += '</div>';
    }
    host.innerHTML = html;
  }

  function removeAttachment(id) {
    AI.attachments = AI.attachments.filter(function (a) { return a.id !== id; });
    renderAttachments();
    updateComposer();
  }

  function attachmentForStorage(a) {
    return {
      kind: a.kind === 'image' ? 'image' : 'file',
      name: a.name || '',
      mime: a.mime || '',
      size: a.size || 0,
      thumb: a.thumb || '',
      text: a.text ? String(a.text).slice(0, 4000) : '',
      note: a.note || '',
      omitted: a.kind === 'image' && !a.thumb
    };
  }

  function attachmentForDisplay(a) {
    return {
      kind: a.kind === 'image' ? 'image' : 'file',
      name: a.name || '',
      mime: a.mime || '',
      size: a.size || 0,
      thumb: a.thumb || '',
      text: a.text || '',
      note: a.note || '',
      dataUrl: '',
      omitted: a.omitted === true
    };
  }

  function attachmentHtml(atts) {
    if (!Array.isArray(atts) || !atts.length) return '';
    var photos = '';
    var docs = '';
    for (var i = 0; i < atts.length; i++) {
      var a = atts[i] || {};
      if (a.kind === 'image') {
        var src = a.thumb || a.dataUrl;
        if (src) {
          photos += '<button type="button" class="ai-att-photo" data-full="' + escapeHtml(a.dataUrl || src) + '" title="' + escapeHtml(a.name) + '">' +
            '<img src="' + escapeHtml(src) + '" alt="">' +
            '<span class="ai-att-name">' + escapeHtml(a.name) + '</span></button>';
        } else {
          photos += '<div class="ai-att-photo missing"><span class="ai-att-photo-ico">IMG</span><span class="ai-att-name">' + escapeHtml(a.name) + '</span></div>';
        }
      } else {
        var ext = extOf(a.name);
        docs += '<div class="ai-att-doc"><span class="ai-att-doc-ico">' + escapeHtml((ext || 'FILE').slice(0, 4).toUpperCase()) + '</span>' +
          '<span class="ai-att-doc-meta"><b>' + escapeHtml(a.name) + '</b><small>' + escapeHtml(formatSize(a.size)) + ' · ' + (a.text ? '已读取' : '仅文件信息') + '</small></span></div>';
      }
    }
    return '<div class="ai-att-grid">' + photos + docs + '</div>';
  }

  function buildMessageContent(msg, includeImages) {
    var text = String(msg.content || '').trim();
    var atts = Array.isArray(msg.attachments) ? msg.attachments : [];
    var blocks = [];
    var images = [];
    for (var i = 0; i < atts.length; i++) {
      var a = atts[i] || {};
      if (a.kind === 'image') images.push(a);
      else if (a.kind === 'file' && a.text) blocks.push('【附件：' + (a.name || '文件') + '】' + (a.note ? '（' + a.note + '）\n' : '\n') + a.text);
    }
    if (images.length && includeImages && images.some(function (item) { return item.dataUrl; })) {
      var allText = [];
      if (text) allText.push(text);
      if (blocks.length) allText.push(blocks.join('\n\n'));
      var parts = [{ type: 'text', text: allText.join('\n\n') || '请查看我发送的图片。' }];
      for (var j = 0; j < images.length; j++) {
        if (images[j].dataUrl) parts.push({ type: 'image_url', image_url: { url: images[j].dataUrl } });
      }
      return parts;
    }
    if (images.length) {
      blocks.push('【图片：' + images.map(function (item) { return item.name || '图片'; }).join('、') + '】' +
        (includeImages ? '' : '历史消息中的图片原图未再次发送。'));
    }
    return [text].concat(blocks).filter(Boolean).join('\n\n');
  }

  function openLightbox(src) {
    if (!src || !AI.els.lightbox || !AI.els.lightboxImg) return;
    AI.els.lightboxImg.src = src;
    AI.els.lightbox.classList.remove('hidden');
  }

  function closeLightbox() {
    if (!AI.els.lightbox) return;
    AI.els.lightbox.classList.add('hidden');
    if (AI.els.lightboxImg) AI.els.lightboxImg.removeAttribute('src');
  }

  function formatInlineText(text) {
    var out = escapeHtml(text);
    out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
    return out;
  }

  function mathHtml(expr, display) {
    var text = String(expr || '').trim();
    if (!text) return '';
    if (window.katex && typeof window.katex.renderToString === 'function') {
      try {
        return window.katex.renderToString(text, {
          displayMode: display === true,
          throwOnError: false,
          strict: 'ignore',
          trust: false,
          output: 'html'
        });
      } catch (e) {}
    }
    return '<code class="ai-math-raw">' + escapeHtml(text) + '</code>';
  }

  function inlineMarkdown(text) {
    var source = String(text || '');
    var pattern = /(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\))/g;
    var out = '';
    var last = 0;
    var match;
    while ((match = pattern.exec(source))) {
      if (match.index > last) out += formatInlineText(source.slice(last, match.index));
      var token = match[0];
      var display = token.slice(0, 2) === '$$' || token.slice(0, 2) === '\\[';
      var expr;
      if (token.slice(0, 2) === '$$') expr = token.slice(2, -2);
      else if (token.charAt(0) === '$') expr = token.slice(1, -1);
      else expr = token.slice(2, -2);
      var html = mathHtml(expr, display);
      out += display ? '<span class="ai-math-block">' + html + '</span>' : html;
      last = match.index + token.length;
    }
    out += formatInlineText(source.slice(last));
    return out;
  }

  function markdownToHtml(text) {
    var lines = String(text || '').split(/\r?\n/);
    var html = [];
    var code = [];
    var inCode = false;
    var mathBlock = null;
    var listType = '';
    function closeList() {
      if (listType) {
        html.push('</' + listType + '>');
        listType = '';
      }
    }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (mathBlock) {
        var closeAt = line.indexOf(mathBlock.close);
        if (closeAt !== -1) {
          if (line.slice(0, closeAt).trim()) mathBlock.lines.push(line.slice(0, closeAt));
          html.push('<div class="ai-math-block">' + mathHtml(mathBlock.lines.join('\n'), true) + '</div>');
          var mathTail = line.slice(closeAt + mathBlock.close.length);
          mathBlock = null;
          if (mathTail.trim()) {
            closeList();
            html.push('<p>' + inlineMarkdown(mathTail) + '</p>');
          }
        } else {
          mathBlock.lines.push(line);
        }
        continue;
      }
      if (/^```/.test(line)) {
        if (inCode) {
          html.push('<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>');
          code = [];
          inCode = false;
        } else {
          closeList();
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        code.push(line);
        continue;
      }
      var displayStart = line.match(/^\s*(\$\$|\\\[)(.*)$/);
      if (displayStart) {
        closeList();
        var closeToken = displayStart[1] === '$$' ? '$$' : '\\]';
        var rest = displayStart[2] || '';
        var endAt = rest.indexOf(closeToken);
        if (endAt !== -1) {
          var expr = rest.slice(0, endAt);
          var after = rest.slice(endAt + closeToken.length);
          if (expr.trim()) html.push('<div class="ai-math-block">' + mathHtml(expr, true) + '</div>');
          if (after.trim()) html.push('<p>' + inlineMarkdown(after) + '</p>');
        } else {
          mathBlock = { lines: rest.trim() ? [rest] : [], close: closeToken };
        }
        continue;
      }
      if (/^\s*$/.test(line)) {
        closeList();
        continue;
      }
      var heading = line.match(/^(#{1,3})\s+(.+)$/);
      if (heading) {
        closeList();
        var level = heading[1].length;
        html.push('<h' + level + '>' + inlineMarkdown(heading[2]) + '</h' + level + '>');
        continue;
      }
      var ul = line.match(/^\s*[-*]\s+(.+)$/);
      if (ul) {
        if (listType !== 'ul') {
          closeList();
          html.push('<ul>');
          listType = 'ul';
        }
        html.push('<li>' + inlineMarkdown(ul[1]) + '</li>');
        continue;
      }
      var ol = line.match(/^\s*\d+\.\s+(.+)$/);
      if (ol) {
        if (listType !== 'ol') {
          closeList();
          html.push('<ol>');
          listType = 'ol';
        }
        html.push('<li>' + inlineMarkdown(ol[1]) + '</li>');
        continue;
      }
      closeList();
      html.push('<p>' + inlineMarkdown(line) + '</p>');
    }
    if (inCode) html.push('<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>');
    if (mathBlock) html.push('<div class="ai-math-block">' + mathHtml(mathBlock.lines.join('\n'), true) + '</div>');
    closeList();
    return html.join('');
  }

  function loadHistory() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      var data = raw ? JSON.parse(raw) : [];
      AI.history = Array.isArray(data) ? data.filter(function (item) {
        return item && item.id && Array.isArray(item.messages);
      }) : [];
    } catch (e) {
      AI.history = [];
    }
  }

  function saveHistory() {
    try {
      AI.history = AI.history.slice(0, MAX_HISTORY);
      var json = JSON.stringify(AI.history);
      if (json.length > 3500000) {
        for (var i = 5; i < AI.history.length; i++) {
          var list = AI.history[i] && AI.history[i].messages;
          if (!Array.isArray(list)) continue;
          for (var j = 0; j < list.length; j++) {
            var atts = list[j] && list[j].attachments;
            if (!Array.isArray(atts)) continue;
            for (var k = 0; k < atts.length; k++) {
              atts[k].text = '';
              atts[k].thumb = '';
              atts[k].omitted = true;
            }
          }
        }
        json = JSON.stringify(AI.history);
      }
      localStorage.setItem(STORAGE_KEY, json);
    } catch (e) {}
  }

  function ensureConversation() {
    if (!AI.conversationId) {
      AI.conversationId = 'ai-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    }
    return AI.conversationId;
  }

  function currentTitle() {
    var firstUser = null;
    for (var i = 0; i < AI.messages.length; i++) {
      if (AI.messages[i].role === 'user') {
        firstUser = AI.messages[i];
        break;
      }
    }
    if (!firstUser) return '新对话';
    if (!firstUser.content) {
      var firstAtt = Array.isArray(firstUser.attachments) && firstUser.attachments[0];
      if (firstAtt) return (firstAtt.kind === 'image' ? '[图片] ' : '[文件] ') + (firstAtt.name || '');
      return '新对话';
    }
    return firstUser.content.replace(/\s+/g, ' ').slice(0, 26) || '新对话';
  }

  function saveCurrentConversation() {
    if (!AI.messages.length) return;
    if (AI.config && AI.config.saveHistory === false) return;
    var id = ensureConversation();
    var title = currentTitle();
    var kept = AI.messages.filter(function (m) {
      return m.role === 'user' || m.content || m.reasoning || (Array.isArray(m.toolEvents) && m.toolEvents.length);
    });
    if (!kept.length) return;
    var entry = {
      id: id,
      title: title,
      updatedAt: Date.now(),
      messages: kept.slice(-100).map(function (m) {
        return {
          role: m.role,
          content: m.content || '',
          reasoning: m.reasoning || '',
          at: m.at || 0,
          toolEvents: Array.isArray(m.toolEvents) ? m.toolEvents.slice(-12) : [],
          error: m.error === true,
          attachments: Array.isArray(m.attachments) ? m.attachments.map(attachmentForStorage) : []
        };
      })
    };
    var idx = -1;
    for (var i = 0; i < AI.history.length; i++) {
      if (AI.history[i].id === id) { idx = i; break; }
    }
    if (idx >= 0) AI.history.splice(idx, 1);
    AI.history.unshift(entry);
    saveHistory();
    renderConversationList();
    updateTitle();
  }

  function updateTitle() {
    if (AI.els.title) AI.els.title.textContent = AI.messages.length ? currentTitle() : '新对话';
    if (AI.els.subtitle) {
      if (AI.messages.length) {
        AI.els.subtitle.textContent = '对话保存在本机，API 费用由你自己的账号承担';
      } else if (AI.config && AI.config.apiKeySet) {
        AI.els.subtitle.textContent = (AI.config.model || 'AI') + (AI.config.allowData ? ' · 已允许数据访问' : ' · 仅聊天模式');
      } else {
        AI.els.subtitle.textContent = '尚未配置 API Key，请先打开右上角「设置」';
      }
    }
  }

  function renderConversationList() {
    var host = AI.els.convList;
    if (!host) return;
    if (!AI.history.length) {
      host.innerHTML = '<div class="ai-conv-empty">还没有历史对话</div>';
      return;
    }
    var html = '';
    for (var i = 0; i < AI.history.length; i++) {
      var c = AI.history[i];
      html += '<div class="ai-conv-item' + (c.id === AI.conversationId ? ' active' : '') + '" data-id="' + escapeHtml(c.id) + '">' +
        '<span class="ai-conv-title">' + escapeHtml(c.title || '新对话') + '</span>' +
        '<button type="button" class="ai-conv-del" data-del="' + escapeHtml(c.id) + '" title="删除">×</button>' +
        '</div>';
    }
    host.innerHTML = html;
  }

  function toolChips(events) {
    if (!Array.isArray(events) || !events.length) return '';
    var html = '<div class="ai-tool-chips">';
    for (var i = 0; i < events.length; i++) {
      var e = events[i] || {};
      var status = e.status || 'done';
      html += '<span class="ai-tool-chip ' + escapeHtml(status) + '">' + escapeHtml(e.title || e.name || '工具') + '</span>';
    }
    return html + '</div>';
  }

  function messageHtml(msg) {
    var role = msg.role === 'user' ? 'user' : 'assistant';
    var avatar = role === 'user' ? '我' : 'AI';
    var body = msg.content ? markdownToHtml(msg.content) : '';
    var thinkLive = !!msg.reasoning && msg.typing === true && (Date.now() - (msg._thinkAt || 0) < 1400);
    var thinking = msg.reasoning
      ? '<details class="ai-thinking' + (thinkLive ? ' is-live' : '') + '" open><summary>' +
        (thinkLive ? '<i class="ai-think-dot"></i>正在思考' : '思考过程') +
        '</summary><div class="ai-thinking-body">' + markdownToHtml(msg.reasoning) + '</div></details>'
      : '';
    if (!body && msg.typing) {
      body = '<span class="ai-typing"><i></i><i></i><i></i></span>';
    }
    var hasAtts = Array.isArray(msg.attachments) && msg.attachments.length > 0;
    var className = 'ai-msg ' + role + (msg.error ? ' error' : '') + (hasAtts ? ' has-atts' : '') + (msg._fresh ? ' fresh' : '');
    var time = AI.config && AI.config.showTimestamps && msg.at
      ? '<time class="ai-msg-time">' + escapeHtml(formatTime(msg.at)) + '</time>'
      : '';
    return '<div class="' + className + '">' +
      '<div class="ai-avatar">' + avatar + '</div>' +
      '<div class="ai-bubble">' + thinking + attachmentHtml(msg.attachments) + body + toolChips(msg.toolEvents) + time + '</div>' +
      '</div>';
  }

  function welcomeHtml() {
    return '<div class="ai-welcome">' +
      '<div class="aw-welcome-orb"><span class="ai-logo">AI</span><i class="aw-ring r1"></i><i class="aw-ring r2"></i></div>' +
      '<span class="aw-eyebrow">CLASS SERVICE AI</span>' +
      '<h3>你好，我是班级 AI 助手</h3>' +
      '<p>可以自由聊天，也可以让我读取班级数据；修改量化、成绩、作业或名单前，会先弹窗让你确认。</p>' +
      '<div class="ai-suggestions">' +
      '<button type="button" class="ai-suggestion" data-prompt="你能做什么？"><span class="aw-sg-icon">✦</span><span>你能做什么？</span></button>' +
      '<button type="button" class="ai-suggestion" data-prompt="读取当前班级概况，并告诉我有哪些数据。"><span class="aw-sg-icon">▤</span><span>读取当前班级概况</span></button>' +
      '<button type="button" class="ai-suggestion" data-prompt="你目前可以修改哪些数据？"><span class="aw-sg-icon">✎</span><span>你可以修改哪些数据？</span></button>' +
      '</div></div>';
  }

  function renderMessages() {
    var host = AI.els.messages;
    if (!host) return;
    if (!AI.messages.length) {
      host.innerHTML = welcomeHtml();
      return;
    }
    var html = '';
    for (var i = 0; i < AI.messages.length; i++) {
      html += messageHtml(AI.messages[i]);
    }
    var prevScroll = host.scrollTop;
    host.innerHTML = html;
    for (var j = 0; j < AI.messages.length; j++) delete AI.messages[j]._fresh;
    if (!AI.config || AI.config.autoScroll !== false) host.scrollTop = host.scrollHeight;
    else host.scrollTop = prevScroll;
  }

  // 把流式内容拆成「思考过程」和「正文」，思考过程边生成边显示
  function deriveStreamMessage(msg) {
    var raw = msg._raw || '';
    var parts = [];
    var body = raw.replace(/<(thinking|reasoning)>([\s\S]*?)<\/\1>/gi, function (match, tag, inner) {
      var value = String(inner || '').trim();
      if (value) parts.push(value);
      return '';
    });
    var open = body.search(/<(thinking|reasoning)>/i);
    if (open >= 0) {
      var tail = body.slice(open).replace(/<\/?(thinking|reasoning)>/gi, '').trim();
      if (tail) parts.push(tail);
      body = body.slice(0, open);
    }
    msg.content = body.trim();
    var native = msg._native || '';
    msg.reasoning = ([native].concat(parts).filter(Boolean)).join('\n\n');
  }

  function applyStreamChunk(msg, data) {
    if (!msg) return;
    var before = msg.reasoning || '';
    if (data.reasoning) msg._native = (msg._native || '') + data.reasoning;
    if (data.content) msg._raw = (msg._raw || '') + data.content;
    deriveStreamMessage(msg);
    if ((msg.reasoning || '').length > before.length) msg._thinkAt = Date.now();
  }

  function scheduleStreamRender(mode) {
    AI.streamMode = mode;
    if (AI.streamTimer) return;
    AI.streamTimer = setTimeout(function () {
      AI.streamTimer = null;
      if (AI.streamMode === 'agent') renderAgentMessages();
      else if (AI.streamMode === 'firstaid') renderFirstAidMessages();
      else renderMessages();
    }, 80);
  }

  function onStreamEvent(data) {
    if (!data || !data.requestId) return;
    if (data.mode === 'agent') {
      if (!AGENT.busy || AGENT.requestId !== data.requestId) return;
      var agentMsg = AGENT.messages[AGENT.messages.length - 1];
      if (!agentMsg || agentMsg.role !== 'assistant') return;
      applyStreamChunk(agentMsg, data);
      scheduleStreamRender('agent');
      return;
    }
    if (data.mode === 'firstaid') {
      if (!FA.busy || FA.requestId !== data.requestId) return;
      var faMsg = FA.messages[FA.messages.length - 1];
      if (!faMsg || faMsg.role !== 'assistant') return;
      applyStreamChunk(faMsg, data);
      scheduleStreamRender('firstaid');
      return;
    }
    if (!AI.busy || AI.requestId !== data.requestId) return;
    var msg = AI.messages[AI.messages.length - 1];
    if (!msg || msg.role !== 'assistant') return;
    applyStreamChunk(msg, data);
    scheduleStreamRender('chat');
  }

  function setStatus(text, isError) {
    var bar = AI.els.statusbar;
    if (!bar) return;
    bar.textContent = text || '';
    bar.classList.toggle('show', !!text);
    bar.classList.toggle('error', !!isError);
  }

  function updateComposer() {
    var busy = AI.busy || AI.attachBusy > 0;
    if (AI.els.send) AI.els.send.disabled = busy;
    if (AI.els.attach) AI.els.attach.disabled = busy;
    if (AI.els.stop) AI.els.stop.classList.toggle('hidden', !AI.busy);
    if (AI.els.input) AI.els.input.disabled = false;
  }

  function resizeInput() {
    var input = AI.els.input;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(150, Math.max(44, input.scrollHeight)) + 'px';
  }

  function appendUser(text, attachments) {
    var now = Date.now();
    AI.messages.push({ role: 'user', content: text, attachments: attachments || [], at: now, _fresh: true });
    AI.messages.push({ role: 'assistant', content: '', toolEvents: [], typing: true, at: now, _fresh: true });
    AI.typing = true;
    renderMessages();
    saveCurrentConversation();
  }

  function requestMessages() {
    var includeImages = {};
    var counted = 0;
    for (var k = AI.messages.length - 1; k >= 0; k--) {
      var candidate = AI.messages[k];
      if (candidate.role !== 'user' || !Array.isArray(candidate.attachments)) continue;
      if (!candidate.attachments.some(function (a) { return a && a.kind === 'image'; })) continue;
      includeImages[k] = true;
      counted++;
      if (counted >= 2) break;
    }
    var result = [];
    for (var i = 0; i < AI.messages.length; i++) {
      var m = AI.messages[i];
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (m.role === 'assistant') {
        if (m.content) result.push({ role: 'assistant', content: m.content });
        continue;
      }
      var content = buildMessageContent(m, includeImages[i] === true);
      if (!content || (typeof content === 'string' && !content.trim())) continue;
      result.push({ role: 'user', content: content });
    }
    return result;
  }

  async function sendMessage() {
    if (AI.busy) return;
    var input = AI.els.input;
    var text = input ? String(input.value || '').trim() : '';
    var readyAttachments = AI.attachments.filter(function (a) { return a.status === 'ready'; });
    if (AI.attachBusy > 0) {
      setStatus('正在读取附件，请稍候…', false);
      return;
    }
    if (!text && !readyAttachments.length) {
      if (AI.attachments.length) setStatus('请先移除无法读取的附件，或输入文字。', true);
      return;
    }
    if (!AI.config || !AI.config.apiKeySet) {
      setStatus('请先在 AI 设置中填写 API Key。', true);
      openConfig();
      return;
    }
    ensureConversation();
    input.value = '';
    resizeInput();
    appendUser(text, readyAttachments);
    AI.attachments = [];
    renderAttachments();
    AI.busy = true;
    AI.requestId = 'req-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    updateComposer();
    setStatus('AI 正在思考...', false);
    var assistant = AI.messages[AI.messages.length - 1];
    try {
      var result = await window.electronAPI.aiChat({
        requestId: AI.requestId,
        messages: requestMessages()
      });
      AI.typing = false;
      assistant.typing = false;
      if (result && result.success) {
        assistant.content = result.content || '已完成。';
        assistant.reasoning = result.reasoning || '';
        assistant.toolEvents = result.toolEvents || assistant.toolEvents || [];
        assistant.error = false;
        assistant._fresh = true;
        setStatus(result.toolEvents && result.toolEvents.length ? '已完成，本轮执行了 ' + result.toolEvents.length + ' 个操作。' : '', false);
      } else {
        assistant.content = (result && result.error) || '请求失败，请稍后重试。';
        assistant.error = true;
        assistant._fresh = true;
        setStatus((result && result.error) || '请求失败', true);
        if (result && result.needConfig) openConfig();
      }
    } catch (e) {
      AI.typing = false;
      assistant.typing = false;
      assistant.content = '请求失败：' + (e && e.message ? e.message : String(e));
      assistant.error = true;
      assistant._fresh = true;
      setStatus('请求失败，请检查网络或 API 设置。', true);
    } finally {
      AI.busy = false;
      AI.requestId = '';
      updateComposer();
      renderMessages();
      saveCurrentConversation();
      if (AI.els.input) AI.els.input.focus();
    }
  }

  function stopMessage() {
    if (!AI.busy || !AI.requestId) return;
    try { window.electronAPI.aiAbort(AI.requestId); } catch (e) {}
    setStatus('正在停止...', false);
  }

  function startNewChat() {
    if (AI.busy) return;
    saveCurrentConversation();
    AI.messages = [];
    AI.conversationId = null;
    AI.typing = false;
    renderMessages();
    renderConversationList();
    updateTitle();
    setStatus('', false);
    if (AI.els.input) AI.els.input.focus();
  }

  function clearChat() {
    if (AI.busy) return;
    if (!AI.messages.length) return;
    if (!window.confirm('清空当前对话？')) return;
    if (AI.conversationId) {
      AI.history = AI.history.filter(function (c) { return c.id !== AI.conversationId; });
      saveHistory();
    }
    AI.messages = [];
    AI.conversationId = null;
    AI.typing = false;
    renderMessages();
    renderConversationList();
    updateTitle();
    setStatus('', false);
  }

  function loadConversation(id) {
    if (AI.busy) return;
    saveCurrentConversation();
    var found = null;
    for (var i = 0; i < AI.history.length; i++) {
      if (AI.history[i].id === id) { found = AI.history[i]; break; }
    }
    if (!found) return;
    AI.conversationId = found.id;
    AI.messages = found.messages.filter(function (m) {
      return m.role === 'user' || m.content || m.reasoning || (Array.isArray(m.toolEvents) && m.toolEvents.length);
    }).map(function (m) {
      return {
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.content || '',
        reasoning: m.reasoning || '',
        at: m.at || 0,
        toolEvents: Array.isArray(m.toolEvents) ? m.toolEvents : [],
        error: m.error === true,
        attachments: Array.isArray(m.attachments) ? m.attachments.map(attachmentForDisplay) : []
      };
    });
    renderMessages();
    renderConversationList();
    updateTitle();
    setStatus('', false);
  }

  function deleteConversation(id) {
    if (AI.busy) return;
    if (!window.confirm('删除这个对话？')) return;
    AI.history = AI.history.filter(function (c) { return c.id !== id; });
    if (AI.conversationId === id) {
      AI.messages = [];
      AI.conversationId = null;
      renderMessages();
    }
    saveHistory();
    renderConversationList();
    updateTitle();
  }

  function onToolEvent(data) {
    if (data && data.mode === 'agent') {
      onAgentToolEvent(data);
      return;
    }
    if (data && data.mode === 'firstaid') {
      onFirstAidToolEvent(data);
      return;
    }
    if (!data || (data.requestId && AI.requestId && data.requestId !== AI.requestId)) return;
    var assistant = AI.messages.length ? AI.messages[AI.messages.length - 1] : null;
    if (assistant && assistant.role === 'assistant' && !assistant.content) {
      if (!Array.isArray(assistant.toolEvents)) assistant.toolEvents = [];
      assistant.toolEvents.push({ title: data.title, status: data.status, name: data.name });
      renderMessages();
    }
    var label = data.status === 'cancelled' ? '已取消：' : (data.status === 'error' ? '执行失败：' : '正在执行：');
    setStatus(label + (data.title || data.name || '工具'), data.status === 'error');
  }

  function onConfirmRequest(data) {
    AI.pendingConfirm = data || null;
    if (!data) return;
    if (AI.els.confirmSummary) AI.els.confirmSummary.textContent = data.summary || '请确认是否执行这次修改。';
    if (AI.els.confirmArgs) {
      try {
        AI.els.confirmArgs.textContent = JSON.stringify(data.args || {}, null, 2);
      } catch (e) {
        AI.els.confirmArgs.textContent = '';
      }
    }
    if (AI.els.confirmModal) AI.els.confirmModal.classList.remove('hidden');
  }

  function respondConfirm(approved) {
    var pending = AI.pendingConfirm;
    AI.pendingConfirm = null;
    if (AI.els.confirmModal) AI.els.confirmModal.classList.add('hidden');
    if (!pending) return;
    try {
      window.electronAPI.aiConfirmResponse({ id: pending.id, approved: approved === true });
    } catch (e) {}
    setStatus(approved ? '已确认，正在执行...' : '已取消这次修改。', false);
  }

  function onConfirmCancelled(data) {
    if (!AI.pendingConfirm) return;
    if (data && data.id && AI.pendingConfirm.id !== data.id) return;
    AI.pendingConfirm = null;
    if (AI.els.confirmModal) AI.els.confirmModal.classList.add('hidden');
    setStatus('已停止生成，修改未执行。', false);
  }

  function providerFor(cfg) {
    var base = String((cfg && cfg.baseUrl) || '').toLowerCase();
    if (base.indexOf('deepseek') >= 0) return 'deepseek';
    if (base.indexOf('openai.com') >= 0) return 'openai';
    return 'custom';
  }

  function markProvider(name) {
    var cards = document.querySelectorAll('[data-provider]');
    for (var i = 0; i < cards.length; i++) {
      cards[i].classList.toggle('active', cards[i].getAttribute('data-provider') === name);
    }
  }

  function updateRangeOutput(id, value, digits) {
    var output = byId(id);
    if (output) output.textContent = Number(value || 0).toFixed(digits);
  }

  function updateInstructionsCount() {
    var output = byId('ai-instructions-count');
    if (!output) return;
    var length = AI.els.configInstructions ? String(AI.els.configInstructions.value || '').length : 0;
    output.textContent = length + ' / 2000';
  }

  function applyUiPreferences() {
    var cfg = AI.config || {};
    document.body.classList.toggle('aw-font-large', cfg.uiFontSize === 'large');
    if (AI.els.inputHint) {
      AI.els.inputHint.textContent = cfg.enterToSend === false
        ? 'Ctrl + Enter 发送 · Enter 换行'
        : 'Enter 发送 · Shift + Enter 换行';
    }
  }

  function fillConfigForm() {
    var cfg = AI.config || {};
    if (AI.els.configBase) AI.els.configBase.value = cfg.baseUrl || 'https://api.deepseek.com';
    if (AI.els.configModel) AI.els.configModel.value = cfg.model || 'deepseek-chat';
    if (AI.els.configData) AI.els.configData.checked = cfg.allowData !== false;
    if (AI.els.configMemory) AI.els.configMemory.checked = cfg.longTermMemory === true;
    if (AI.els.configSaveHistory) AI.els.configSaveHistory.checked = cfg.saveHistory !== false;
    if (AI.els.configEnter) AI.els.configEnter.checked = cfg.enterToSend !== false;
    if (AI.els.configAutoScroll) AI.els.configAutoScroll.checked = cfg.autoScroll !== false;
    if (AI.els.configTimestamps) AI.els.configTimestamps.checked = cfg.showTimestamps === true;
    if (AI.els.configThinking) AI.els.configThinking.checked = cfg.showThinking !== false;
    if (AI.els.configFontSize) AI.els.configFontSize.value = cfg.uiFontSize === 'large' ? 'large' : 'normal';
    if (AI.els.configTemperature) {
      AI.els.configTemperature.value = String(typeof cfg.temperature === 'number' ? cfg.temperature : 0.7);
      updateRangeOutput('ai-temperature-value', AI.els.configTemperature.value, 1);
    }
    if (AI.els.configTopP) {
      AI.els.configTopP.value = String(typeof cfg.topP === 'number' ? cfg.topP : 1);
      updateRangeOutput('ai-topp-value', AI.els.configTopP.value, 2);
    }
    if (AI.els.configMaxTokens) AI.els.configMaxTokens.value = String(cfg.maxTokens || 0);
    if (AI.els.configContext) AI.els.configContext.value = String(cfg.contextLimit || 20);
    if (AI.els.configInstructions) AI.els.configInstructions.value = cfg.customInstructions || '';
    if (AI.els.configStyle) AI.els.configStyle.value = cfg.responseStyle || 'balanced';
    if (AI.els.configLanguage) AI.els.configLanguage.value = cfg.responseLanguage || 'zh';
    updateInstructionsCount();
    markProvider(providerFor(cfg));
    renderProviderList();
    if (AI.els.configKey) {
      AI.els.configKey.value = '';
      AI.els.configKey.type = 'password';
      AI.els.configKey.placeholder = cfg.apiKeySet ? '已保存（' + (cfg.apiKeyMasked || '已有 Key') + '），留空不修改' : 'sk-...';
      if (AI.els.keyToggle) AI.els.keyToggle.textContent = '显示';
    }
    if (AI.els.configKeyStatus) {
      AI.els.configKeyStatus.textContent = cfg.apiKeySet ? '已保存：' + (cfg.apiKeyMasked || '') : '尚未设置 API Key';
      AI.els.configKeyStatus.className = 'ai-form-note' + (cfg.apiKeySet ? ' ok' : '');
    }
  }

  async function loadConfig(showError) {
    if (!window.electronAPI || !window.electronAPI.aiGetConfig) return;
    try {
      var result = await window.electronAPI.aiGetConfig();
      if (result && result.success) {
        AI.config = result.config;
        if (showError) fillConfigForm();
        applyUiPreferences();
        updateTitle();
        return result.config;
      }
      if (result && result.licenseRequired) {
        setStatus(result.error || 'AI 助手需要专业版 Pro。', true);
      }
    } catch (e) {
      if (showError) setStatus('读取 AI 设置失败：' + (e && e.message ? e.message : String(e)), true);
    }
    return null;
  }

  function switchSettingsTab(name) {
    var tabs = document.querySelectorAll('.aw-settings-tab');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle('active', tabs[i].getAttribute('data-tab') === name);
    }
    var panels = document.querySelectorAll('.aw-settings-panel');
    for (var j = 0; j < panels.length; j++) {
      panels[j].classList.toggle('active', panels[j].getAttribute('data-panel') === name);
    }
    var content = byId('ai-settings-content');
    if (content) content.scrollTop = 0;
  }

  async function openConfig() {
    await loadConfig(true);
    fillConfigForm();
    if (AI.els.configStatus) {
      AI.els.configStatus.textContent = '';
      AI.els.configStatus.className = 'ai-form-note';
    }
    switchSettingsTab('model');
    if (AI.els.settingsPage) {
      AI.els.settingsPage.classList.remove('hidden');
      AI.els.settingsPage.setAttribute('aria-hidden', 'false');
    }
    applyUiPreferences();
  }

  function closeConfig() {
    if (!AI.els.settingsPage) return;
    AI.els.settingsPage.classList.add('hidden');
    AI.els.settingsPage.setAttribute('aria-hidden', 'true');
  }

  function closeMemory() {
    if (AI.els.memoryModal) AI.els.memoryModal.classList.add('hidden');
  }

  async function renderMemoryList() {
    var list = AI.els.memoryList;
    if (!list) return;
    if (!window.electronAPI || !window.electronAPI.aiMemoryList) {
      list.innerHTML = '<div class="ai-memory-empty">当前环境不支持长期记忆。</div>';
      return;
    }
    try {
      var result = await window.electronAPI.aiMemoryList();
      if (!result || !result.success) {
        list.innerHTML = '<div class="ai-memory-empty">' + escapeHtml((result && result.error) || '读取记忆失败') + '</div>';
        return;
      }
      if (!result.enabled) {
        var entries = result.entries || [];
        if (!entries.length) {
          list.innerHTML = '<div class="ai-memory-empty">长期记忆未开启，请先在 AI 设置中勾选“启用长期记忆”。</div>';
          return;
        }
        list.innerHTML = '<div class="ai-memory-empty">长期记忆已关闭，以下内容不会发送给模型。</div>' + entries.map(function (item) {
          return '<div class="ai-memory-item">' + escapeHtml(item.text) +
            '<time>' + escapeHtml(item.createdAt || '') + '</time></div>';
        }).join('');
        return;
      }
      entries = result.entries || [];
      if (!entries.length) {
        list.innerHTML = '<div class="ai-memory-empty">还没有保存任何记忆。你可以在对话里让 AI 记住偏好。</div>';
        return;
      }
      list.innerHTML = entries.map(function (item) {
        return '<div class="ai-memory-item">' + escapeHtml(item.text) +
          '<time>' + escapeHtml(item.createdAt || '') + '</time></div>';
      }).join('');
    } catch (e) {
      list.innerHTML = '<div class="ai-memory-empty">读取记忆失败：' + escapeHtml(e && e.message ? e.message : String(e)) + '</div>';
    }
  }

  async function openMemory() {
    await loadConfig(false);
    if (AI.els.memoryModal) AI.els.memoryModal.classList.remove('hidden');
    await renderMemoryList();
  }

  async function clearMemory() {
    if (!window.electronAPI || !window.electronAPI.aiMemoryClear) return;
    if (!window.confirm('确定清空全部长期记忆？此操作不可恢复。')) return;
    try {
      await window.electronAPI.aiMemoryClear();
      await renderMemoryList();
    } catch (e) {}
  }

  function readConfigForm() {
    var temperature = AI.els.configTemperature ? Number(AI.els.configTemperature.value) : 0.7;
    var topP = AI.els.configTopP ? Number(AI.els.configTopP.value) : 1;
    var maxTokens = AI.els.configMaxTokens ? parseInt(AI.els.configMaxTokens.value, 10) : 0;
    var contextLimit = AI.els.configContext ? parseInt(AI.els.configContext.value, 10) : 20;
    var key = AI.els.configKey ? String(AI.els.configKey.value || '').trim() : '';
    var params = {
      baseUrl: AI.els.configBase ? String(AI.els.configBase.value || '').trim() : '',
      model: AI.els.configModel ? String(AI.els.configModel.value || '').trim() : '',
      temperature: isFinite(temperature) ? temperature : 0.7,
      topP: isFinite(topP) ? topP : 1,
      maxTokens: isFinite(maxTokens) ? Math.max(0, maxTokens) : 0,
      contextLimit: isFinite(contextLimit) ? contextLimit : 20,
      allowData: AI.els.configData ? AI.els.configData.checked : true,
      longTermMemory: AI.els.configMemory ? AI.els.configMemory.checked : false,
      saveHistory: AI.els.configSaveHistory ? AI.els.configSaveHistory.checked : true,
      enterToSend: AI.els.configEnter ? AI.els.configEnter.checked : true,
      autoScroll: AI.els.configAutoScroll ? AI.els.configAutoScroll.checked : true,
      showTimestamps: AI.els.configTimestamps ? AI.els.configTimestamps.checked : false,
      showThinking: AI.els.configThinking ? AI.els.configThinking.checked : true,
      uiFontSize: AI.els.configFontSize ? AI.els.configFontSize.value : 'normal',
      customInstructions: AI.els.configInstructions ? String(AI.els.configInstructions.value || '').trim() : '',
      responseStyle: AI.els.configStyle ? AI.els.configStyle.value : 'balanced',
      responseLanguage: AI.els.configLanguage ? AI.els.configLanguage.value : 'zh'
    };
    if (key) params.apiKey = key;
    return params;
  }

  async function persistConfig(params, okText) {
    try {
      var result = await window.electronAPI.aiSetConfig(params);
      if (result && result.success) {
        AI.config = result.config;
        fillConfigForm();
        applyUiPreferences();
        if (AI.els.configStatus) {
          AI.els.configStatus.textContent = okText;
          AI.els.configStatus.className = 'ai-form-note ok';
        }
        setStatus(okText, false);
        return true;
      }
      if (AI.els.configStatus) {
        AI.els.configStatus.textContent = (result && result.error) || '保存失败';
        AI.els.configStatus.className = 'ai-form-note error';
      }
    } catch (e) {
      if (AI.els.configStatus) {
        AI.els.configStatus.textContent = '保存失败：' + (e && e.message ? e.message : String(e));
        AI.els.configStatus.className = 'ai-form-note error';
      }
    }
    return false;
  }

  async function saveConfig() {
    await persistConfig(readConfigForm(), 'AI 设置已保存。');
  }

  async function resetConfig() {
    if (!window.confirm('恢复默认设置？不会删除对话记录、长期记忆和已保存的 API Key。')) return;
    await persistConfig({
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      temperature: 0.7,
      topP: 1,
      maxTokens: 0,
      contextLimit: 20,
      allowData: true,
      longTermMemory: false,
      saveHistory: true,
      enterToSend: true,
      autoScroll: true,
      showTimestamps: false,
      showThinking: true,
      uiFontSize: 'normal',
      customInstructions: '',
      responseStyle: 'balanced',
      responseLanguage: 'zh'
    }, '已恢复默认设置。');
  }

  function clearAllChats() {
    if (!window.confirm('确定清空全部历史对话？此操作不可恢复。')) return;
    AI.history = [];
    AI.messages = [];
    AI.conversationId = null;
    try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
    renderMessages();
    renderConversationList();
    updateTitle();
    setStatus('已清空全部历史对话。', false);
  }

  function applyProvider(name) {
    if (name === 'custom') {
      markProvider('custom');
      if (AI.els.configBase) AI.els.configBase.focus();
      return;
    }
    if (name === 'openai') {
      if (AI.els.configBase) AI.els.configBase.value = 'https://api.openai.com/v1';
      if (AI.els.configModel) AI.els.configModel.value = 'gpt-4o-mini';
    } else {
      if (AI.els.configBase) AI.els.configBase.value = 'https://api.deepseek.com';
      if (AI.els.configModel) AI.els.configModel.value = 'deepseek-chat';
    }
    markProvider(name);
  }

  function getProviders() {
    return AI.config && Array.isArray(AI.config.providers) ? AI.config.providers : [];
  }

  function providerCardHtml(provider) {
    var id = escapeHtml(provider.id);
    var badges = '';
    if (provider.active) badges += '<span class="aw-provider-badge">使用中</span>';
    if (!provider.hasKey) badges += '<span class="aw-provider-badge warn">未保存 Key</span>';
    return '<div class="aw-provider-manage-item' + (provider.active ? ' active' : '') + '" data-provider-id="' + id + '">' +
      '<div class="aw-provider-manage-main">' +
        '<div class="aw-provider-manage-title"><b>' + escapeHtml(provider.name) + '</b>' + badges + '</div>' +
        '<div class="aw-provider-manage-meta">' + escapeHtml(provider.baseUrl) + ' · ' + escapeHtml(provider.model) + '</div>' +
        '<div class="aw-provider-status" data-provider-status></div>' +
      '</div>' +
      '<div class="aw-provider-manage-actions">' +
        '<button type="button" class="aw-provider-action primary" data-provider-action="activate"' + (provider.active ? ' disabled' : '') + '>' + (provider.active ? '使用中' : '应用') + '</button>' +
        '<button type="button" class="aw-provider-action" data-provider-action="test">测试</button>' +
        '<button type="button" class="aw-provider-action" data-provider-action="edit">编辑</button>' +
        '<button type="button" class="aw-provider-action danger" data-provider-action="delete">删除</button>' +
      '</div>' +
      '</div>';
  }

  function renderProviderList() {
    var list = AI.els.providerList;
    if (!list) return;
    var providers = getProviders();
    list.innerHTML = providers.map(providerCardHtml).join('');
    if (AI.els.providerEmpty) AI.els.providerEmpty.classList.toggle('hidden', providers.length > 0);
    if (AI.editingProviderId && !providers.some(function (provider) { return provider.id === AI.editingProviderId; })) closeProviderForm();
  }

  function setProviderFormStatus(message, type) {
    var output = AI.els.providerFormStatus;
    if (!output) return;
    output.textContent = message || '';
    output.className = 'ai-form-note' + (type ? ' ' + type : '');
  }

  function setSettingsStatus(message, ok) {
    if (AI.els.configStatus) {
      AI.els.configStatus.textContent = message || '';
      AI.els.configStatus.className = 'ai-form-note' + (ok ? ' ok' : ' error');
    }
  }

  function openProviderForm(provider) {
    if (!AI.els.providerForm) return;
    AI.editingProviderId = provider ? provider.id : null;
    if (AI.els.providerFormTitle) AI.els.providerFormTitle.textContent = provider ? '编辑供应商' : '添加供应商';
    if (AI.els.providerName) AI.els.providerName.value = provider ? provider.name : '';
    if (AI.els.providerBase) AI.els.providerBase.value = provider ? provider.baseUrl : ((AI.config && AI.config.baseUrl) || '');
    if (AI.els.providerModel) AI.els.providerModel.value = provider ? provider.model : ((AI.config && AI.config.model) || '');
    if (AI.els.providerKey) {
      AI.els.providerKey.value = '';
      AI.els.providerKey.type = 'password';
      AI.els.providerKey.placeholder = provider
        ? (provider.hasKey ? '已保存 Key，留空则不修改' : '请输入 API Key')
        : 'sk-...';
    }
    if (AI.els.providerKeyToggle) AI.els.providerKeyToggle.textContent = '显示';
    setProviderFormStatus('');
    AI.els.providerForm.classList.remove('hidden');
    AI.els.providerForm.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    setTimeout(function () {
      if (AI.els.providerName) AI.els.providerName.focus();
    }, 120);
  }

  function closeProviderForm() {
    AI.editingProviderId = null;
    if (AI.els.providerForm) AI.els.providerForm.classList.add('hidden');
    setProviderFormStatus('');
  }

  function readProviderForm() {
    var key = AI.els.providerKey ? String(AI.els.providerKey.value || '').trim() : '';
    var params = {
      name: AI.els.providerName ? String(AI.els.providerName.value || '').trim() : '',
      baseUrl: AI.els.providerBase ? String(AI.els.providerBase.value || '').trim() : '',
      model: AI.els.providerModel ? String(AI.els.providerModel.value || '').trim() : ''
    };
    if (AI.editingProviderId) params.id = AI.editingProviderId;
    if (key) params.apiKey = key;
    return params;
  }

  async function saveProvider() {
    if (!window.electronAPI || !window.electronAPI.aiProviderSave) return;
    var params = readProviderForm();
    if (!params.name) return setProviderFormStatus('请填写供应商名称。', 'error');
    if (!params.baseUrl) return setProviderFormStatus('请填写接口地址。', 'error');
    if (!params.model) return setProviderFormStatus('请填写模型名称。', 'error');
    var button = AI.els.providerSave;
    if (button) {
      button.disabled = true;
      button.textContent = '保存中...';
    }
    setProviderFormStatus('正在保存...');
    try {
      var result = await window.electronAPI.aiProviderSave(params);
      if (result && result.success) {
        AI.config = result.config;
        fillConfigForm();
        closeProviderForm();
        setSettingsStatus('供应商已保存。', true);
      } else {
        setProviderFormStatus((result && result.error) || '保存失败', 'error');
      }
    } catch (e) {
      setProviderFormStatus('保存失败：' + (e && e.message ? e.message : String(e)), 'error');
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = '保存供应商';
      }
    }
  }

  async function testProviderForm() {
    if (!window.electronAPI || !window.electronAPI.aiProviderTest) return;
    var params = readProviderForm();
    if (!params.baseUrl) return setProviderFormStatus('请填写接口地址。', 'error');
    if (!params.model) return setProviderFormStatus('请填写模型名称。', 'error');
    if (!params.apiKey && !params.id) return setProviderFormStatus('请先填写 API Key 再测试。', 'error');
    var button = AI.els.providerTestSave;
    if (button) {
      button.disabled = true;
      button.textContent = '测试中...';
    }
    setProviderFormStatus('正在测试连接...');
    try {
      var result = await window.electronAPI.aiProviderTest(params);
      if (result && result.success) {
        setProviderFormStatus('连接成功：' + (result.message || '模型已响应'), 'ok');
      } else {
        setProviderFormStatus((result && result.error) || '连接失败', 'error');
      }
    } catch (e) {
      setProviderFormStatus('连接失败：' + (e && e.message ? e.message : String(e)), 'error');
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = '测试连接';
      }
    }
  }

  async function activateProviderById(id) {
    if (!window.electronAPI || !window.electronAPI.aiProviderActivate) return;
    try {
      var result = await window.electronAPI.aiProviderActivate({ id: id });
      if (result && result.success) {
        AI.config = result.config;
        fillConfigForm();
        if (result.hasKey) setSettingsStatus('已切换供应商。', true);
        else setSettingsStatus('已切换供应商；该供应商未保存 Key，将沿用当前 Key。', false);
      } else {
        setSettingsStatus((result && result.error) || '切换供应商失败。', false);
      }
    } catch (e) {
      setSettingsStatus('切换供应商失败：' + (e && e.message ? e.message : String(e)), false);
    }
  }

  async function testProviderById(id, button) {
    if (!window.electronAPI || !window.electronAPI.aiProviderTest) return;
    var item = AI.els.providerList && AI.els.providerList.querySelector('[data-provider-id="' + id + '"]');
    var status = item && item.querySelector('[data-provider-status]');
    if (button) button.disabled = true;
    if (status) {
      status.textContent = '正在测试连接...';
      status.className = 'aw-provider-status';
    }
    try {
      var result = await window.electronAPI.aiProviderTest({ id: id });
      if (status) {
        status.textContent = result && result.success ? '连接成功：' + (result.message || '模型已响应') : ((result && result.error) || '连接失败');
        status.className = 'aw-provider-status ' + (result && result.success ? 'ok' : 'error');
      }
    } catch (e) {
      if (status) {
        status.textContent = '连接失败：' + (e && e.message ? e.message : String(e));
        status.className = 'aw-provider-status error';
      }
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function deleteProviderById(id) {
    if (!window.electronAPI || !window.electronAPI.aiProviderDelete) return;
    var provider = getProviders().filter(function (item) { return item.id === id; })[0];
    if (!window.confirm('删除供应商“' + (provider ? provider.name : '') + '”？已保存的 Key 也会一起删除。')) return;
    try {
      var result = await window.electronAPI.aiProviderDelete({ id: id });
      if (result && result.success) {
        AI.config = result.config;
        if (AI.editingProviderId === id) closeProviderForm();
        fillConfigForm();
        setSettingsStatus('供应商已删除。', true);
      } else {
        setSettingsStatus((result && result.error) || '删除供应商失败。', false);
      }
    } catch (e) {
      setSettingsStatus('删除供应商失败：' + (e && e.message ? e.message : String(e)), false);
    }
  }

  async function testConfig() {
    var key = AI.els.configKey ? String(AI.els.configKey.value || '').trim() : '';
    var params = {
      baseUrl: AI.els.configBase ? String(AI.els.configBase.value || '').trim() : '',
      model: AI.els.configModel ? String(AI.els.configModel.value || '').trim() : ''
    };
    if (key) params.apiKey = key;
    if (AI.els.configStatus) {
      AI.els.configStatus.textContent = '正在测试连接...';
      AI.els.configStatus.className = 'ai-form-note';
    }
    try {
      var result = await window.electronAPI.aiTest(params);
      if (result && result.success) {
        if (AI.els.configStatus) {
          AI.els.configStatus.textContent = '连接成功：' + (result.message || 'OK');
          AI.els.configStatus.className = 'ai-form-note ok';
        }
      } else if (AI.els.configStatus) {
        AI.els.configStatus.textContent = (result && result.error) || '连接失败';
        AI.els.configStatus.className = 'ai-form-note error';
      }
    } catch (e) {
      if (AI.els.configStatus) {
        AI.els.configStatus.textContent = '连接失败：' + (e && e.message ? e.message : String(e));
        AI.els.configStatus.className = 'ai-form-note error';
      }
    }
  }

  function agentStatus(message, isError) {
    if (!AI.els.agentStatus) return;
    AI.els.agentStatus.textContent = message || '';
    AI.els.agentStatus.className = 'aw-agent-status' + (isError ? ' error' : '');
  }

  function agentEditionLabel() {
    var info = AGENT.license || {};
    return info.label || '专业版 Pro';
  }

  function applyAgentLicenseState() {
    var features = AGENT.license && Array.isArray(AGENT.license.features) ? AGENT.license.features : [];
    AGENT.enabled = features.indexOf('agent') !== -1;
    if (AI.els.editionBadge) AI.els.editionBadge.textContent = agentEditionLabel();
    if (AI.els.agentLock) AI.els.agentLock.classList.toggle('hidden', AGENT.enabled);
    if (AI.els.modeSwitch) {
      var btn = AI.els.modeSwitch.querySelector('[data-ai-mode="agent"]');
      if (btn) btn.classList.toggle('locked', !AGENT.enabled);
    }
    updateAgentLabels();
  }

  async function loadAgentLicense() {
    if (!window.electronAPI || !window.electronAPI.getLicenseStatus) {
      applyAgentLicenseState();
      return;
    }
    try {
      var info = await window.electronAPI.getLicenseStatus();
      if (info) AGENT.license = info;
    } catch (e) {}
    applyAgentLicenseState();
  }

  function applyAgentTheme(mode) {
    var dark = mode === 'agent';
    document.body.classList.toggle('aw-agent-dark', dark);
    if (window.electronAPI && window.electronAPI.aiSetWindowTheme) {
      window.electronAPI.aiSetWindowTheme(dark ? 'dark' : 'light');
    }
    closeTitlebarMenu();
  }

  var titlebarMenuEl = null;

  function notifyUi(text) {
    if (AGENT.mode === 'agent') {
      agentStatus(text, false);
      if (AI.els.agentToast) {
        var toast = AI.els.agentToast;
        toast.textContent = text || '';
        toast.classList.remove('hidden');
        requestAnimationFrame(function () { toast.classList.add('show'); });
        clearTimeout(notifyUi._timer);
        notifyUi._timer = setTimeout(function () {
          toast.classList.remove('show');
          setTimeout(function () { toast.classList.add('hidden'); }, 200);
        }, 2600);
      }
      return;
    }
    if (AI.els.statusbar) {
      AI.els.statusbar.textContent = text || '';
      setTimeout(function () {
        if (AI.els.statusbar && AI.els.statusbar.textContent === text) AI.els.statusbar.textContent = '';
      }, 2400);
    }
  }

  function closeTitlebarMenu() {
    document.removeEventListener('mousedown', onTitlebarOutside, true);
    if (!titlebarMenuEl) return;
    titlebarMenuEl.remove();
    titlebarMenuEl = null;
  }

  function openTitlebarMenu(kind, anchor) {
    closeTitlebarMenu();
    var items = [];
    if (kind === 'edit') {
      items = [
        ['撤销', 'Ctrl+Z', function () { document.execCommand('undo'); }],
        ['重做', 'Ctrl+Y', function () { document.execCommand('redo'); }],
        ['sep'],
        ['剪切', 'Ctrl+X', function () { document.execCommand('cut'); }],
        ['复制', 'Ctrl+C', function () { document.execCommand('copy'); }],
        ['粘贴', 'Ctrl+V', function () { document.execCommand('paste'); }]
      ];
    } else if (kind === 'view') {
      items = [
        ['对话模式', '', function () { switchAiMode('chat'); }],
        ['创作者 Agent', '', function () { switchAiMode('agent'); }],
        ['IDE 工作区', '', function () {
          if (AGENT.mode !== 'agent') switchAiMode('agent');
          setTimeout(function () { showAgentSurface('ide'); }, 80);
        }],
        ['sep'],
        ['刷新界面', 'Ctrl+R', function () { window.location.reload(); }]
      ];
    } else {
      items = [
        ['AI 设置', '', function () { openConfig(); }],
        ['返回主界面', '', function () { if (window.electronAPI && window.electronAPI.showMainWindow) window.electronAPI.showMainWindow(); }],
        ['sep'],
        ['快捷键', '', function () { notifyUi('Enter 发送 · Shift+Enter 换行 · Ctrl+S 保存 · Ctrl+N 新任务'); }],
        ['关于', '', function () { notifyUi('班级服务管理系统 · 创作者 Agent · v4.1.0'); }]
      ];
    }
    var el = document.createElement('div');
    el.className = 'aw-menu-pop';
    items.forEach(function (item) {
      if (item[0] === 'sep') {
        var sep = document.createElement('div');
        sep.className = 'sep';
        el.appendChild(sep);
        return;
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.innerHTML = '<span>' + escapeHtml(item[0]) + '</span>' + (item[1] ? '<em>' + escapeHtml(item[1]) + '</em>' : '');
      btn.addEventListener('click', function () {
        closeTitlebarMenu();
        try { item[2](); } catch (e) {}
      });
      el.appendChild(btn);
    });
    document.body.appendChild(el);
    var rect = anchor.getBoundingClientRect();
    var width = el.offsetWidth || 170;
    el.style.left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.left)) + 'px';
    el.style.top = (rect.bottom + 5) + 'px';
    titlebarMenuEl = el;
    setTimeout(function () {
      document.addEventListener('mousedown', onTitlebarOutside, true);
    }, 0);
  }

  function onTitlebarOutside(event) {
    if (!titlebarMenuEl) return;
    if (titlebarMenuEl.contains(event.target) || event.target.closest('[data-aw-menu]')) return;
    closeTitlebarMenu();
    document.removeEventListener('mousedown', onTitlebarOutside, true);
  }

  function agentModelLabel() {
    var cfg = AI.config || {};
    return cfg.model || cfg.modelName || 'DeepSeek-V4.1-Flash';
  }

  function updateAgentLabels() {
    var edition = agentEditionLabel();
    if (AI.els.agentUserEdition) AI.els.agentUserEdition.textContent = edition;
    if (AI.els.agentFolderLabel) AI.els.agentFolderLabel.textContent = AGENT.workspace ? (AGENT.name || AGENT.workspace) : '选择文件夹（可选）';
    if (AI.els.agentTaskFolderLabel) AI.els.agentTaskFolderLabel.textContent = AGENT.name || (AGENT.workspace ? '本地项目' : '本地');
    var model = agentModelLabel();
    if (AI.els.agentModelLabel) AI.els.agentModelLabel.textContent = model;
    if (AI.els.agentTaskModelLabel) AI.els.agentTaskModelLabel.textContent = model;
    var approval = AGENT.autoApprove ? '自动审批' : '手动审批';
    if (AI.els.agentApprovalLabel) AI.els.agentApprovalLabel.textContent = approval;
    if (AI.els.agentTaskApprovalLabel) AI.els.agentTaskApprovalLabel.textContent = approval;
  }

  function currentAgentTaskTitle() {
    if (AGENT.currentTaskTitle) return AGENT.currentTaskTitle;
    var firstUser = AGENT.messages.filter(function (message) { return message.role === 'user'; })[0];
    return firstUser ? String(firstUser.content || '').slice(0, 38) : '新任务';
  }

  function ensureAgentTask(text) {
    if (AGENT.currentTaskTitle) return;
    AGENT.currentTaskTitle = String(text || '').slice(0, 38) || '新任务';
    AGENT.tasks.unshift({
      id: 'task-' + Date.now(),
      title: AGENT.currentTaskTitle,
      at: Date.now(),
      messages: AGENT.messages
    });
    renderAgentTaskList();
  }

  function renderAgentTaskList() {
    if (!AI.els.agentTaskList) return;
    if (!AGENT.tasks.length) {
      AI.els.agentTaskList.innerHTML = '<div class="aw-agent-side-empty">' +
        '<span class="aw-agent-side-empty-icon"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-12.6 7.4L3 21l2.1-5.4A8.5 8.5 0 1 1 21 11.5Z"/></svg></span>' +
        '<b>暂无任务</b><em>从右侧输入框开始第一个任务</em></div>';
      return;
    }
    AI.els.agentTaskList.innerHTML = AGENT.tasks.map(function (task) {
      return '<button type="button" class="aw-agent-task-item" data-agent-task="' + escapeHtml(task.id) + '">' +
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-12.6 7.4L3 21l2.1-5.4A8.5 8.5 0 1 1 21 11.5Z"/></svg>' +
        '<span>' + escapeHtml(task.title) + '</span></button>';
    }).join('');
  }

  function renderAgentArtifacts() {
    if (!AGENT.artifacts.length) {
      return '<div class="aw-agent-panel-empty"><b>还没有产物</b>Agent 写入文件后，生成的文件会出现在这里。</div>';
    }
    return AGENT.artifacts.map(function (item) {
      return '<div class="aw-agent-card"><h3>' + escapeHtml(item.path) + '</h3>' +
        '<p>' + escapeHtml(item.summary || '已写入文件') + '</p>' +
        '<button type="button" data-agent-open-artifact="' + escapeHtml(item.path) + '">打开文件</button></div>';
    }).join('');
  }

  function showAgentPanel(key) {
    var titles = { plugins: '插件市场', assistant: '我的助理', automation: '自动化', templates: '模板库', artifacts: '我的产物' };
    var body = '';
    if (key === 'plugins') {
      body = [
        ['项目文件树', '浏览本地项目目录，自动忽略 node_modules、.git 等目录。'],
        ['代码读取', '读取项目中的文本文件，支持按行查看内容。'],
        ['代码搜索', '在项目内搜索关键词并定位匹配行。'],
        ['修改建议', 'Agent 生成完整修改内容与逐行差异，不直接覆盖原文件。'],
        ['差异应用', '确认差异后写入文件，并检测文件是否被外部修改。']
      ].map(function (item) {
        return '<div class="aw-agent-card"><h3>' + item[0] + '</h3><p>' + item[1] + '</p><button type="button" disabled>已启用</button></div>';
      }).join('');
    } else if (key === 'assistant') {
      body = '<div class="aw-agent-card"><h3>创作者 Agent</h3><p>当前模型：' + escapeHtml(agentModelLabel()) + '。Agent 会先阅读项目，再规划任务并生成修改建议。</p><button type="button" data-agent-panel-action="settings">打开 AI 设置</button></div>' +
        '<div class="aw-agent-card"><h3>审批方式</h3><p>当前为「' + (AGENT.autoApprove ? '自动审批' : '手动审批') + '」。自动审批会在生成差异后直接写入文件。</p><button type="button" data-agent-panel-action="toggle-approval">切换为' + (AGENT.autoApprove ? '手动审批' : '自动审批') + '</button></div>';
    } else if (key === 'automation') {
      body = '<div class="aw-agent-panel-empty"><b>还没有自动化任务</b>自动化可以让 Agent 按计划检查项目、整理文件或生成报告。<br>先从创建一个任务开始。</div>' +
        '<div class="aw-agent-card"><h3>项目巡检</h3><p>让 Agent 定期检查项目结构并列出待处理问题。</p><button type="button" data-agent-panel-action="template-inspect">创建任务</button></div>';
    } else if (key === 'templates') {
      body = [
        ['应用开发', '从需求出发搭建页面、组件与交互。', '帮我开发一个新功能：'],
        ['项目理解', '阅读项目结构，说明关键文件和运行方式。', '请阅读这个项目并说明它的结构、启动方式和主要模块。'],
        ['代码审查', '检查当前项目的潜在问题和改进点。', '请审查这个项目的代码，列出最需要修复的问题。'],
        ['工具脚本', '编写本地脚本，自动处理重复工作。', '帮我写一个本地脚本：']
      ].map(function (item) {
        return '<div class="aw-agent-card"><h3>' + item[0] + '</h3><p>' + item[1] + '</p><button type="button" data-agent-template="' + escapeHtml(item[2]) + '">使用模板</button></div>';
      }).join('');
    } else {
      body = renderAgentArtifacts();
    }
    if (AI.els.agentPanelTitle) AI.els.agentPanelTitle.textContent = titles[key] || 'Agent';
    if (AI.els.agentPanelBody) AI.els.agentPanelBody.innerHTML = body;
    showAgentSurface('panel');
  }

  function updateAgentIdeSummary() {
    if (!AI.els.agentIdeTaskSummary) return;
    var title = currentAgentTaskTitle();
    if (!AGENT.messages.length) {
      AI.els.agentIdeTaskSummary.innerHTML = '<b>还没有进行中的任务</b><span>返回首页描述需求，Agent 会在项目中读取和修改代码。</span>';
      return;
    }
    AI.els.agentIdeTaskSummary.innerHTML = '<b>' + escapeHtml(title) + '</b><span>' +
      (AGENT.busy ? 'Agent 正在处理任务…' : '任务共 ' + AGENT.messages.length + ' 条消息，可返回对话继续。') + '</span>';
  }

  function showAgentSurface(name) {
    AGENT.view = name;
    if (AI.els.agentHome) AI.els.agentHome.classList.toggle('hidden', name !== 'home');
    if (AI.els.agentTask) AI.els.agentTask.classList.toggle('hidden', name !== 'task');
    if (AI.els.agentPanel) AI.els.agentPanel.classList.toggle('hidden', name !== 'panel');
    if (AI.els.agentIde) AI.els.agentIde.classList.toggle('hidden', name !== 'ide');
    if (AI.els.agentCrumb) AI.els.agentCrumb.classList.toggle('hidden', name === 'home');
    if (AI.els.agentCrumbText) {
      AI.els.agentCrumbText.textContent = name === 'task' ? currentAgentTaskTitle() : (name === 'ide' ? '项目工作区' : '新任务');
    }
    if (name === 'task') {
      if (AI.els.agentTaskTitle) AI.els.agentTaskTitle.textContent = currentAgentTaskTitle();
      renderAgentMessages();
      updateAgentIdeSummary();
    }
    if (name === 'ide') {
      renderAgentTree();
      renderAgentEditor();
      updateAgentIdeSummary();
    }
    if (name === 'home' && AI.els.agentHomeInput) {
      setTimeout(function () { AI.els.agentHomeInput.focus(); }, 50);
    }
  }

  function switchAiMode(mode) {
    AGENT.mode = mode === 'agent' ? 'agent' : (mode === 'firstaid' ? 'firstaid' : 'chat');
    applyAgentTheme(AGENT.mode === 'agent' ? 'agent' : 'chat');
    var chatLayout = document.querySelector('.aw-layout');
    if (chatLayout) chatLayout.classList.toggle('hidden', AGENT.mode !== 'chat');
    if (AI.els.agentView) AI.els.agentView.classList.toggle('hidden', AGENT.mode !== 'agent');
    if (AI.els.firstAidView) AI.els.firstAidView.classList.toggle('hidden', AGENT.mode !== 'firstaid');
    if (AI.els.modeSwitch) {
      var buttons = AI.els.modeSwitch.querySelectorAll('[data-ai-mode]');
      for (var i = 0; i < buttons.length; i++) {
        buttons[i].classList.toggle('active', buttons[i].getAttribute('data-ai-mode') === AGENT.mode);
      }
    }
    if (AGENT.mode === 'agent') {
      loadAgentLicense().then(function () {
        if (!AGENT.enabled) return;
        loadAgentWorkspace();
        updateAgentLabels();
        renderAgentTaskList();
        showAgentSurface(AGENT.messages.length ? 'task' : 'home');
      });
      updateAgentLabels();
    } else if (AGENT.mode === 'firstaid') {
      enterFirstAidMode();
    }
  }

  function updateAgentWorkspaceUI() {
    if (AI.els.agentWorkspaceName) AI.els.agentWorkspaceName.textContent = AGENT.name || '选择项目文件夹';
    if (AI.els.agentWorkspacePath) AI.els.agentWorkspacePath.textContent = AGENT.workspace || '打开本地目录开始工作';
    if (AI.els.agentTreeEmpty) AI.els.agentTreeEmpty.classList.toggle('hidden', !!AGENT.workspace && AGENT.tree.length > 0);
    if (AI.els.agentTree) AI.els.agentTree.classList.toggle('hidden', !AGENT.workspace || !AGENT.tree.length);
    updateAgentLabels();
  }

  function renderAgentTreeNodes(nodes, depth) {
    return nodes.map(function (node) {
      var isDir = node.type === 'dir';
      var open = isDir && (AGENT.expanded[node.path] !== undefined ? AGENT.expanded[node.path] : depth === 0);
      var active = !isDir && AGENT.activePath === node.path;
      var row = '<div class="aw-tree-row' + (isDir ? ' dir' : '') + (active ? ' active' : '') + (open ? ' open' : '') + '"' +
        ' data-agent-path="' + escapeHtml(node.path) + '" data-agent-type="' + (isDir ? 'dir' : 'file') + '"' +
        ' style="padding-left:' + (6 + depth * 13) + 'px">' +
        '<span class="aw-tree-arrow">' + (isDir ? '▸' : '') + '</span>' +
        '<span class="aw-tree-icon">' + (isDir ? '▸' : '▤') + '</span>' +
        '<span class="aw-tree-name">' + escapeHtml(node.name) + '</span>' +
        (!isDir && node.size ? '<span class="aw-tree-size">' + formatSize(node.size) + '</span>' : '') +
        '</div>';
      if (isDir && open && node.children && node.children.length) {
        row += renderAgentTreeNodes(node.children, depth + 1);
      }
      return row;
    }).join('');
  }

  function renderAgentTree() {
    if (AI.els.agentTree) AI.els.agentTree.innerHTML = renderAgentTreeNodes(AGENT.tree || [], 0);
    updateAgentWorkspaceUI();
  }

  async function loadAgentWorkspace() {
    if (!window.electronAPI || !window.electronAPI.agentWorkspaceGet) return;
    try {
      var result = await window.electronAPI.agentWorkspaceGet();
      if (result && result.success) {
        var changed = result.workspace !== AGENT.workspace;
        AGENT.workspace = result.workspace || '';
        AGENT.name = result.name || '';
        AGENT.tree = Array.isArray(result.tree) ? result.tree : [];
        if (changed) AGENT.expanded = {};
        AGENT.tree.forEach(function (node) {
          if (node.type === 'dir' && AGENT.expanded[node.path] === undefined) AGENT.expanded[node.path] = true;
        });
        renderAgentTree();
      } else if (result && result.licenseRequired) {
        AGENT.license = result;
        applyAgentLicenseState();
      } else if (result && result.error) {
        agentStatus(result.error, true);
      }
    } catch (e) {
      agentStatus('读取项目失败：' + (e && e.message ? e.message : String(e)), true);
    }
  }

  async function selectAgentWorkspace() {
    if (!AGENT.enabled) return;
    if (!window.electronAPI || !window.electronAPI.agentWorkspaceSelect) return;
    try {
      var result = await window.electronAPI.agentWorkspaceSelect();
      if (result && result.success) {
        AGENT.workspace = result.workspace || '';
        AGENT.name = result.name || '';
        AGENT.tree = Array.isArray(result.tree) ? result.tree : [];
        AGENT.expanded = {};
        AGENT.tree.forEach(function (node) {
          if (node.type === 'dir') AGENT.expanded[node.path] = true;
        });
        renderAgentTree();
        agentStatus(AGENT.workspace ? '已打开 ' + AGENT.name : '未选择项目', false);
      } else if (result && result.licenseRequired) {
        AGENT.license = result;
        applyAgentLicenseState();
      } else if (result && result.error) {
        agentStatus(result.error, true);
      }
    } catch (e) {
      agentStatus('打开项目失败：' + (e && e.message ? e.message : String(e)), true);
    }
  }

  function agentTabName(path) {
    return String(path || '').split('/').pop() || path;
  }

  function renderAgentTabs() {
    if (!AI.els.agentTabs) return;
    AI.els.agentTabs.innerHTML = AGENT.tabs.map(function (path) {
      var file = AGENT.files[path];
      return '<button type="button" class="aw-agent-tab' + (AGENT.activePath === path ? ' active' : '') + '" data-agent-tab="' + escapeHtml(path) + '">' +
        '<span>' + escapeHtml(agentTabName(path)) + '</span>' +
        (file && file.dirty ? '<i class="dot"></i>' : '') +
        '<span class="close" data-agent-tab-close="' + escapeHtml(path) + '">×</span>' +
        '</button>';
    }).join('');
  }

  function renderAgentEditor() {
    var file = AGENT.activePath && AGENT.files[AGENT.activePath];
    var hasFile = !!(file && AGENT.activePath);
    if (AI.els.agentCodeEmpty) AI.els.agentCodeEmpty.classList.toggle('hidden', hasFile);
    if (AI.els.agentCodeView) AI.els.agentCodeView.classList.toggle('hidden', !hasFile);
    if (AI.els.agentSave) AI.els.agentSave.disabled = !hasFile || !AGENT.editing || !file.dirty;
    if (AI.els.agentFilePath) AI.els.agentFilePath.textContent = hasFile ? AGENT.activePath : '未打开文件';
    if (AI.els.agentFileState) {
      AI.els.agentFileState.textContent = hasFile ? (file.dirty ? '未保存' : '已保存') : '';
      AI.els.agentFileState.className = 'aw-agent-file-state' + (hasFile && file.dirty ? ' dirty' : '');
    }
    if (!hasFile) {
      if (AI.els.agentEditorInfo) AI.els.agentEditorInfo.textContent = '本地项目 · 只读取你选择的文件夹';
      if (AI.els.agentCursor) AI.els.agentCursor.textContent = '双击代码进入编辑';
      return;
    }
    var content = String(file.content == null ? '' : file.content);
    var lines = content.split('\n');
    var total = lines.length;
    var shown = Math.min(total, 5000);
    if (AI.els.agentLineNumbers) {
      var nums = [];
      for (var i = 1; i <= shown; i++) nums.push(String(i));
      AI.els.agentLineNumbers.textContent = nums.join('\n');
    }
    if (AI.els.agentCode) AI.els.agentCode.textContent = lines.slice(0, shown).join('\n');
    if (AI.els.agentCodeInput) {
      AI.els.agentCodeInput.classList.toggle('hidden', !AGENT.editing);
      AI.els.agentCodeInput.value = content;
    }
    if (AI.els.agentCodeView) {
      var lineNumbers = AI.els.agentLineNumbers;
      if (lineNumbers) lineNumbers.classList.toggle('hidden', AGENT.editing);
      if (AI.els.agentCode) AI.els.agentCode.classList.toggle('hidden', AGENT.editing);
    }
    if (AI.els.agentEditorInfo) {
      AI.els.agentEditorInfo.textContent = formatSize(file.size || content.length) + ' · ' + total + ' 行';
    }
    if (AI.els.agentCursor) AI.els.agentCursor.textContent = AGENT.editing ? '编辑中 · Ctrl + S 保存' : '双击代码进入编辑';
    renderAgentTabs();
  }

  async function openAgentFile(path) {
    if (!path) return;
    if (AGENT.files[path]) {
      AGENT.activePath = path;
      AGENT.editing = false;
      renderAgentEditor();
      renderAgentTree();
      return;
    }
    if (!window.electronAPI || !window.electronAPI.agentReadFile) return;
    agentStatus('正在读取 ' + agentTabName(path) + '…', false);
    try {
      var result = await window.electronAPI.agentReadFile({ path: path });
      if (!result || !result.success) {
        agentStatus((result && result.error) || '读取失败', true);
        return;
      }
      AGENT.files[path] = {
        content: result.content || '',
        original: result.content || '',
        size: result.size || 0,
        dirty: false
      };
      if (AGENT.tabs.indexOf(path) < 0) AGENT.tabs.push(path);
      AGENT.activePath = path;
      AGENT.editing = false;
      renderAgentEditor();
      renderAgentTree();
      agentStatus('已打开 ' + path, false);
    } catch (e) {
      agentStatus('读取失败：' + (e && e.message ? e.message : String(e)), true);
    }
  }

  function closeAgentTab(path) {
    var file = AGENT.files[path];
    if (file && file.dirty && !window.confirm('“' + agentTabName(path) + '”还有未保存修改，确定关闭吗？')) return;
    AGENT.tabs = AGENT.tabs.filter(function (item) { return item !== path; });
    delete AGENT.files[path];
    if (AGENT.activePath === path) {
      AGENT.activePath = AGENT.tabs.length ? AGENT.tabs[AGENT.tabs.length - 1] : '';
      AGENT.editing = false;
    }
    renderAgentEditor();
    renderAgentTree();
  }

  function enterAgentEdit() {
    if (!AGENT.activePath || !AGENT.files[AGENT.activePath]) return;
    AGENT.editing = true;
    renderAgentEditor();
    if (AI.els.agentCodeInput) {
      var input = AI.els.agentCodeInput;
      input.value = AGENT.files[AGENT.activePath].content;
      setTimeout(function () { input.focus(); }, 40);
    }
  }

  function markAgentCodeDirty() {
    var file = AGENT.activePath && AGENT.files[AGENT.activePath];
    if (!file || !AI.els.agentCodeInput) return;
    file.content = AI.els.agentCodeInput.value;
    file.dirty = file.content !== file.original;
    renderAgentTabs();
    if (AI.els.agentSave) AI.els.agentSave.disabled = !file.dirty;
    if (AI.els.agentFileState) {
      AI.els.agentFileState.textContent = file.dirty ? '未保存' : '已保存';
      AI.els.agentFileState.className = 'aw-agent-file-state' + (file.dirty ? ' dirty' : '');
    }
  }

  async function saveAgentFile() {
    var file = AGENT.activePath && AGENT.files[AGENT.activePath];
    if (!file || !window.electronAPI || !window.electronAPI.agentSaveFile) return;
    if (!file.dirty) return;
    try {
      var result = await window.electronAPI.agentSaveFile({ path: AGENT.activePath, content: file.content });
      if (result && result.success) {
        file.original = file.content;
        file.dirty = false;
        file.size = result.size || file.size;
        AGENT.editing = false;
        renderAgentEditor();
        agentStatus('已保存 ' + AGENT.activePath, false);
      } else {
        agentStatus((result && result.error) || '保存失败', true);
      }
    } catch (e) {
      agentStatus('保存失败：' + (e && e.message ? e.message : String(e)), true);
    }
  }

  function agentDiffHtml(edit) {
    var lines = Array.isArray(edit.diff) ? edit.diff : [];
    var html = lines.map(function (item) {
      var ln = item.newLine || item.oldLine || '';
      var sign = item.type === 'add' ? '+' : (item.type === 'del' ? '-' : ' ');
      return '<div class="aw-agent-diff-line ' + (item.type || 'same') + '">' +
        '<span class="ln">' + escapeHtml(ln) + '</span>' +
        '<span>' + escapeHtml(sign + ' ' + (item.text == null ? '' : item.text)) + '</span>' +
        '</div>';
    }).join('');
    if (edit.truncated) html += '<div class="aw-agent-diff-more">差异较长，仅显示前 220 行；应用时会写入完整内容。</div>';
    return html;
  }

  function agentEditCardHtml(edit) {
    if (!edit) return '';
    var applied = edit.applied === true || AGENT.applied[edit.id] === true;
    var discarded = edit.discarded === true || AGENT.discarded[edit.id] === true;
    return '<div class="aw-agent-edit-card" data-edit-card="' + escapeHtml(edit.id) + '">' +
      '<div class="aw-agent-edit-head"><b>' + escapeHtml(edit.path) + '</b>' +
        '<span class="add">+' + Number(edit.additions || 0) + '</span>' +
        '<span class="del">-' + Number(edit.deletions || 0) + '</span>' +
      '</div>' +
      '<div class="aw-agent-diff">' + agentDiffHtml(edit) + '</div>' +
      '<div class="aw-agent-edit-actions">' +
        (applied ? '<span class="aw-agent-status ok">已应用</span>' :
          (discarded ? '<span class="aw-agent-status">已放弃</span>' :
            '<button type="button" data-agent-discard="' + escapeHtml(edit.id) + '">放弃</button>' +
            '<button type="button" class="apply" data-agent-apply="' + escapeHtml(edit.id) + '" data-agent-edit-path="' + escapeHtml(edit.path) + '">应用修改</button>')) +
      '</div>' +
      '</div>';
  }

  function renderAgentMessages() {
    if (!AI.els.agentMessages) return;
    if (!AGENT.messages.length) {
      AI.els.agentMessages.innerHTML = '<div class="aw-agent-empty"><b>让 Agent 开始工作</b>' +
        (AGENT.workspace ? '直接描述你想实现的功能，Agent 会直接读写项目文件。' : '直接描述你的问题，Agent 可以先和你对话；需要改代码时，再打开项目文件夹。') +
        '</div>';
      return;
    }
    AI.els.agentMessages.innerHTML = AGENT.messages.map(function (message) {
      var role = message.role === 'user' ? 'user' : 'assistant';
      var body = role === 'user'
        ? escapeHtml(message.content || '').replace(/\n/g, '<br>')
        : markdownToHtml(message.content || '');
      var tools = Array.isArray(message.toolEvents) ? message.toolEvents : [];
      var toolsHtml = tools.length ? '<div class="aw-agent-tools">' + tools.map(function (event) {
        return '<div class="aw-agent-tool ' + escapeHtml(event.status || 'done') + '">' +
          '<span class="spinner">' + (event.status === 'error' ? '!' : (event.status === 'done' ? '✓' : '')) + '</span>' +
          '<b>' + escapeHtml(event.title || event.name || '操作') + '</b>' +
          '<span>' + escapeHtml(event.summary || '') + '</span>' +
          '</div>' + (event.edit ? agentEditCardHtml(event.edit) : '');
      }).join('') + '</div>' : '';
      var typing = message.typing ? '<div class="aw-agent-tool"><span class="spinner"></span><b>Agent 正在思考</b><span>读取项目并规划修改…</span></div>' : '';
      var agentThinkLive = !!message.reasoning && message.typing === true && (Date.now() - (message._thinkAt || 0) < 1400);
      var agentThink = message.reasoning
        ? '<details class="ai-thinking' + (agentThinkLive ? ' is-live' : '') + '" open><summary>' +
          (agentThinkLive ? '<i class="ai-think-dot"></i>正在思考' : '思考过程') +
          '</summary><div class="ai-thinking-body">' + markdownToHtml(message.reasoning) + '</div></details>'
        : '';
      return '<div class="aw-agent-msg ' + role + '">' +
        '<div class="aw-agent-msg-role">' + (role === 'user' ? '你' : 'Agent') + '</div>' +
        '<div class="aw-agent-msg-body">' + agentThink + (message.error ? '<span class="aw-agent-status error">' : '') + body + (message.error ? '</span>' : '') + toolsHtml + typing + '</div>' +
        '</div>';
    }).join('');
    AI.els.agentMessages.scrollTop = AI.els.agentMessages.scrollHeight;
  }

  function requestAgentMessages() {
    var result = [];
    AGENT.messages.forEach(function (message) {
      if (message.role === 'user' && message.content) result.push({ role: 'user', content: message.content });
      else if (message.role === 'assistant' && message.content && !message.error) result.push({ role: 'assistant', content: message.content });
    });
    return result.slice(-20);
  }

  function updateAgentComposer() {
    if (AI.els.agentSend) AI.els.agentSend.disabled = AGENT.busy;
    if (AI.els.agentHomeSend) AI.els.agentHomeSend.disabled = AGENT.busy;
    if (AI.els.agentStop) AI.els.agentStop.classList.toggle('hidden', !AGENT.busy);
    if (AI.els.agentInput) AI.els.agentInput.disabled = AGENT.busy;
    if (AI.els.agentHomeInput) AI.els.agentHomeInput.disabled = AGENT.busy;
  }

  function renderAgentAttachments() {
    if (!AI.els.agentAttachments) return;
    var list = AGENT.attachments || [];
    AI.els.agentAttachments.classList.toggle('hidden', !list.length);
    AI.els.agentAttachments.innerHTML = list.map(function (item, index) {
      return '<span class="aw-agent-attach-chip"><span>' + escapeHtml(item.name) + '</span>' +
        '<button type="button" data-agent-attach-remove="' + index + '" title="移除">×</button></span>';
    }).join('');
  }

  function addAgentFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []).slice(0, 6);
    files.forEach(function (file) {
      if (AGENT.attachments.length >= 6) return;
      if (/\.(png|jpe?g|gif|webp|bmp|ico|pdf|docx?|pptx?|xlsx?|zip|rar|7z)$/i.test(file.name)) {
        notifyUi('Agent 暂不支持读取「' + file.name + '」这类二进制文件，请添加文本或代码文件。');
        return;
      }
      if (file.size > 200 * 1024) {
        notifyUi('「' + file.name + '」超过 200KB，暂不添加。');
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        AGENT.attachments.push({ name: file.name, content: String(reader.result || '') });
        renderAgentAttachments();
      };
      reader.onerror = function () { notifyUi('读取「' + file.name + '」失败。'); };
      reader.readAsText(file);
    });
  }

  function agentAttachmentContext() {
    if (!AGENT.attachments.length) return '';
    var text = '\n\n以下是用户附加的文件内容，请结合它们理解需求：';
    AGENT.attachments.forEach(function (item) {
      var content = String(item.content || '');
      if (content.length > 50000) content = content.slice(0, 50000) + '\n…（内容已截断）';
      text += '\n\n--- 附件：' + item.name + ' ---\n' + content;
    });
    return text;
  }

  function sendAgentHomeMessage() {
    var text = AI.els.agentHomeInput ? String(AI.els.agentHomeInput.value || '').trim() : '';
    if (!text) return;
    sendAgentMessage(text + agentAttachmentContext());
  }

  async function sendAgentMessage(textOverride) {
    if (AGENT.busy) return;
    if (!AGENT.enabled) {
      if (AI.els.agentLock) AI.els.agentLock.classList.remove('hidden');
      return;
    }
    var fromHome = typeof textOverride === 'string';
    var text = fromHome
      ? String(textOverride || '').trim()
      : (AI.els.agentInput ? String(AI.els.agentInput.value || '').trim() : '');
    if (!text) return;
    if (!AI.config || !AI.config.apiKeySet) {
      agentStatus('请先在 AI 设置中填写 API Key。', true);
      openConfig();
      return;
    }
    if (fromHome) {
      if (AI.els.agentHomeInput) AI.els.agentHomeInput.value = '';
      AGENT.attachments = [];
      renderAgentAttachments();
    } else if (AI.els.agentInput) {
      AI.els.agentInput.value = '';
    }
    ensureAgentTask(text);
    showAgentSurface('task');
    AGENT.messages.push({ role: 'user', content: text, at: Date.now() });
    AGENT.messages.push({ role: 'assistant', content: '', toolEvents: [], typing: true, at: Date.now() });
    AGENT.busy = true;
    AGENT.requestId = 'agent-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    renderAgentMessages();
    renderAgentTaskList();
    updateAgentIdeSummary();
    updateAgentComposer();
    agentStatus('Agent 正在分析项目...', false);
    var assistant = AGENT.messages[AGENT.messages.length - 1];
    try {
      var result = await window.electronAPI.agentChat({
        requestId: AGENT.requestId,
        messages: requestAgentMessages(),
        autoApprove: AGENT.autoApprove
      });
      assistant.typing = false;
      if (result && result.success) {
        assistant.content = result.content || '已完成。';
        assistant.reasoning = result.reasoning || '';
        assistant.toolEvents = result.toolEvents || assistant.toolEvents || [];
        (assistant.toolEvents || []).forEach(function (event) {
          if (event && event.applied && event.edit) noteAgentEditApplied(event.edit, event.summary);
        });
        assistant.error = false;
        agentStatus(result.toolEvents && result.toolEvents.length ? '本轮执行了 ' + result.toolEvents.length + ' 个步骤。' : '', false);
      } else {
        assistant.content = (result && result.error) || 'Agent 请求失败。';
        assistant.error = true;
        agentStatus((result && result.error) || 'Agent 请求失败', true);
        if (result && result.licenseRequired) {
          AGENT.license = result;
          applyAgentLicenseState();
        }
        if (result && result.needConfig) openConfig();
        if (result && result.needWorkspace) selectAgentWorkspace();
      }
    } catch (e) {
      assistant.typing = false;
      assistant.error = true;
      assistant.content = '请求失败：' + (e && e.message ? e.message : String(e));
      agentStatus('请求失败，请检查网络或 API 设置。', true);
    } finally {
      AGENT.busy = false;
      AGENT.requestId = '';
      updateAgentComposer();
      renderAgentMessages();
      renderAgentTaskList();
      updateAgentIdeSummary();
    }
  }

  async function stopAgentMessage() {
    if (!AGENT.requestId || !window.electronAPI || !window.electronAPI.aiAbort) return;
    try { await window.electronAPI.aiAbort(AGENT.requestId); } catch (e) {}
  }

  function noteAgentEditApplied(edit, summary) {
    if (!edit || !edit.id) return false;
    edit.applied = true;
    if (AGENT.applied[edit.id]) return false;
    AGENT.applied[edit.id] = true;
    AGENT.artifacts = AGENT.artifacts.filter(function (item) { return item.path !== edit.path; });
    AGENT.artifacts.unshift({ path: edit.path, summary: summary || edit.summary || ('已写入 ' + edit.path), at: Date.now() });
    var openFile = AGENT.files[edit.path];
    var unsaved = !!(openFile && openFile.dirty);
    if (!unsaved && AGENT.tabs.indexOf(edit.path) >= 0) {
      delete AGENT.files[edit.path];
      AGENT.tabs = AGENT.tabs.filter(function (item) { return item !== edit.path; });
      if (AGENT.activePath === edit.path) {
        AGENT.activePath = '';
        AGENT.editing = false;
      }
    }
    loadAgentWorkspace();
    updateAgentIdeSummary();
    if (!unsaved) openAgentFile(edit.path);
    return unsaved;
  }

  function onAgentToolEvent(data) {
    if (!data || data.mode !== 'agent') return;
    if (data.requestId && data.requestId !== AGENT.requestId) return;
    var assistant = AGENT.messages[AGENT.messages.length - 1];
    if (!assistant || assistant.role !== 'assistant') return;
    if (!Array.isArray(assistant.toolEvents)) assistant.toolEvents = [];
    assistant.toolEvents.push({
      name: data.name,
      title: data.title,
      status: data.status,
      summary: data.summary,
      edit: data.edit || null,
      error: data.error || ''
    });
    if (data.applied && data.edit) {
      var unsaved = noteAgentEditApplied(data.edit, data.summary);
      agentStatus(unsaved ? '已写入 ' + data.edit.path + '，编辑器中有未保存修改，已保留当前内容。' : '已写入 ' + data.edit.path, false);
    }
    renderAgentMessages();
    if (AGENT.autoApprove && data.edit && !data.applied && !AGENT.applied[data.edit.id]) {
      applyAgentEdit(data.edit.id, data.edit.path, true);
    }
  }

  async function applyAgentEdit(id, path, silent) {
    if (!window.electronAPI || !window.electronAPI.agentApplyEdit) return;
    var open = AGENT.files[path];
    if (!silent && open && open.dirty && !window.confirm('当前打开的文件有未保存修改，应用建议会覆盖它，继续吗？')) return;
    try {
      var result = await window.electronAPI.agentApplyEdit({ id: id });
      if (result && result.success) {
        AGENT.applied[id] = true;
        AGENT.messages.forEach(function (message) {
          (message.toolEvents || []).forEach(function (event) {
            if (event && event.edit && event.edit.id === id) event.edit.applied = true;
          });
        });
        AGENT.artifacts = AGENT.artifacts.filter(function (item) { return item.path !== path; });
        AGENT.artifacts.unshift({ path: path, summary: result.message || ('已写入 ' + path), at: Date.now() });
        agentStatus(result.message || ('已写入 ' + path), false);
        renderAgentMessages();
        updateAgentIdeSummary();
        if (AGENT.tabs.indexOf(path) >= 0) {
          delete AGENT.files[path];
          AGENT.tabs = AGENT.tabs.filter(function (item) { return item !== path; });
          if (AGENT.activePath === path) {
            AGENT.activePath = '';
            AGENT.editing = false;
          }
        }
        await openAgentFile(path);
        await loadAgentWorkspace();
      } else {
        agentStatus((result && result.error) || '应用修改失败', true);
      }
    } catch (e) {
      agentStatus('应用修改失败：' + (e && e.message ? e.message : String(e)), true);
    }
  }

  async function discardAgentEdit(id) {
    AGENT.discarded[id] = true;
    AGENT.messages.forEach(function (message) {
      (message.toolEvents || []).forEach(function (event) {
        if (event && event.edit && event.edit.id === id) event.edit.discarded = true;
      });
    });
    renderAgentMessages();
    if (window.electronAPI && window.electronAPI.agentDiscardEdit) {
      try { await window.electronAPI.agentDiscardEdit({ id: id }); } catch (e) {}
    }
  }

  function newAgentChat() {
    if (AGENT.busy && !window.confirm('Agent 正在运行，确定新建任务吗？')) return;
    if (AGENT.busy && window.electronAPI && window.electronAPI.aiAbort) window.electronAPI.aiAbort(AGENT.requestId);
    if (AGENT.messages.length && !AGENT.tasks.length) ensureAgentTask(currentAgentTaskTitle());
    AGENT.busy = false;
    AGENT.requestId = '';
    AGENT.messages = [];
    AGENT.applied = {};
    AGENT.discarded = {};
    AGENT.currentTaskTitle = '';
    renderAgentMessages();
    renderAgentTaskList();
    updateAgentComposer();
    updateAgentIdeSummary();
    agentStatus('', false);
    showAgentSurface('home');
  }

  function toggleAgentApproval() {
    AGENT.autoApprove = !AGENT.autoApprove;
    updateAgentLabels();
    notifyUi(AGENT.autoApprove ? '已切换为自动审批，Agent 的修改建议会直接写入文件。' : '已切换为手动审批，修改建议需要点击“应用修改”。');
    if (AGENT.view === 'panel') showAgentPanel('assistant');
  }

  function loadAgentTask(id) {
    var task = AGENT.tasks.filter(function (item) { return item.id === id; })[0];
    if (!task) return;
    AGENT.messages = task.messages || [];
    AGENT.currentTaskTitle = task.title;
    showAgentSurface('task');
    renderAgentMessages();
    renderAgentTaskList();
    updateAgentIdeSummary();
    if (AI.els.agentTaskTitle) AI.els.agentTaskTitle.textContent = task.title;
  }

  function startSpeechInput() {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      notifyUi('当前环境不支持语音输入，请使用键盘输入。');
      return;
    }
    try {
      var recognition = new SR();
      recognition.lang = 'zh-CN';
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;
      recognition.onresult = function (event) {
        var text = '';
        for (var i = event.resultIndex; i < event.results.length; i++) {
          text += event.results[i][0].transcript;
        }
        var input = (AGENT.view === 'task' && AI.els.agentInput) ? AI.els.agentInput : AI.els.agentHomeInput;
        if (input) {
          input.value = (input.value ? input.value + ' ' : '') + text;
          input.focus();
        }
        notifyUi('语音已转成文字');
      };
      recognition.onerror = function () { notifyUi('语音识别失败，请重试。'); };
      recognition.start();
      notifyUi('正在聆听…');
    } catch (e) {
      notifyUi('语音输入启动失败。');
    }
  }

  function bindEvents() {
    if (AI.els.send) AI.els.send.addEventListener('click', sendMessage);
    if (AI.els.stop) AI.els.stop.addEventListener('click', stopMessage);
    if (AI.els.newChat) AI.els.newChat.addEventListener('click', startNewChat);
    if (AI.els.clearChat) AI.els.clearChat.addEventListener('click', clearChat);
    if (AI.els.openConfig) AI.els.openConfig.addEventListener('click', openConfig);
    if (AI.els.openConfig2) AI.els.openConfig2.addEventListener('click', openConfig);
    if (AI.els.attach) AI.els.attach.addEventListener('click', function () {
      if (AI.els.fileInput) AI.els.fileInput.click();
    });
    if (AI.els.fileInput) AI.els.fileInput.addEventListener('change', function () {
      addFiles(this.files);
      this.value = '';
    });
    if (AI.els.attachments) AI.els.attachments.addEventListener('click', function (event) {
      var del = event.target.closest('[data-del]');
      if (del) removeAttachment(del.getAttribute('data-del'));
    });
    if (AI.els.lightbox) AI.els.lightbox.addEventListener('click', function (event) {
      if (event.target === AI.els.lightbox || event.target.closest('#ai-lightbox-x')) closeLightbox();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      if (AI.els.lightbox && !AI.els.lightbox.classList.contains('hidden')) {
        closeLightbox();
        return;
      }
      if (AI.els.memoryModal && !AI.els.memoryModal.classList.contains('hidden')) {
        closeMemory();
        return;
      }
      if (AI.els.settingsPage && !AI.els.settingsPage.classList.contains('hidden')) closeConfig();
    });
    if (AI.els.openMain) AI.els.openMain.addEventListener('click', function () {
      if (window.electronAPI && window.electronAPI.showMainWindow) window.electronAPI.showMainWindow();
    });
    if (AI.els.keyHelp) AI.els.keyHelp.addEventListener('click', function () {
      if (window.electronAPI && window.electronAPI.openExternal) {
        window.electronAPI.openExternal('https://platform.deepseek.com/api_keys');
      }
    });
    if (AI.els.settingsBack) AI.els.settingsBack.addEventListener('click', closeConfig);
    if (AI.els.settingsNav) {
      AI.els.settingsNav.addEventListener('click', function (event) {
        var tab = event.target.closest('.aw-settings-tab');
        if (tab) switchSettingsTab(tab.getAttribute('data-tab'));
      });
    }
    var providerCards = document.querySelectorAll('[data-provider]');
    for (var pi = 0; pi < providerCards.length; pi++) {
      providerCards[pi].addEventListener('click', function () {
        applyProvider(this.getAttribute('data-provider'));
      });
    }
    if (AI.els.configBase) {
      AI.els.configBase.addEventListener('input', function () {
        markProvider(providerFor({ baseUrl: this.value }));
      });
    }
    if (AI.els.configTemperature) {
      AI.els.configTemperature.addEventListener('input', function () {
        updateRangeOutput('ai-temperature-value', this.value, 1);
      });
    }
    if (AI.els.configTopP) {
      AI.els.configTopP.addEventListener('input', function () {
        updateRangeOutput('ai-topp-value', this.value, 2);
      });
    }
    if (AI.els.configInstructions) {
      AI.els.configInstructions.addEventListener('input', updateInstructionsCount);
    }
    if (AI.els.keyToggle) {
      AI.els.keyToggle.addEventListener('click', function () {
        if (!AI.els.configKey) return;
        var show = AI.els.configKey.type === 'password';
        AI.els.configKey.type = show ? 'text' : 'password';
        AI.els.keyToggle.textContent = show ? '隐藏' : '显示';
      });
    }
    if (AI.els.settingsReset) AI.els.settingsReset.addEventListener('click', resetConfig);
    if (AI.els.clearChats) AI.els.clearChats.addEventListener('click', clearAllChats);
    if (AI.els.providerAdd) AI.els.providerAdd.addEventListener('click', function () { openProviderForm(null); });
    if (AI.els.providerEmptyAdd) AI.els.providerEmptyAdd.addEventListener('click', function () { openProviderForm(null); });
    if (AI.els.providerCancel) AI.els.providerCancel.addEventListener('click', closeProviderForm);
    if (AI.els.providerSave) AI.els.providerSave.addEventListener('click', saveProvider);
    if (AI.els.providerTestSave) AI.els.providerTestSave.addEventListener('click', testProviderForm);
    if (AI.els.providerKeyToggle) {
      AI.els.providerKeyToggle.addEventListener('click', function () {
        if (!AI.els.providerKey) return;
        var show = AI.els.providerKey.type === 'password';
        AI.els.providerKey.type = show ? 'text' : 'password';
        AI.els.providerKeyToggle.textContent = show ? '隐藏' : '显示';
      });
    }
    if (AI.els.providerList) {
      AI.els.providerList.addEventListener('click', function (event) {
        var button = event.target.closest('[data-provider-action]');
        var item = event.target.closest('[data-provider-id]');
        if (!button || !item) return;
        var id = item.getAttribute('data-provider-id');
        var action = button.getAttribute('data-provider-action');
        if (action === 'activate') activateProviderById(id);
        else if (action === 'test') testProviderById(id, button);
        else if (action === 'edit') {
          var provider = getProviders().filter(function (entry) { return entry.id === id; })[0];
          if (provider) openProviderForm(provider);
        } else if (action === 'delete') deleteProviderById(id);
      });
    }
    if (AI.els.configSave) AI.els.configSave.addEventListener('click', saveConfig);
    if (AI.els.configTest) AI.els.configTest.addEventListener('click', testConfig);
    if (AI.els.memoryOpen) AI.els.memoryOpen.addEventListener('click', openMemory);
    if (AI.els.memoryClose) AI.els.memoryClose.addEventListener('click', closeMemory);
    if (AI.els.memoryDone) AI.els.memoryDone.addEventListener('click', closeMemory);
    if (AI.els.memoryClear) AI.els.memoryClear.addEventListener('click', clearMemory);
    if (AI.els.confirmOk) AI.els.confirmOk.addEventListener('click', function () { respondConfirm(true); });
    if (AI.els.confirmCancel) AI.els.confirmCancel.addEventListener('click', function () { respondConfirm(false); });
    if (AI.els.input) {
      AI.els.input.addEventListener('input', resizeInput);
      AI.els.input.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || event.isComposing) return;
        var enterToSend = !AI.config || AI.config.enterToSend !== false;
        if (enterToSend && !event.shiftKey) {
          event.preventDefault();
          sendMessage();
        } else if (!enterToSend && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          sendMessage();
        }
      });
      AI.els.input.addEventListener('paste', function (event) {
        var files = event.clipboardData && event.clipboardData.files;
        if (files && files.length) {
          event.preventDefault();
          addFiles(files);
        }
      });
    }
    var appRoot = document.querySelector('.aw-app');
    if (appRoot) {
      var dragDepth = 0;
      var hasFiles = function (event) {
        var types = event.dataTransfer && event.dataTransfer.types;
        return !!(types && Array.prototype.indexOf.call(types, 'Files') >= 0);
      };
      appRoot.addEventListener('dragenter', function (event) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth++;
        if (AI.els.drop) AI.els.drop.classList.add('show');
      });
      appRoot.addEventListener('dragover', function (event) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      });
      appRoot.addEventListener('dragleave', function (event) {
        if (!hasFiles(event)) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (!dragDepth && AI.els.drop) AI.els.drop.classList.remove('show');
      });
      appRoot.addEventListener('drop', function (event) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth = 0;
        if (AI.els.drop) AI.els.drop.classList.remove('show');
        addFiles(event.dataTransfer.files);
      });
    }
    document.addEventListener('dragover', function (event) {
      if (event.dataTransfer && Array.prototype.indexOf.call(event.dataTransfer.types || [], 'Files') >= 0) event.preventDefault();
    });
    document.addEventListener('drop', function (event) {
      if (event.dataTransfer && Array.prototype.indexOf.call(event.dataTransfer.types || [], 'Files') >= 0) event.preventDefault();
    });
    if (AI.els.messages) {
      AI.els.messages.addEventListener('click', function (event) {
        var link = event.target.closest('a[href]');
        if (link) {
          event.preventDefault();
          if (window.electronAPI && window.electronAPI.openExternal) {
            window.electronAPI.openExternal(link.href);
          }
          return;
        }
        var photo = event.target.closest('.ai-att-photo');
        if (photo && photo.getAttribute('data-full')) {
          openLightbox(photo.getAttribute('data-full'));
          return;
        }
        var btn = event.target.closest('.ai-suggestion');
        if (btn && AI.els.input) {
          AI.els.input.value = btn.getAttribute('data-prompt') || '';
          resizeInput();
          sendMessage();
        }
      });
    }
    if (AI.els.convList) {
      AI.els.convList.addEventListener('click', function (event) {
        var del = event.target.closest('.ai-conv-del');
        if (del) {
          event.stopPropagation();
          deleteConversation(del.getAttribute('data-del'));
          return;
        }
        var item = event.target.closest('.ai-conv-item');
        if (item) loadConversation(item.getAttribute('data-id'));
      });
    }
    if (AI.els.modeSwitch) {
      AI.els.modeSwitch.addEventListener('click', function (event) {
        var button = event.target.closest('[data-ai-mode]');
        if (button) switchAiMode(button.getAttribute('data-ai-mode'));
      });
    }
    if (AI.els.agentUpgrade) {
      AI.els.agentUpgrade.addEventListener('click', function () {
        if (window.electronAPI && window.electronAPI.agentRequestUpgrade) window.electronAPI.agentRequestUpgrade();
      });
    }
    if (AI.els.agentBackChat) AI.els.agentBackChat.addEventListener('click', function () { switchAiMode('chat'); });
    if (AI.els.agentOpenFolder) AI.els.agentOpenFolder.addEventListener('click', selectAgentWorkspace);
    if (AI.els.agentWorkspaceBtn) AI.els.agentWorkspaceBtn.addEventListener('click', selectAgentWorkspace);
    if (AI.els.agentRefresh) AI.els.agentRefresh.addEventListener('click', loadAgentWorkspace);
    if (AI.els.agentTree) {
      AI.els.agentTree.addEventListener('click', function (event) {
        var row = event.target.closest('[data-agent-path]');
        if (!row) return;
        var path = row.getAttribute('data-agent-path');
        if (row.getAttribute('data-agent-type') === 'dir') {
          AGENT.expanded[path] = !(AGENT.expanded[path] !== undefined ? AGENT.expanded[path] : true);
          renderAgentTree();
        } else {
          openAgentFile(path);
        }
      });
    }
    if (AI.els.agentTabs) {
      AI.els.agentTabs.addEventListener('click', function (event) {
        var close = event.target.closest('[data-agent-tab-close]');
        if (close) {
          event.stopPropagation();
          closeAgentTab(close.getAttribute('data-agent-tab-close'));
          return;
        }
        var tab = event.target.closest('[data-agent-tab]');
        if (tab) openAgentFile(tab.getAttribute('data-agent-tab'));
      });
    }
    if (AI.els.agentCode) AI.els.agentCode.addEventListener('dblclick', enterAgentEdit);
    if (AI.els.agentCodeInput) {
      AI.els.agentCodeInput.addEventListener('input', markAgentCodeDirty);
      AI.els.agentCodeInput.addEventListener('keydown', function (event) {
        if (event.key === 's' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          saveAgentFile();
        }
      });
    }
    if (AI.els.agentSave) AI.els.agentSave.addEventListener('click', saveAgentFile);
    if (AI.els.agentSend) AI.els.agentSend.addEventListener('click', function () { sendAgentMessage(); });
    if (AI.els.agentStop) AI.els.agentStop.addEventListener('click', stopAgentMessage);
    if (AI.els.agentNewChat) AI.els.agentNewChat.addEventListener('click', newAgentChat);
    if (AI.els.agentNewTask) AI.els.agentNewTask.addEventListener('click', newAgentChat);
    if (AI.els.agentRailNew) AI.els.agentRailNew.addEventListener('click', function () { switchAiMode('agent'); newAgentChat(); });
    if (AI.els.agentTitlebarMenu) {
      AI.els.agentTitlebarMenu.addEventListener('click', function (event) {
        var button = event.target.closest('[data-aw-menu]');
        if (button) openTitlebarMenu(button.getAttribute('data-aw-menu'), button);
      });
    }
    if (AI.els.agentNav) {
      AI.els.agentNav.addEventListener('click', function (event) {
        var button = event.target.closest('[data-agent-nav]');
        if (button) showAgentPanel(button.getAttribute('data-agent-nav'));
      });
    }
    if (AI.els.agentProjectRefresh) AI.els.agentProjectRefresh.addEventListener('click', loadAgentWorkspace);
    if (AI.els.agentHistoryBtn) AI.els.agentHistoryBtn.addEventListener('click', function () {
      if (AGENT.messages.length) showAgentSurface('task');
      else notifyUi('暂无任务，先描述你的需求。');
    });
    if (AI.els.agentRailTasks) AI.els.agentRailTasks.addEventListener('click', function () {
      if (AGENT.messages.length) showAgentSurface('task');
      else notifyUi('暂无任务，先描述你的需求。');
    });
    if (AI.els.agentSettings) AI.els.agentSettings.addEventListener('click', openConfig);
    if (AI.els.agentRailSettings) AI.els.agentRailSettings.addEventListener('click', openConfig);
    if (AI.els.agentIdeToggle) AI.els.agentIdeToggle.addEventListener('click', function () {
      showAgentSurface(AGENT.view === 'ide' ? (AGENT.messages.length ? 'task' : 'home') : 'ide');
    });
    if (AI.els.agentBackToTask) AI.els.agentBackToTask.addEventListener('click', function () {
      showAgentSurface(AGENT.messages.length ? 'task' : 'home');
    });
    if (AI.els.agentRailToggle) AI.els.agentRailToggle.addEventListener('click', function () {
      if (AI.els.agentShell) AI.els.agentShell.classList.toggle('side-collapsed');
    });
    if (AI.els.agentRailCollapse) AI.els.agentRailCollapse.addEventListener('click', function () {
      if (AI.els.agentShell) AI.els.agentShell.classList.toggle('side-collapsed');
    });
    if (AI.els.agentPanelBack) AI.els.agentPanelBack.addEventListener('click', function () {
      showAgentSurface(AGENT.messages.length ? 'task' : 'home');
    });
    if (AI.els.agentPanelBody) {
      AI.els.agentPanelBody.addEventListener('click', function (event) {
        var template = event.target.closest('[data-agent-template]');
        if (template) {
          showAgentSurface('home');
          if (AI.els.agentHomeInput) {
            AI.els.agentHomeInput.value = template.getAttribute('data-agent-template');
            AI.els.agentHomeInput.focus();
          }
          return;
        }
        var action = event.target.closest('[data-agent-panel-action]');
        if (action) {
          var name = action.getAttribute('data-agent-panel-action');
          if (name === 'settings') openConfig();
          else if (name === 'toggle-approval') toggleAgentApproval();
          else if (name === 'template-inspect') {
            showAgentSurface('home');
            if (AI.els.agentHomeInput) AI.els.agentHomeInput.value = '请巡检这个项目，列出结构和需要处理的问题。';
          }
          return;
        }
        var artifact = event.target.closest('[data-agent-open-artifact]');
        if (artifact) {
          showAgentSurface('ide');
          openAgentFile(artifact.getAttribute('data-agent-open-artifact'));
        }
      });
    }
    if (AI.els.agentTaskList) {
      AI.els.agentTaskList.addEventListener('click', function (event) {
        var item = event.target.closest('[data-agent-task]');
        if (item) loadAgentTask(item.getAttribute('data-agent-task'));
      });
    }
    if (AI.els.agentTaskBack) AI.els.agentTaskBack.addEventListener('click', function () { showAgentSurface('home'); });
    if (AI.els.agentHomeSend) AI.els.agentHomeSend.addEventListener('click', sendAgentHomeMessage);
    if (AI.els.agentHomeInput) {
      AI.els.agentHomeInput.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        sendAgentHomeMessage();
      });
    }
    if (AI.els.agentHomeAttach && AI.els.agentFileInput) AI.els.agentHomeAttach.addEventListener('click', function () { AI.els.agentFileInput.click(); });
    if (AI.els.agentHomeFiles && AI.els.agentFileInput) AI.els.agentHomeFiles.addEventListener('click', function () { AI.els.agentFileInput.click(); });
    if (AI.els.agentFileInput) {
      AI.els.agentFileInput.addEventListener('change', function () {
        addAgentFiles(this.files);
        this.value = '';
      });
    }
    if (AI.els.agentAttachments) {
      AI.els.agentAttachments.addEventListener('click', function (event) {
        var remove = event.target.closest('[data-agent-attach-remove]');
        if (!remove) return;
        AGENT.attachments.splice(Number(remove.getAttribute('data-agent-attach-remove')), 1);
        renderAgentAttachments();
      });
    }
    if (AI.els.agentLocalBtn) AI.els.agentLocalBtn.addEventListener('click', selectAgentWorkspace);
    if (AI.els.agentFolderPick) AI.els.agentFolderPick.addEventListener('click', selectAgentWorkspace);
    if (AI.els.agentTaskFolder) AI.els.agentTaskFolder.addEventListener('click', selectAgentWorkspace);
    if (AI.els.agentApproval) AI.els.agentApproval.addEventListener('click', toggleAgentApproval);
    if (AI.els.agentTaskApproval) AI.els.agentTaskApproval.addEventListener('click', toggleAgentApproval);
    if (AI.els.agentModel) AI.els.agentModel.addEventListener('click', openConfig);
    if (AI.els.agentTaskModel) AI.els.agentTaskModel.addEventListener('click', openConfig);
    if (AI.els.agentMic) AI.els.agentMic.addEventListener('click', startSpeechInput);
    if (AI.els.agentSuggestions) {
      AI.els.agentSuggestions.addEventListener('click', function (event) {
        var button = event.target.closest('[data-agent-suggest]');
        if (!button) return;
        var prompts = {
          '应用开发': '帮我开发一个页面，先阅读项目结构再给出实现方案。',
          '项目理解': '请阅读这个项目，说明它的目录结构、启动方式和主要模块。',
          '游戏创意': '基于当前项目，给我一个可以落地的小游戏创意并实现原型。',
          '工具脚本': '帮我写一个本地工具脚本，用于自动化处理重复工作。'
        };
        var key = button.getAttribute('data-agent-suggest');
        if (AI.els.agentHomeInput) {
          AI.els.agentHomeInput.value = prompts[key] || key;
          AI.els.agentHomeInput.focus();
        }
      });
    }
    if (AI.els.agentOpenFolder2) AI.els.agentOpenFolder2.addEventListener('click', selectAgentWorkspace);
    if (AI.els.agentRefresh2) AI.els.agentRefresh2.addEventListener('click', loadAgentWorkspace);
    document.addEventListener('keydown', function (event) {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key && event.key.toLowerCase() === 'n' && AGENT.mode === 'agent') {
        event.preventDefault();
        newAgentChat();
      }
    });
    if (AI.els.agentInput) {
      AI.els.agentInput.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        sendAgentMessage();
      });
      AI.els.agentInput.addEventListener('input', function () {
        var hint = AI.els.agentHint;
        if (hint) hint.textContent = 'Enter 发送，Shift + Enter 换行';
      });
    }
    if (AI.els.agentMessages) {
      AI.els.agentMessages.addEventListener('click', function (event) {
        var apply = event.target.closest('[data-agent-apply]');
        if (apply) {
          applyAgentEdit(apply.getAttribute('data-agent-apply'), apply.getAttribute('data-agent-edit-path'));
          return;
        }
        var discard = event.target.closest('[data-agent-discard]');
        if (discard) discardAgentEdit(discard.getAttribute('data-agent-discard'));
      });
    }
    if (window.electronAPI) {
      if (window.electronAPI.onAiToolEvent) window.electronAPI.onAiToolEvent(onToolEvent);
      if (window.electronAPI.onAiStream) window.electronAPI.onAiStream(onStreamEvent);
      if (window.electronAPI.onAiConfirm) window.electronAPI.onAiConfirm(onConfirmRequest);
      if (window.electronAPI.onAiConfirmCancel) window.electronAPI.onAiConfirmCancel(onConfirmCancelled);
    }
    window.addEventListener('focus', function () {
      if (AGENT.mode !== 'agent') return;
      loadAgentLicense().then(function () {
        if (AGENT.enabled) loadAgentWorkspace();
      });
    });
  }

  // ===== 急救箱：数据体检 + AI 软件自救 =====
  function faEl(id) {
    return document.getElementById(id);
  }

  function faStatus(text, isError) {
    var bar = faEl('ai-fa-statusbar');
    if (!bar) return;
    bar.textContent = text || '';
    bar.classList.toggle('show', !!text);
    bar.classList.toggle('error', !!isError);
  }

  function faLog(text, isError) {
    var box = faEl('ai-fa-log');
    if (!box) return;
    box.textContent = text || '';
    box.classList.toggle('error', !!isError);
  }

  function bindFirstAidEvents() {
    if (FA.bound) return;
    FA.bound = true;
    var on = function (id, handler) {
      var el = faEl(id);
      if (el) el.addEventListener('click', handler);
    };
    on('ai-fa-back-chat', function () { switchAiMode('chat'); });
    on('ai-fa-rediagnose', function () { runFirstAidDiagnose(); });
    on('ai-fa-repair', repairFirstAid);
    on('ai-fa-open-snapshots', function () {
      if (window.electronAPI && window.electronAPI.firstAidOpenFolder) {
        window.electronAPI.firstAidOpenFolder().then(function (res) {
          if (!res || !res.success) faLog('打开快照目录失败：' + ((res && res.error) || '未知错误'), true);
        }).catch(function () {});
      }
    });
    on('ai-fa-status-refresh', loadFirstAidStatus);
    on('ai-fa-build', buildFirstAid);
    on('ai-fa-apply', applyFirstAid);
    on('ai-fa-open-workspace', function () {
      if (window.electronAPI && window.electronAPI.firstAidModeOpen) {
        window.electronAPI.firstAidModeOpen().then(function (res) {
          if (!res || !res.success) faLog('打开工作区失败：' + ((res && res.error) || '未知错误'), true);
        }).catch(function () {});
      }
    });
    on('ai-fa-reset-workspace', resetFirstAidWorkspace);
    on('ai-fa-send', function () { sendFirstAidMessage(); });
    on('ai-fa-stop', function () {
      if (!FA.busy) return;
      if (window.electronAPI && window.electronAPI.aiAbort) window.electronAPI.aiAbort(FA.requestId);
      faStatus('已停止生成', false);
      var last = FA.messages[FA.messages.length - 1];
      if (last && last.role === 'assistant') last.typing = false;
      FA.busy = false;
      FA.requestId = '';
      renderFirstAidMessages();
      updateFirstAidComposer();
    });
    var input = faEl('ai-fa-input');
    if (input) {
      input.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        sendFirstAidMessage();
      });
    }
    var backups = faEl('ai-fa-backups');
    if (backups) {
      backups.addEventListener('click', function (event) {
        var btn = event.target.closest('[data-fa-rollback]');
        if (!btn) return;
        rollbackFirstAid(btn.getAttribute('data-fa-rollback'));
      });
    }
    var snapshots = faEl('ai-fa-snapshots');
    if (snapshots) {
      snapshots.addEventListener('click', function (event) {
        var btn = event.target.closest('[data-fa-snapshot]');
        if (!btn) return;
        rollbackFirstAidSnapshot(btn.getAttribute('data-fa-snapshot'));
      });
    }
  }

  function enterFirstAidMode() {
    bindFirstAidEvents();
    renderFirstAidMessages();
    updateFirstAidComposer();
    loadFirstAidStatus();
    if (!FA.diagnosed) runFirstAidDiagnose();
    else loadFirstAidSnapshots();
  }

  function renderFirstAidMessages() {
    var host = faEl('ai-fa-messages');
    if (!host) return;
    if (!FA.messages.length) {
      host.innerHTML = '<div class="aw-fa-welcome">' +
        '<b>把你想改的地方直接告诉我</b>' +
        '<p>例如：把首页的欢迎语改得更有诗意、调整某个页面的按钮位置、修复某个弹窗显示异常。</p>' +
        '<ul>' +
        '<li>所有修改只写入隔离工作区，不会直接改动正在运行的程序</li>' +
        '<li>修改完成后点击「构建新版本」，确认无误再「应用并重启」</li>' +
        '<li>应用前会自动备份当前版本，可随时一键回滚</li>' +
        '</ul></div>';
      return;
    }
    host.innerHTML = FA.messages.map(function (message) {
      var role = message.role === 'user' ? 'user' : 'assistant';
      var body = role === 'user'
        ? escapeHtml(message.content || '').replace(/\n/g, '<br>')
        : markdownToHtml(message.content || '');
      var tools = Array.isArray(message.toolEvents) ? message.toolEvents : [];
      var toolsHtml = tools.length ? '<div class="aw-agent-tools">' + tools.map(function (event) {
        return '<div class="aw-agent-tool ' + escapeHtml(event.status || 'done') + '">' +
          '<span class="spinner">' + (event.status === 'error' ? '!' : (event.status === 'done' ? '✓' : '')) + '</span>' +
          '<b>' + escapeHtml(event.title || event.name || '操作') + '</b>' +
          '<span>' + escapeHtml(event.summary || '') + '</span>' +
          '</div>';
      }).join('') + '</div>' : '';
      var typing = message.typing ? '<div class="aw-agent-tool"><span class="spinner"></span><b>急救箱 AI 正在处理</b><span>读取源码并写入工作区…</span></div>' : '';
      var thinkLive = !!message.reasoning && message.typing === true && (Date.now() - (message._thinkAt || 0) < 1400);
      var think = message.reasoning
        ? '<details class="ai-thinking' + (thinkLive ? ' is-live' : '') + '" open><summary>' +
          (thinkLive ? '<i class="ai-think-dot"></i>正在思考' : '思考过程') +
          '</summary><div class="ai-thinking-body">' + markdownToHtml(message.reasoning) + '</div></details>'
        : '';
      return '<div class="ai-msg ' + role + (message.typing ? ' fresh' : '') + (message.error ? ' error' : '') + '">' +
        '<div class="ai-avatar">' + (role === 'user' ? '你' : '急') + '</div>' +
        '<div class="ai-bubble">' + think + body + toolsHtml + typing + '</div>' +
        '</div>';
    }).join('');
    host.scrollTop = host.scrollHeight;
  }

  function updateFirstAidComposer() {
    var send = faEl('ai-fa-send');
    var stop = faEl('ai-fa-stop');
    var input = faEl('ai-fa-input');
    if (send) send.disabled = FA.busy;
    if (stop) stop.classList.toggle('hidden', !FA.busy);
    if (input) input.disabled = FA.busy;
  }

  function requestFirstAidMessages() {
    var result = [];
    FA.messages.forEach(function (message) {
      if (message.role === 'user' && message.content) result.push({ role: 'user', content: message.content });
      else if (message.role === 'assistant' && message.content && !message.error) result.push({ role: 'assistant', content: message.content });
    });
    return result.slice(-20);
  }

  function onFirstAidToolEvent(data) {
    if (!data) return;
    if (data.requestId && data.requestId !== FA.requestId) return;
    var assistant = FA.messages[FA.messages.length - 1];
    if (!assistant || assistant.role !== 'assistant') return;
    if (!Array.isArray(assistant.toolEvents)) assistant.toolEvents = [];
    assistant.toolEvents.push({
      name: data.name,
      title: data.title,
      status: data.status,
      summary: data.summary
    });
    renderFirstAidMessages();
    faStatus(data.summary || data.title || '正在处理…', data.status === 'error');
  }

  async function sendFirstAidMessage() {
    if (FA.busy) return;
    var input = faEl('ai-fa-input');
    var text = input ? String(input.value || '').trim() : '';
    if (!text) return;
    if (!AI.config || !AI.config.apiKeySet) {
      faStatus('请先在 AI 设置中填写 API Key。', true);
      openConfig();
      return;
    }
    if (!window.electronAPI || !window.electronAPI.agentChat) {
      faStatus('当前环境不支持急救箱。', true);
      return;
    }
    input.value = '';
    FA.messages.push({ role: 'user', content: text, at: Date.now() });
    FA.messages.push({ role: 'assistant', content: '', toolEvents: [], typing: true, at: Date.now() });
    FA.busy = true;
    FA.requestId = 'fa-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    renderFirstAidMessages();
    updateFirstAidComposer();
    faStatus('急救箱 AI 正在分析工作区…', false);
    var assistant = FA.messages[FA.messages.length - 1];
    try {
      var result = await window.electronAPI.agentChat({
        mode: 'firstaid',
        requestId: FA.requestId,
        messages: requestFirstAidMessages(),
        autoApprove: true
      });
      assistant.typing = false;
      if (result && result.success) {
        assistant.content = result.content || '已完成修改。';
        assistant.reasoning = result.reasoning || '';
        assistant.toolEvents = result.toolEvents || assistant.toolEvents || [];
        assistant.error = false;
        faStatus('修改已写入工作区，确认无误后点击「构建新版本」。', false);
        loadFirstAidStatus();
      } else {
        assistant.content = (result && result.error) || '急救箱 AI 请求失败。';
        assistant.error = true;
        faStatus((result && result.error) || '请求失败', true);
        if (result && result.needConfig) openConfig();
      }
    } catch (e) {
      assistant.typing = false;
      assistant.error = true;
      assistant.content = '请求失败：' + (e && e.message ? e.message : String(e));
      faStatus('请求失败，请检查网络或 API 设置。', true);
    } finally {
      FA.busy = false;
      FA.requestId = '';
      renderFirstAidMessages();
      updateFirstAidComposer();
    }
  }

  async function loadFirstAidStatus() {
    if (!window.electronAPI || !window.electronAPI.firstAidModeStatus) return;
    var meta = faEl('ai-fa-meta');
    try {
      var res = await window.electronAPI.firstAidModeStatus();
      if (!res || !res.success) {
        if (meta) meta.textContent = (res && res.error) || '工作区不可用';
        if (res && res.licenseRequired) faStatus(res.error, true);
        return;
      }
      FA.status = res;
      if (meta) {
        var lines = [];
        lines.push('工作区：' + res.workspace);
        lines.push('基础版本：v' + (res.baseVersion || res.appVersion || '') + ' · ' + res.fileCount + ' 个文件');
        lines.push(res.build
          ? '最近构建：' + new Date(res.build.at).toLocaleString('zh-CN', { hour12: false }) + ' · ' + formatSize(res.build.size) + ' · ' + res.build.files + ' 个文件'
          : '最近构建：尚未构建');
        meta.textContent = lines.join('\n');
        meta.classList.remove('error');
      }
      var applyBtn = faEl('ai-fa-apply');
      if (applyBtn) applyBtn.disabled = !res.build;
      var backups = faEl('ai-fa-backups');
      if (backups) {
        var list = res.backups || [];
        backups.innerHTML = list.length ? list.map(function (item) {
          var date = new Date(item.at || Date.now()).toLocaleString('zh-CN', { hour12: false });
          return '<div class="aw-fa-backup">' +
            '<div class="aw-fa-backup-text"><b>' + escapeHtml(item.name) + '</b><small>' + date + ' · ' + item.sizeText + '</small></div>' +
            '<button type="button" data-fa-rollback="' + escapeHtml(item.name) + '">回滚</button>' +
            '</div>';
        }).join('') : '<div class="aw-fa-empty">暂无备份，应用或回滚时会自动创建</div>';
      }
    } catch (e) {
      if (meta) meta.textContent = '读取工作区状态失败';
    }
  }

  async function buildFirstAid() {
    if (!window.electronAPI || !window.electronAPI.firstAidModeBuild) return;
    var btn = faEl('ai-fa-build');
    if (btn) btn.disabled = true;
    faLog('正在构建新版本，请稍候…');
    try {
      var res = await window.electronAPI.firstAidModeBuild();
      if (res && res.success) {
        faLog(res.message || '构建完成');
        faStatus('构建完成，确认修改无误后点击「应用并重启」。', false);
      } else {
        faLog((res && res.error) || '构建失败', true);
        faStatus((res && res.error) || '构建失败', true);
      }
    } catch (e) {
      faLog('构建失败：' + (e && e.message ? e.message : String(e)), true);
    } finally {
      if (btn) btn.disabled = false;
      loadFirstAidStatus();
    }
  }

  async function applyFirstAid() {
    if (!window.electronAPI || !window.electronAPI.firstAidModeApply) return;
    if (!window.confirm('将备份当前版本并替换为新构建的版本，软件会立即重启。确定应用吗？')) return;
    var btn = faEl('ai-fa-apply');
    if (btn) btn.disabled = true;
    faLog('正在备份当前版本并准备重启…');
    try {
      var res = await window.electronAPI.firstAidModeApply();
      if (res && res.success) {
        faLog(res.message || '正在重启…');
        faStatus('软件即将重启并应用新版本…', false);
      } else {
        faLog((res && res.error) || '应用失败', true);
        faStatus((res && res.error) || '应用失败', true);
        if (btn) btn.disabled = false;
      }
    } catch (e) {
      faLog('应用失败：' + (e && e.message ? e.message : String(e)), true);
      if (btn) btn.disabled = false;
    }
  }

  async function rollbackFirstAid(name) {
    if (!name) return;
    if (!window.electronAPI || !window.electronAPI.firstAidModeRollback) return;
    if (!window.confirm('确定回滚到备份「' + name + '」吗？当前版本会先自动备份，软件随后重启。')) return;
    faLog('正在回滚到 ' + name + '…');
    try {
      var res = await window.electronAPI.firstAidModeRollback(name);
      if (res && res.success) {
        faLog(res.message || '正在重启…');
        faStatus('软件即将重启并回滚…', false);
      } else {
        faLog((res && res.error) || '回滚失败', true);
      }
    } catch (e) {
      faLog('回滚失败：' + (e && e.message ? e.message : String(e)), true);
    }
  }

  async function resetFirstAidWorkspace() {
    if (!window.electronAPI || !window.electronAPI.firstAidModeReset) return;
    if (!window.confirm('重置会用当前运行的版本重新覆盖工作区，所有尚未构建的 AI 修改都会丢失。确定重置吗？')) return;
    faLog('正在重置工作区…');
    try {
      var res = await window.electronAPI.firstAidModeReset();
      if (res && res.success) {
        faLog('工作区已重置，共 ' + res.fileCount + ' 个文件');
        FA.messages = [];
        renderFirstAidMessages();
        loadFirstAidStatus();
      } else {
        faLog((res && res.error) || '重置失败', true);
      }
    } catch (e) {
      faLog('重置失败：' + (e && e.message ? e.message : String(e)), true);
    }
  }

  async function runFirstAidDiagnose() {
    if (!window.electronAPI || !window.electronAPI.firstAidDiagnose || FA.diagnosing) return;
    FA.diagnosing = true;
    var list = faEl('ai-fa-list');
    var summary = faEl('ai-fa-summary');
    if (list) list.innerHTML = '<div class="aw-fa-empty">正在体检…</div>';
    if (summary) summary.innerHTML = '';
    try {
      var res = await window.electronAPI.firstAidDiagnose();
      FA.diagnosed = true;
      if (!res || !res.success) {
        if (list) list.innerHTML = '<div class="aw-fa-empty">体检失败：' + escapeHtml((res && res.error) || '未知错误') + '</div>';
        return;
      }
      var iconMap = { ok: '✓', warn: '!', error: '×' };
      if (list) {
        list.innerHTML = (res.items || []).map(function (it) {
          return '<div class="aw-fa-item ' + it.status + '">' +
            '<span class="aw-fa-item-icon">' + (iconMap[it.status] || '·') + '</span>' +
            '<div class="aw-fa-item-text"><b>' + escapeHtml(it.label) + '</b><small>' + escapeHtml(it.detail) + '</small></div>' +
            '</div>';
        }).join('');
      }
      var s = res.summary || { ok: 0, warn: 0, error: 0 };
      if (summary) {
        summary.innerHTML =
          '<span class="aw-fa-pill ok">正常 ' + s.ok + '</span>' +
          '<span class="aw-fa-pill warn">提醒 ' + s.warn + '</span>' +
          '<span class="aw-fa-pill error">异常 ' + s.error + '</span>';
      }
    } catch (e) {
      if (list) list.innerHTML = '<div class="aw-fa-empty">体检失败：' + escapeHtml(e && e.message ? e.message : '未知错误') + '</div>';
    } finally {
      FA.diagnosing = false;
      loadFirstAidSnapshots();
    }
  }

  async function repairFirstAid() {
    if (!window.electronAPI || !window.electronAPI.firstAidRepair) return;
    if (!window.confirm('将先自动保存当前数据快照，再尝试修复损坏的数据文件。是否继续？')) return;
    try {
      var res = await window.electronAPI.firstAidRepair();
      if (!res || !res.success) {
        faStatus('修复失败：' + ((res && res.error) || '未知错误'), true);
        return;
      }
      faStatus('修复完成：成功 ' + res.fixed + ' 项，失败 ' + res.failed + ' 项。', res.failed > 0);
      runFirstAidDiagnose();
    } catch (e) {
      faStatus('修复失败：' + (e && e.message ? e.message : '未知错误'), true);
    }
  }

  async function loadFirstAidSnapshots() {
    var host = faEl('ai-fa-snapshots');
    if (!host || !window.electronAPI || !window.electronAPI.firstAidSnapshots) return;
    try {
      var res = await window.electronAPI.firstAidSnapshots();
      var list = (res && res.snapshots) || [];
      if (!list.length) {
        host.innerHTML = '<div class="aw-fa-empty">暂无快照，执行修复或回滚时会自动创建</div>';
        return;
      }
      host.innerHTML = list.map(function (s) {
        var date = s.time ? new Date(s.time).toLocaleString('zh-CN', { hour12: false }) : '';
        return '<div class="aw-fa-backup">' +
          '<div class="aw-fa-backup-text"><b>' + escapeHtml(s.name) + '</b><small>' + date + ' · ' + s.files + ' 个文件</small></div>' +
          '<button type="button" data-fa-snapshot="' + escapeHtml(s.name) + '">回滚</button>' +
          '</div>';
      }).join('');
    } catch (e) {
      host.innerHTML = '<div class="aw-fa-empty">读取快照失败</div>';
    }
  }

  async function rollbackFirstAidSnapshot(name) {
    if (!name) return;
    if (!window.electronAPI || !window.electronAPI.firstAidRollback) return;
    if (!window.confirm('确定回滚到数据快照「' + name + '」吗？回滚前会自动保存当前数据快照。')) return;
    try {
      var res = await window.electronAPI.firstAidRollback(name);
      if (!res || !res.success) {
        faStatus('回滚失败：' + ((res && res.error) || '未知错误'), true);
        return;
      }
      faStatus('回滚成功，共恢复 ' + res.restored.length + ' 个数据文件。', false);
      runFirstAidDiagnose();
    } catch (e) {
      faStatus('回滚失败：' + (e && e.message ? e.message : '未知错误'), true);
    }
  }

  AI.init = function () {
    if (AI.initialized) return;
    AI.initialized = true;
    AI.els = {
      messages: byId('ai-messages'),
      input: byId('ai-input'),
      inputHint: byId('ai-input-hint'),
      send: byId('ai-send'),
      stop: byId('ai-stop'),
      statusbar: byId('ai-statusbar'),
      title: byId('ai-title'),
      subtitle: byId('ai-subtitle'),
      attachments: byId('ai-attachments'),
      attach: byId('ai-attach'),
      fileInput: byId('ai-file-input'),
      drop: byId('ai-drop'),
      lightbox: byId('ai-lightbox'),
      lightboxImg: byId('ai-lightbox-img'),
      lightboxClose: byId('ai-lightbox-x'),
      convList: byId('ai-conv-list'),
      newChat: byId('ai-new-chat'),
      clearChat: byId('ai-clear-chat'),
      openConfig: byId('ai-open-config'),
      openConfig2: byId('ai-open-config-2'),
      openMain: byId('ai-open-main'),
      keyHelp: byId('ai-key-help'),
      settingsPage: byId('ai-settings-page'),
      settingsBack: byId('ai-settings-back'),
      settingsNav: byId('ai-settings-nav'),
      settingsReset: byId('ai-settings-reset'),
      clearChats: byId('ai-settings-clear-chats'),
      configKey: byId('ai-config-key'),
      keyToggle: byId('ai-key-toggle'),
      configKeyStatus: byId('ai-config-key-status'),
      configBase: byId('ai-config-base'),
      configModel: byId('ai-config-model'),
      configTemperature: byId('ai-config-temperature'),
      configTopP: byId('ai-config-topp'),
      configMaxTokens: byId('ai-config-maxtokens'),
      configContext: byId('ai-config-context'),
      configInstructions: byId('ai-config-instructions'),
      configStyle: byId('ai-config-style'),
      configLanguage: byId('ai-config-language'),
      configData: byId('ai-config-data'),
      configMemory: byId('ai-config-memory'),
      configSaveHistory: byId('ai-config-save-history'),
      configEnter: byId('ai-config-enter'),
      configAutoScroll: byId('ai-config-autoscroll'),
      configTimestamps: byId('ai-config-timestamps'),
      configThinking: byId('ai-config-thinking'),
      configFontSize: byId('ai-config-fontsize'),
      memoryOpen: byId('ai-memory-open'),
      memoryModal: byId('ai-memory-modal'),
      memoryClose: byId('ai-memory-close'),
      memoryDone: byId('ai-memory-done'),
      memoryClear: byId('ai-memory-clear'),
      memoryList: byId('ai-memory-list'),
      configStatus: byId('ai-config-status'),
      configSave: byId('ai-config-save'),
      configTest: byId('ai-config-test'),
      providerList: byId('ai-provider-list'),
      providerEmpty: byId('ai-provider-empty'),
      providerAdd: byId('ai-provider-add'),
      providerEmptyAdd: byId('ai-provider-empty-add'),
      providerForm: byId('ai-provider-form'),
      providerFormTitle: byId('ai-provider-form-title'),
      providerName: byId('ai-provider-name'),
      providerBase: byId('ai-provider-base'),
      providerModel: byId('ai-provider-model'),
      providerKey: byId('ai-provider-key'),
      providerKeyToggle: byId('ai-provider-key-toggle'),
      providerFormStatus: byId('ai-provider-form-status'),
      providerTestSave: byId('ai-provider-test-save'),
      providerSave: byId('ai-provider-save'),
      providerCancel: byId('ai-provider-cancel'),
      confirmModal: byId('ai-confirm-modal'),
      confirmSummary: byId('ai-confirm-summary'),
      confirmArgs: byId('ai-confirm-args'),
      confirmOk: byId('ai-confirm-ok'),
      confirmCancel: byId('ai-confirm-cancel'),
      editionBadge: byId('ai-edition-badge'),
      modeSwitch: byId('ai-mode-switch'),
      agentView: byId('ai-agent-view'),
      firstAidView: byId('ai-firstaid-view'),
      agentLock: byId('ai-agent-lock'),
      agentUpgrade: byId('ai-agent-upgrade'),
      agentBackChat: byId('ai-agent-back-chat'),
      agentOpenFolder: byId('ai-agent-open-folder'),
      agentRefresh: byId('ai-agent-refresh'),
      agentWorkspaceBtn: byId('ai-agent-workspace-btn'),
      agentWorkspaceName: byId('ai-agent-workspace-name'),
      agentWorkspacePath: byId('ai-agent-workspace-path'),
      agentTree: byId('ai-agent-tree'),
      agentTreeEmpty: byId('ai-agent-tree-empty'),
      agentTabs: byId('ai-agent-tabs'),
      agentFilePath: byId('ai-agent-file-path'),
      agentFileState: byId('ai-agent-file-state'),
      agentSave: byId('ai-agent-save'),
      agentCodeEmpty: byId('ai-agent-code-empty'),
      agentCodeView: byId('ai-agent-code-view'),
      agentLineNumbers: byId('ai-agent-line-numbers'),
      agentCode: byId('ai-agent-code'),
      agentCodeInput: byId('ai-agent-code-input'),
      agentEditorInfo: byId('ai-agent-editor-info'),
      agentCursor: byId('ai-agent-cursor'),
      agentMessages: byId('ai-agent-messages'),
      agentStatus: byId('ai-agent-status'),
      agentInput: byId('ai-agent-input'),
      agentHint: byId('ai-agent-hint'),
      agentStop: byId('ai-agent-stop'),
      agentSend: byId('ai-agent-send'),
      agentNewChat: byId('ai-agent-new-chat'),
      agentTitlebarMenu: byId('ai-titlebar-menu'),
      agentShell: byId('ai-agent-shell'),
      agentSidebar: byId('ai-agent-sidebar'),
      agentNewTask: byId('ai-agent-new-task'),
      agentNav: byId('ai-agent-nav'),
      agentProjectRefresh: byId('ai-agent-project-refresh'),
      agentTaskList: byId('ai-agent-task-list'),
      agentHistoryBtn: byId('ai-agent-history-btn'),
      agentUserEdition: byId('ai-agent-user-edition'),
      agentSettings: byId('ai-agent-settings'),
      agentRailSettings: byId('ai-agent-rail-settings'),
      agentRailNew: byId('ai-agent-rail-new'),
      agentRailTasks: byId('ai-agent-rail-tasks'),
      agentRailToggle: byId('ai-agent-rail-toggle'),
      agentRailCollapse: byId('ai-agent-rail-collapse'),
      agentCrumb: byId('ai-agent-crumb'),
      agentCrumbText: byId('ai-agent-crumb-text'),
      agentIdeToggle: byId('ai-agent-ide-toggle'),
      agentHome: byId('ai-agent-home'),
      agentHomeInput: byId('ai-agent-home-input'),
      agentHomeAttach: byId('ai-agent-home-attach'),
      agentHomeFiles: byId('ai-agent-home-files'),
      agentHomeSend: byId('ai-agent-home-send'),
      agentAttachments: byId('ai-agent-attachments'),
      agentFileInput: byId('ai-agent-file-input'),
      agentApproval: byId('ai-agent-approval'),
      agentApprovalLabel: byId('ai-agent-approval-label'),
      agentTaskApproval: byId('ai-agent-task-approval'),
      agentTaskApprovalLabel: byId('ai-agent-task-approval-label'),
      agentTaskFolder: byId('ai-agent-task-folder'),
      agentTaskFolderLabel: byId('ai-agent-task-folder-label'),
      agentModel: byId('ai-agent-model'),
      agentModelLabel: byId('ai-agent-model-label'),
      agentTaskModel: byId('ai-agent-task-model'),
      agentTaskModelLabel: byId('ai-agent-task-model-label'),
      agentMic: byId('ai-agent-mic'),
      agentLocalBtn: byId('ai-agent-local-btn'),
      agentFolderPick: byId('ai-agent-folder-pick'),
      agentFolderLabel: byId('ai-agent-folder-label'),
      agentSuggestions: byId('ai-agent-suggestions'),
      agentPanel: byId('ai-agent-panel'),
      agentPanelBack: byId('ai-agent-panel-back'),
      agentPanelTitle: byId('ai-agent-panel-title'),
      agentPanelBody: byId('ai-agent-panel-body'),
      agentTask: byId('ai-agent-task'),
      agentTaskBack: byId('ai-agent-task-back'),
      agentTaskTitle: byId('ai-agent-task-title'),
      agentIde: byId('ai-agent-ide'),
      agentOpenFolder2: byId('ai-agent-open-folder-2'),
      agentRefresh2: byId('ai-agent-refresh-2'),
      agentIdeTaskSummary: byId('ai-agent-ide-task-summary'),
      agentBackToTask: byId('ai-agent-back-to-task'),
      agentToast: byId('ai-agent-toast')
    };
    loadHistory();
    bindEvents();
    renderConversationList();
    renderMessages();
    updateTitle();
    updateComposer();
    applyAgentLicenseState();
    applyAgentTheme('chat');
    renderAgentMessages();
    renderAgentEditor();
    renderAgentTaskList();
    updateAgentIdeSummary();
    updateAgentComposer();
    updateAgentLabels();
    showAgentSurface('home');
    loadAgentLicense();
    loadConfig(false).then(function () {
      applyUiPreferences();
      renderMessages();
      updateAgentLabels();
    });
    document.body.classList.add('aw-ready');
    if (AI.els.input) setTimeout(function () { AI.els.input.focus(); }, 120);
  };

  AI.init();
})();
