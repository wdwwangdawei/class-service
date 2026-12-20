const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';
const AI_CONFIG_FILE = 'ai-config.json';

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function parseCellScore(cell) {
  const text = String(cell || '').trim();
  if (text === '') return 0;
  const matches = text.match(/[+-]?\d+(\.\d+)?/g);
  if (matches && matches.length > 0) {
    const cleaned = text.replace(/[\s+-]|(\d+(\.\d+)?)/g, '');
    if (cleaned === '') {
      let sum = 0;
      for (const m of matches) sum += parseFloat(m);
      return round2(sum);
    }
  }
  const positive = ['√', '到', '出勤', '是', 'y', 'yes'];
  const negative = ['×', 'x', '缺', '缺席', '否', 'n', 'no'];
  const lower = text.toLowerCase();
  if (positive.includes(lower) || positive.includes(text)) return 1;
  if (negative.includes(lower) || negative.includes(text)) return 0;
  return 0;
}

function isNumericExpression(text) {
  const s = String(text || '').trim();
  if (s === '') return true;
  const matches = s.match(/[+-]?\d+(\.\d+)?/g);
  if (!matches || !matches.length) return false;
  return s.replace(/[\s+-]|(\d+(\.\d+)?)/g, '') === '';
}

function formatPoints(points) {
  const n = round2(points);
  return (n > 0 ? '+' : '') + n;
}

function recomputeQuantTable(table) {
  if (!table || !Array.isArray(table.rows)) return;
  if ((table.type || 'ranking') !== 'ranking') return;
  if (!table.group_ranks) table.group_ranks = {};
  for (const row of table.rows) {
    if (!Array.isArray(row.cells)) row.cells = [];
    let total = 0;
    for (const cell of row.cells) total += parseCellScore(cell);
    row.total_score = round2(total);
  }
  const isRealRow = row => row && String(row.name || '').trim() !== '' && String(row.name || '').trim() !== '——';
  const realRows = table.rows.filter(isRealRow);
  table.rows.forEach(row => { row.personal_rank = ''; });
  const ranked = realRows.slice().sort((a, b) => b.total_score - a.total_score);
  let rank = 0;
  for (let i = 0; i < ranked.length; i++) {
    if (i === 0 || ranked[i].total_score < ranked[i - 1].total_score) rank++;
    ranked[i].personal_rank = '第' + rank + '名';
  }
  const groupScores = {};
  for (const row of table.rows) {
    const g = String(row.group || 1);
    groupScores[g] = round2((groupScores[g] || 0) + (Number(row.total_score) || 0));
  }
  table.group_scores = groupScores;
  const groups = Object.keys(groupScores)
    .filter(g => realRows.some(row => String(row.group) === String(g)))
    .map(g => ({ group: g, score: groupScores[g] }))
    .sort((a, b) => b.score - a.score);
  rank = 0;
  for (let i = 0; i < groups.length; i++) {
    if (i === 0 || groups[i].score < groups[i - 1].score) rank++;
    table.group_ranks[String(groups[i].group)] = '第' + rank + '名';
  }
}

function maskKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 10) return s.slice(0, 2) + '****' + s.slice(-2);
  return s.slice(0, 5) + '****' + s.slice(-4);
}

function todayString() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function createAiService(deps) {
  const {
    ipcMain,
    safeStorage,
    dataDir,
    dialog,
    showMainWindow,
    sendMainWindowMessage,
    getLicenseInfo,
    hasFeature,
    loadTables,
    saveTables,
    loadRoster,
    saveRoster,
    loadRank,
    loadHomework,
    saveHomework,
    loadDuty,
    saveDuty,
    saveRank,
    recalcAllStars,
    listAutoBackups,
    restoreAutoBackup,
    applySettings,
    getSettingsSnapshot,
    getScheduleSnapshot,
    openTableInMain,
    notifyDataChanged,
    showIslandAlert,
    convertFile,
    createTable,
    weekLabels,
    navigateMainPage,
    requestExportTarget,
    writeExportFile,
    readTextFile,
    exportTableFile,
    captureAppScreenshot,
    getUiState,
    readVisibleText,
    highlightElement,
    firstAid
  } = deps;

  const configFile = path.join(dataDir, AI_CONFIG_FILE);
  const secretsFile = path.join(dataDir, 'secrets.json');
  const memoryFile = path.join(dataDir, 'ai-memory.json');
  const activeRequests = new Map();
  const pendingConfirmations = new Map();
  let registered = false;

  function loadSecretsFile() {
    try {
      if (!fs.existsSync(secretsFile)) return {};
      return JSON.parse(fs.readFileSync(secretsFile, 'utf-8').replace(/^\uFEFF/, ''));
    } catch (e) {
      return {};
    }
  }

  function saveSecretsFile(secrets) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(secretsFile, JSON.stringify(secrets, null, 2), 'utf-8');
  }

  function getStoredApiKey() {
    const secrets = loadSecretsFile();
    try {
      if (secrets.aiApiKeyEnc && safeStorage && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(secrets.aiApiKeyEnc, 'base64'));
      }
    } catch (e) {
      return '';
    }
    return typeof secrets.aiApiKey === 'string' ? secrets.aiApiKey : '';
  }

  function setStoredApiKey(key) {
    const secrets = loadSecretsFile();
    const value = String(key || '').trim();
    if (!value) {
      delete secrets.aiApiKeyEnc;
      delete secrets.aiApiKey;
      saveSecretsFile(secrets);
      return;
    }
    try {
      if (safeStorage && safeStorage.isEncryptionAvailable()) {
        secrets.aiApiKeyEnc = safeStorage.encryptString(value).toString('base64');
        delete secrets.aiApiKey;
      } else {
        secrets.aiApiKey = value;
        delete secrets.aiApiKeyEnc;
      }
    } catch (e) {
      secrets.aiApiKey = value;
      delete secrets.aiApiKeyEnc;
    }
    saveSecretsFile(secrets);
  }

  function getProviderApiKey(id) {
    const secrets = loadSecretsFile();
    const record = secrets.aiProviderKeys && secrets.aiProviderKeys[String(id || '')];
    if (!record) return '';
    try {
      if (record.enc && safeStorage && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(record.enc, 'base64'));
      }
    } catch (e) {
      return '';
    }
    return typeof record.plain === 'string' ? record.plain : '';
  }

  function setProviderApiKey(id, key) {
    const providerId = String(id || '');
    if (!providerId) return;
    const secrets = loadSecretsFile();
    const map = secrets.aiProviderKeys && typeof secrets.aiProviderKeys === 'object' ? secrets.aiProviderKeys : {};
    const value = String(key || '').trim();
    if (!value) {
      delete map[providerId];
    } else {
      try {
        if (safeStorage && safeStorage.isEncryptionAvailable()) {
          map[providerId] = { enc: safeStorage.encryptString(value).toString('base64') };
        } else {
          map[providerId] = { plain: value };
        }
      } catch (e) {
        map[providerId] = { plain: value };
      }
    }
    secrets.aiProviderKeys = map;
    saveSecretsFile(secrets);
  }

  function defaultConfig() {
    return {
      baseUrl: DEFAULT_BASE_URL,
      model: DEFAULT_MODEL,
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
      responseLanguage: 'zh',
      providers: [],
      agentWorkspace: ''
    };
  }

  function loadAiConfig() {
    let data = {};
    try {
      if (fs.existsSync(configFile)) {
        data = JSON.parse(fs.readFileSync(configFile, 'utf-8').replace(/^\uFEFF/, ''));
      }
    } catch (e) {
      data = {};
    }
    const cfg = Object.assign(defaultConfig(), data && typeof data === 'object' ? data : {});
    cfg.baseUrl = String(cfg.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(cfg.baseUrl)) cfg.baseUrl = DEFAULT_BASE_URL;
    cfg.model = String(cfg.model || DEFAULT_MODEL).trim().slice(0, 120);
    const temperature = Number(cfg.temperature);
    cfg.temperature = Math.min(1, Math.max(0, Number.isFinite(temperature) ? temperature : 0.7));
    cfg.topP = Math.min(1, Math.max(0, Number.isFinite(Number(cfg.topP)) ? Number(cfg.topP) : 1));
    cfg.maxTokens = Math.min(8192, Math.max(0, parseInt(cfg.maxTokens, 10) || 0));
    cfg.contextLimit = Math.min(50, Math.max(4, parseInt(cfg.contextLimit, 10) || 20));
    cfg.allowData = cfg.allowData !== false;
    cfg.longTermMemory = cfg.longTermMemory === true;
    cfg.saveHistory = cfg.saveHistory !== false;
    cfg.enterToSend = cfg.enterToSend !== false;
    cfg.autoScroll = cfg.autoScroll !== false;
    cfg.showTimestamps = cfg.showTimestamps === true;
    cfg.showThinking = cfg.showThinking !== false;
    cfg.uiFontSize = cfg.uiFontSize === 'large' ? 'large' : 'normal';
    cfg.customInstructions = String(cfg.customInstructions || '').slice(0, 2000);
    cfg.responseStyle = ['balanced', 'concise', 'detailed'].indexOf(cfg.responseStyle) >= 0 ? cfg.responseStyle : 'balanced';
    cfg.responseLanguage = ['zh', 'en', 'auto'].indexOf(cfg.responseLanguage) >= 0 ? cfg.responseLanguage : 'zh';
    const seenProviders = {};
    cfg.providers = (Array.isArray(cfg.providers) ? cfg.providers : [])
      .filter(p => p && typeof p === 'object')
      .map(p => {
        const id = String(p.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
        const baseUrl = String(p.baseUrl || '').trim().replace(/\/+$/, '').slice(0, 300);
        return {
          id,
          name: String(p.name || '').trim().slice(0, 40),
          baseUrl,
          model: String(p.model || '').trim().slice(0, 120)
        };
      })
      .filter(p => p.id && p.name && p.model && /^https?:\/\//i.test(p.baseUrl) && !seenProviders[p.id] && (seenProviders[p.id] = true))
      .slice(0, 20);
    cfg.agentWorkspace = String(cfg.agentWorkspace || '').trim().slice(0, 500);
    return cfg;
  }

  function saveAiConfig(cfg) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2), 'utf-8');
    return cfg;
  }

  function publicConfig() {
    const cfg = loadAiConfig();
    const key = getStoredApiKey();
    return {
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      temperature: cfg.temperature,
      topP: cfg.topP,
      maxTokens: cfg.maxTokens,
      contextLimit: cfg.contextLimit,
      allowData: cfg.allowData,
      longTermMemory: cfg.longTermMemory,
      saveHistory: cfg.saveHistory,
      enterToSend: cfg.enterToSend,
      autoScroll: cfg.autoScroll,
      showTimestamps: cfg.showTimestamps,
      showThinking: cfg.showThinking,
      uiFontSize: cfg.uiFontSize,
      customInstructions: cfg.customInstructions,
      responseStyle: cfg.responseStyle,
      responseLanguage: cfg.responseLanguage,
      providers: cfg.providers.map(provider => ({
        id: provider.id,
        name: provider.name,
        baseUrl: provider.baseUrl,
        model: provider.model,
        hasKey: !!getProviderApiKey(provider.id),
        active: provider.baseUrl === cfg.baseUrl && provider.model === cfg.model
      })),
      apiKeySet: !!key,
      apiKeyMasked: maskKey(key)
    };
  }

  function loadAiMemory() {
    try {
      if (!fs.existsSync(memoryFile)) return { version: 1, entries: [] };
      const data = JSON.parse(fs.readFileSync(memoryFile, 'utf-8').replace(/^\uFEFF/, ''));
      const entries = Array.isArray(data && data.entries) ? data.entries : [];
      return {
        version: 1,
        entries: entries
          .filter(item => item && String(item.text || '').trim())
          .map(item => ({
            id: String(item.id || crypto.randomUUID()),
            text: String(item.text || '').trim().slice(0, 500),
            createdAt: item.createdAt || new Date().toISOString(),
            updatedAt: item.updatedAt || item.createdAt || new Date().toISOString()
          }))
          .slice(-50)
      };
    } catch (e) {
      return { version: 1, entries: [] };
    }
  }

  function saveAiMemory(data) {
    fs.mkdirSync(dataDir, { recursive: true });
    const entries = Array.isArray(data && data.entries) ? data.entries.slice(-50) : [];
    fs.writeFileSync(memoryFile, JSON.stringify({ version: 1, entries }, null, 2), 'utf-8');
    return entries;
  }

  const exportHistoryFile = path.join(dataDir, 'ai-export-history.json');

  function loadExportHistory() {
    try {
      if (!fs.existsSync(exportHistoryFile)) return [];
      const data = JSON.parse(fs.readFileSync(exportHistoryFile, 'utf-8').replace(/^\uFEFF/, ''));
      return Array.isArray(data) ? data.slice(0, 50) : [];
    } catch (e) {
      return [];
    }
  }

  function logExport(item) {
    try {
      const list = loadExportHistory();
      list.unshift(Object.assign({ at: new Date().toLocaleString('zh-CN', { hour12: false }) }, item));
      fs.writeFileSync(exportHistoryFile, JSON.stringify(list.slice(0, 50), null, 2), 'utf-8');
    } catch (e) {}
  }

  const MAX_UNDO = 10;
  const undoStack = [];
  const redoStack = [];
  const NO_SNAPSHOT_TOOLS = ['undo_last_action', 'redo_last_action', 'memory_save', 'memory_delete', 'template_save'];

  function captureDataSnapshot() {
    const clone = value => JSON.parse(JSON.stringify(value === undefined ? null : value));
    let tables = [];
    let roster = { version: 1, students: [] };
    let rank = { students: [], exams: [] };
    let homework = { version: 1, records: [] };
    let duty = { tasks: [], days: {} };
    try { tables = clone(loadTables() || []); } catch (e) {}
    try { roster = clone(loadRoster() || roster); } catch (e) {}
    try { rank = clone(loadRank() || rank); } catch (e) {}
    try { homework = clone(loadHomework() || homework); } catch (e) {}
    try { duty = clone(loadDuty() || duty); } catch (e) {}
    return { tables, roster, rank, homework, duty };
  }

  function restoreDataSnapshot(snapshot) {
    if (!snapshot) throw new Error('没有可恢复的数据快照');
    const clone = value => JSON.parse(JSON.stringify(value));
    saveTables(clone(snapshot.tables || []));
    saveRoster(clone(snapshot.roster || { version: 1, students: [] }));
    saveRank(clone(snapshot.rank || { students: [], exams: [] }));
    saveHomework(clone(snapshot.homework || { version: 1, records: [] }));
    saveDuty(clone(snapshot.duty || { tasks: [], days: {} }));
    try { if (typeof recalcAllStars === 'function') recalcAllStars(); } catch (e) {}
    notify('all');
  }

  function recordUndoEntry(label, before, after) {
    undoStack.push({
      label: String(label || 'AI 操作'),
      at: new Date().toLocaleString('zh-CN', { hour12: false }),
      before,
      after
    });
    while (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack.length = 0;
  }

  function accessError() {
    if (!hasFeature('ai')) {
      return {
        success: false,
        error: 'AI 助手需要专业版 Pro，请先在设置中激活对应版本。',
        licenseRequired: true
      };
    }
    return null;
  }

  const AGENT_MAX_FILE_BYTES = 1024 * 1024;
  const AGENT_MAX_TREE = 2600;
  const AGENT_IGNORED_DIRS = new Set([
    '.git', '.svn', '.hg', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt',
    'coverage', '__pycache__', '.venv', 'venv', 'env', 'target', '.idea', '.vscode',
    '.cache', '.parcel-cache', 'tmp', 'temp', '.DS_Store'
  ]);
  const AGENT_IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
  const agentEditStore = new Map();

  function agentAccessError() {
    const denied = accessError();
    if (denied) return denied;
    if (!hasFeature('agent')) {
      return {
        success: false,
        error: '创作者 Agent 需要创作者版授权，请先在设置中激活创作者版。',
        licenseRequired: true,
        upgradeFeature: '创作者 Agent'
      };
    }
    return null;
  }

  function isFirstAidMode(mode) {
    return mode === 'firstaid';
  }

  function firstAidRoot() {
    if (!firstAid || typeof firstAid.ensure !== 'function') {
      throw new Error('急救箱工作区暂不可用');
    }
    const result = firstAid.ensure();
    if (!result || !result.success || !result.workspace) {
      throw new Error((result && result.error) || '急救箱工作区创建失败');
    }
    return result.workspace;
  }

  function resolveAgentRoot(mode) {
    return isFirstAidMode(mode) ? firstAidRoot() : getAgentWorkspace();
  }

  function agentModeAccessError(mode) {
    return isFirstAidMode(mode) ? accessError() : agentAccessError();
  }

  function getAgentWorkspace() {
    const cfg = loadAiConfig();
    const dir = String(cfg.agentWorkspace || '').trim();
    if (!dir) return '';
    try {
      return fs.statSync(dir).isDirectory() ? dir : '';
    } catch (e) {
      return '';
    }
  }

  function setAgentWorkspace(dir) {
    const cfg = loadAiConfig();
    cfg.agentWorkspace = String(dir || '').trim();
    saveAiConfig(cfg);
    return cfg.agentWorkspace;
  }

  function isInsidePath(root, target) {
    const rel = path.relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  function agentRelativePath(abs, root) {
    const base = root || getAgentWorkspace();
    return path.relative(base, abs).split(path.sep).join('/');
  }

  function agentSafePath(input, root) {
    const base = root || getAgentWorkspace();
    if (!base) throw new Error('还没有打开项目文件夹');
    const raw = String(input || '').replace(/\\/g, '/').trim();
    if (raw.indexOf('\0') >= 0) throw new Error('文件路径不合法');
    const rootAbs = path.resolve(base);
    const abs = path.resolve(rootAbs, raw);
    if (!isInsidePath(rootAbs, abs)) throw new Error('只能访问当前项目文件夹内的文件');
    if (fs.existsSync(abs)) {
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) throw new Error('暂不支持读取符号链接');
    }
    let existingParent = abs;
    while (!fs.existsSync(existingParent)) {
      const parent = path.dirname(existingParent);
      if (parent === existingParent) break;
      existingParent = parent;
    }
    try {
      const realRoot = fs.realpathSync(rootAbs);
      const realParent = fs.realpathSync(existingParent);
      if (!isInsidePath(realRoot, realParent)) throw new Error('文件路径超出了项目文件夹');
    } catch (e) {
      if (/超出了项目文件夹/.test(e.message)) throw e;
    }
    return abs;
  }

  function isBinaryBuffer(buffer) {
    const limit = Math.min(buffer.length, 8000);
    for (let i = 0; i < limit; i++) if (buffer[i] === 0) return true;
    return false;
  }

  function agentTree(dir, depth, state, root) {
    if (state.count >= AGENT_MAX_TREE || depth > 7) return [];
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return [];
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    const nodes = [];
    for (const entry of entries) {
      if (state.count >= AGENT_MAX_TREE) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && AGENT_IGNORED_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory() && AGENT_IGNORED_FILES.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        state.count++;
        nodes.push({
          type: 'dir',
          name: entry.name,
          path: agentRelativePath(full, root),
          children: agentTree(full, depth + 1, state, root)
        });
      } else if (entry.isFile()) {
        state.count++;
        let size = 0;
        try { size = fs.statSync(full).size; } catch (e) {}
        nodes.push({
          type: 'file',
          name: entry.name,
          path: agentRelativePath(full, root),
          size
        });
      }
    }
    return nodes;
  }

  function getAgentWorkspaceState(mode) {
    const workspace = resolveAgentRoot(mode);
    if (!workspace) return { success: true, workspace: '', name: '', tree: [] };
    return {
      success: true,
      workspace,
      name: isFirstAidMode(mode) ? '急救箱工作区' : (path.basename(workspace) || workspace),
      tree: agentTree(workspace, 0, { count: 0 }, workspace)
    };
  }

  function readAgentFile(rel, root) {
    const abs = agentSafePath(rel, root);
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new Error('这不是一个文件');
    if (stat.size > AGENT_MAX_FILE_BYTES) throw new Error('文件超过 1MB，暂不支持在 Agent 中读取');
    const buffer = fs.readFileSync(abs);
    if (isBinaryBuffer(buffer)) throw new Error('这是二进制文件，无法作为文本读取');
    return { abs, content: buffer.toString('utf8') };
  }

  function diffLines(oldText, newText) {
    const oldLines = oldText ? oldText.split('\n') : [];
    const newLines = newText ? newText.split('\n') : [];
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
    let oldEnd = oldLines.length;
    let newEnd = newLines.length;
    while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    const oldMid = oldLines.slice(prefix, oldEnd);
    const newMid = newLines.slice(prefix, newEnd);
    const midDiff = [];
    if (oldMid.length * newMid.length <= 900000) {
      const n = oldMid.length;
      const m = newMid.length;
      const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
      for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
          dp[i][j] = oldMid[i] === newMid[j]
            ? dp[i + 1][j + 1] + 1
            : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (oldMid[i] === newMid[j]) {
          midDiff.push({ type: 'same', text: oldMid[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
          i++;
          j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          midDiff.push({ type: 'del', text: oldMid[i], oldLine: prefix + i + 1, newLine: null });
          i++;
        } else {
          midDiff.push({ type: 'add', text: newMid[j], oldLine: null, newLine: prefix + j + 1 });
          j++;
        }
      }
      while (i < n) {
        midDiff.push({ type: 'del', text: oldMid[i], oldLine: prefix + i + 1, newLine: null });
        i++;
      }
      while (j < m) {
        midDiff.push({ type: 'add', text: newMid[j], oldLine: null, newLine: prefix + j + 1 });
        j++;
      }
    } else {
      oldMid.forEach((line, index) => midDiff.push({ type: 'del', text: line, oldLine: prefix + index + 1, newLine: null }));
      newMid.forEach((line, index) => midDiff.push({ type: 'add', text: line, oldLine: null, newLine: prefix + index + 1 }));
    }
    const lines = [];
    for (let i = 0; i < prefix; i++) {
      lines.push({ type: 'same', text: oldLines[i], oldLine: i + 1, newLine: i + 1 });
    }
    midDiff.forEach(item => lines.push(item));
    const suffixStart = oldEnd;
    for (let i = suffixStart; i < oldLines.length; i++) {
      const newIndex = newEnd + (i - suffixStart);
      lines.push({ type: 'same', text: oldLines[i], oldLine: i + 1, newLine: newIndex + 1 });
    }
    const additions = lines.filter(item => item.type === 'add').length;
    const deletions = lines.filter(item => item.type === 'del').length;
    return { lines, additions, deletions };
  }

  function writeAgentEditRecord(edit) {
    const workspace = edit.root || getAgentWorkspace();
    if (!workspace || !isInsidePath(path.resolve(workspace), edit.abs)) {
      return { success: false, error: '项目文件夹已变化，请重新生成修改' };
    }
    let current = '';
    if (fs.existsSync(edit.abs)) {
      const stat = fs.lstatSync(edit.abs);
      if (stat.isSymbolicLink() || !stat.isFile()) return { success: false, error: '目标不是可编辑文件' };
      current = fs.readFileSync(edit.abs, 'utf8');
    }
    if (current !== edit.before) {
      return { success: false, error: '文件在写入前已被修改，请重新读取后再修改' };
    }
    fs.mkdirSync(path.dirname(edit.abs), { recursive: true });
    fs.writeFileSync(edit.abs, edit.after, 'utf8');
    return { success: true, path: edit.path, size: Buffer.byteLength(edit.after, 'utf8') };
  }

  function agentToolDefs(autoApprove, rootDir) {
    rootDir = rootDir || getAgentWorkspace();
    return [
      {
        name: 'agent_list_files',
        title: '查看项目文件',
        description: '列出当前项目工作区的文件树。修改代码前先了解项目结构。',
        parameters: {
          type: 'object',
          properties: {
            dir: { type: 'string', description: '相对项目根目录的子目录，留空表示根目录' },
            depth: { type: 'integer', description: '最大深度，默认 4，最大 7' }
          }
        },
        run: args => {
          if (!rootDir) throw new Error('还没有打开项目文件夹');
          const start = args && args.dir ? agentSafePath(args.dir, rootDir) : rootDir;
          const maxDepth = Math.min(7, Math.max(1, parseInt(args && args.depth, 10) || 4));
          const tree = agentTree(start, 0, { count: 0 }, rootDir);
          const trim = (nodes, level) => nodes.map(node => {
            if (node.type !== 'dir') return node;
            return { type: 'dir', name: node.name, path: node.path, children: level < maxDepth ? trim(node.children || [], level + 1) : [] };
          });
          return { success: true, root: rootDir, dir: args && args.dir ? String(args.dir) : '', tree: trim(tree, 1) };
        },
        summarize: args => (args && args.dir ? '查看目录 ' + args.dir : '查看项目结构')
      },
      {
        name: 'agent_read_file',
        title: '读取代码文件',
        description: '读取项目中的文本文件。修改文件前必须先读取原文。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对项目根目录的文件路径' },
            startLine: { type: 'integer', description: '可选，起始行（从 1 开始）' },
            endLine: { type: 'integer', description: '可选，结束行' }
          },
          required: ['path']
        },
        run: args => {
          const file = readAgentFile(args && args.path, rootDir);
          const lines = file.content.split('\n');
          let start = Math.max(1, parseInt(args && args.startLine, 10) || 1);
          let end = Math.min(lines.length, parseInt(args && args.endLine, 10) || lines.length);
          if (end < start) end = start;
          const content = lines.slice(start - 1, end).join('\n');
          return {
            success: true,
            path: String(args.path).replace(/\\/g, '/'),
            startLine: start,
            endLine: end,
            totalLines: lines.length,
            content: content.slice(0, 80000),
            truncated: content.length > 80000
          };
        },
        summarize: args => String(args && args.path || '读取文件')
      },
      {
        name: 'agent_search',
        title: '搜索项目代码',
        description: '在当前项目内搜索文本，返回文件名、行号和匹配行。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '要搜索的文本' },
            file: { type: 'string', description: '可选，只搜索文件名包含该字符串的文件' }
          },
          required: ['query']
        },
        run: args => {
          const query = String(args && args.query || '').trim();
          if (!query) throw new Error('请输入搜索内容');
          const root = rootDir;
          if (!root) throw new Error('还没有打开项目文件夹');
          const filter = String(args && args.file || '').toLowerCase();
          const matches = [];
          const walk = dir => {
            if (matches.length >= 80) return;
            let entries = [];
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
            for (const entry of entries) {
              if (matches.length >= 80) return;
              if (entry.isSymbolicLink()) continue;
              if (entry.isDirectory() && AGENT_IGNORED_DIRS.has(entry.name)) continue;
              if (!entry.isDirectory() && AGENT_IGNORED_FILES.has(entry.name)) continue;
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                walk(full);
                continue;
              }
              if (!entry.isFile()) continue;
              if (filter && entry.name.toLowerCase().indexOf(filter) < 0) continue;
              let stat;
              try { stat = fs.statSync(full); } catch (e) { continue; }
              if (stat.size > 512 * 1024) continue;
              let buffer;
              try { buffer = fs.readFileSync(full); } catch (e) { continue; }
              if (isBinaryBuffer(buffer)) continue;
              const lines = buffer.toString('utf8').split('\n');
              for (let i = 0; i < lines.length && matches.length < 80; i++) {
                if (lines[i].toLowerCase().indexOf(query.toLowerCase()) >= 0) {
                  matches.push({
                    path: agentRelativePath(full, root),
                    line: i + 1,
                    text: lines[i].slice(0, 240)
                  });
                }
              }
            }
          };
          walk(root);
          return { success: true, query, matches };
        },
        summarize: args => '搜索 “' + String(args && args.query || '') + '”'
      },
      {
        name: autoApprove ? 'agent_write_file' : 'agent_propose_edit',
        title: autoApprove ? '写入代码文件' : '生成代码修改建议',
        description: autoApprove
          ? '将完整文件内容直接写入项目（新建或覆盖已有文件）。修改已有文件前必须先读取原文件。写入成功会返回 applied:true，可以继续修改其他文件。'
          : '提交一份完整的文件修改建议（不是写入磁盘）。用户会在界面查看差异并决定是否应用。修改已有文件前必须先读取原文件；创建新文件时 content 为完整内容。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对项目根目录的文件路径' },
            content: { type: 'string', description: '修改后的完整文件内容；新建文件时为完整初始内容' },
            summary: { type: 'string', description: '一句话说明这次修改做了什么' }
          },
          required: ['path', 'content']
        },
        run: args => {
          const rel = String(args && args.path || '').replace(/\\/g, '/').trim();
          if (!rel) throw new Error('缺少文件路径');
          const content = String(args && args.content == null ? '' : args.content);
          if (content.length > 800000) throw new Error('单个文件修改不能超过 800KB');
          if (content.indexOf('\0') >= 0) throw new Error('文件内容不能包含空字符');
          const abs = agentSafePath(rel, rootDir);
          let before = '';
          let exists = false;
          if (fs.existsSync(abs)) {
            const stat = fs.lstatSync(abs);
            if (stat.isSymbolicLink()) throw new Error('暂不支持修改符号链接');
            if (!stat.isFile()) throw new Error('目标不是文件');
            if (stat.size > AGENT_MAX_FILE_BYTES) throw new Error('原文件超过 1MB，暂不支持修改');
            const buffer = fs.readFileSync(abs);
            if (isBinaryBuffer(buffer)) throw new Error('二进制文件不能通过 Agent 修改');
            before = buffer.toString('utf8');
            exists = true;
          }
          if (exists && before === content) {
            return { success: true, noChange: true, message: '文件内容没有变化，无需修改', path: rel };
          }
          const diff = diffLines(before, content);
          const id = crypto.randomUUID();
          const now = Date.now();
          for (const [key, value] of agentEditStore) {
            if (now - value.createdAt > 60 * 60 * 1000) agentEditStore.delete(key);
          }
          const summary = String(args && args.summary || '').slice(0, 200);
          const record = { id, path: rel, abs, before, after: content, createdAt: now, summary, root: rootDir };
          agentEditStore.set(id, record);
          let message = '';
          if (autoApprove) {
            const written = writeAgentEditRecord(record);
            if (!written.success) {
              agentEditStore.delete(id);
              throw new Error(written.error);
            }
            agentEditStore.delete(id);
            message = '已写入 ' + rel;
          }
          return {
            success: true,
            applied: !!autoApprove,
            message,
            path: rel,
            exists,
            summary,
            additions: diff.additions,
            deletions: diff.deletions,
            diff: diff.lines.slice(0, 220),
            truncated: diff.lines.length > 220,
            edit: {
              id,
              path: rel,
              exists,
              summary,
              applied: !!autoApprove,
              additions: diff.additions,
              deletions: diff.deletions,
              diff: diff.lines.slice(0, 220),
              truncated: diff.lines.length > 220
            }
          };
        },
        summarize: args => (autoApprove ? '写入 ' : '修改 ') + String(args && args.path || '')
      }
    ];
  }

  function agentToolsForApi(toolDefs) {
    return toolDefs.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters }
    }));
  }

  function agentSystemPrompt(cfg, autoApprove, rootDir, mode) {
    const firstAidMode = isFirstAidMode(mode);
    const workspace = rootDir || getAgentWorkspace();
    const state = workspace ? agentTree(workspace, 0, { count: 0 }, workspace) : [];
    const top = state.slice(0, 40).map(node => node.type === 'dir' ? node.name + '/' : node.name).join('  ');
    const writeRule = autoApprove
      ? '当前为自动写入模式：修改或新建代码文件时调用 agent_write_file，提交完整文件内容。工具会立即写入磁盘，返回 applied:true 表示已经保存；不要要求用户再点击“应用修改”，也不要把完整代码只贴在回复里。'
      : '当前为手动确认模式：修改或新建代码文件时调用 agent_propose_edit，提交完整文件内容。该工具只生成建议和差异，用户点击“应用修改”后才会保存；不要声称已经写入。';
    if (firstAidMode) {
      return [
        '你是“班级服务管理系统”的急救箱 AI，负责在隔离工作区中修复或改进本软件自身的源码。',
        '当前工作区是软件的完整源码副本：' + (workspace || '未就绪') + '。',
        '工作区顶层内容：' + (top || '（空）'),
        '你的所有修改只会写入这个隔离副本，不会直接影响正在运行的软件；用户需要点击「构建新版本」→「应用并重启」后修改才会生效，并且可以随时一键回滚。',
        '需求明确时直接动手修改，不要只给方案或代码片段。修改已有文件前必须先使用 agent_read_file 读取原文；可以用 agent_list_files / agent_search 了解结构。',
        writeRule,
        '保持原有技术栈、代码风格和目录结构，改动尽量小而完整，不要无必要地重写整个文件，也不要删除与需求无关的功能。',
        '不要访问工作区之外的文件，不要执行终端命令，不要编造文件内容或运行结果。',
        '完成一组修改后，用简洁中文说明改了哪些文件、关键变化，并提醒用户：需要构建新版本并应用重启后才会生效。',
        '回答语言：' + (cfg.responseLanguage === 'en' ? '英文' : (cfg.responseLanguage === 'auto' ? '跟随用户提问的语言' : '简体中文')) + '。'
      ].join('\n');
    }
    const prompt = [
      '你是“班级服务管理系统”的创作者 Agent，一名可以直接和用户对话、并直接读写本地项目代码的 AI 编程助手。',
      '当前工作区：' + (workspace || '未打开') + '。',
      '工作区顶层内容：' + (top || '（空）'),
      '你可以直接回答用户的问题，也可以直接动手修改项目。需求明确时先实现，不要只给方案或代码片段；需要了解项目时先使用 agent_list_files / agent_search / agent_read_file。修改已有文件前必须先读取该文件。',
      writeRule,
      workspace
        ? '只访问当前工作区内的文件，不要尝试访问系统目录、用户主目录或其他项目。不要执行终端命令，也不要编造文件内容或运行结果。'
        : '当前没有打开项目文件夹：可以先正常对话；如果用户要求读写代码，请提示他在首页打开项目文件夹。',
      '保持项目原有技术栈、代码风格和目录结构；改动尽量小而完整；不要无必要地重写整个文件。',
      '完成一组修改后，用简洁中文说明改了哪些文件、关键变化，以及用户下一步可以做什么。',
      '回答语言：' + (cfg.responseLanguage === 'en' ? '英文' : (cfg.responseLanguage === 'auto' ? '跟随用户提问的语言' : '简体中文')) + '。'
    ];
    if (cfg.showThinking !== false) {
      prompt.push('在调用工具或给出最终回答前，先用 <thinking>...</thinking> 简要说明你的判断和下一步；不要写长篇推理，也不要在最终回答里重复。');
    }
    return prompt.join('\n');
  }

  async function handleAgentChat(event, payload) {
    const mode = payload && payload.mode === 'firstaid' ? 'firstaid' : 'agent';
    const denied = mode === 'firstaid' ? accessError() : agentAccessError();
    if (denied) return denied;
    const cfg = loadAiConfig();
    const key = getStoredApiKey();
    if (!key) return { success: false, error: '还没有配置 API Key。请打开 AI 设置填写。', needConfig: true };
    const input = normalizeMessages(payload && payload.messages, cfg);
    if (!input.length) return { success: false, error: '请输入内容' };
    const autoApprove = mode === 'firstaid' ? true : !(payload && payload.autoApprove === false);
    let rootDir = '';
    if (mode === 'firstaid') {
      try {
        rootDir = firstAidRoot();
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    } else {
      rootDir = getAgentWorkspace();
    }
    const toolDefs = agentToolDefs(autoApprove, rootDir);
    const toolMap = {};
    toolDefs.forEach(tool => { toolMap[tool.name] = tool; });
    const requestId = String((payload && payload.requestId) || crypto.randomUUID());
    const controller = new AbortController();
    activeRequests.set(requestId, controller);
    const toolEvents = [];
    try {
      const messages = [{ role: 'system', content: agentSystemPrompt(cfg, autoApprove, rootDir, mode) }].concat(input);
      const tools = agentToolsForApi(toolDefs);
      let thinking = '';
      const streamDelta = chunk => {
        try {
          event.sender.send('ai:stream', {
            requestId,
            mode,
            reasoning: chunk.reasoning || '',
            content: chunk.content || ''
          });
        } catch (e) {}
      };
      for (let round = 0; round < 18; round++) {
        if (controller.signal.aborted) throw new Error('已停止生成');
        const data = await callChat(cfg, key, messages, tools, controller.signal, streamDelta);
        const choice = data && data.choices && data.choices[0];
        const message = choice && choice.message;
        if (!message) throw new Error('接口没有返回有效消息');
        const parsed = splitThinking(message.content || '');
        const nativeThinking = String(message.reasoning_content || message.reasoning || '').trim();
        if (nativeThinking) thinking += (thinking ? '\n\n' : '') + nativeThinking;
        if (parsed.thinking) thinking += (thinking ? '\n\n' : '') + parsed.thinking;
        const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        if (calls.length) {
          messages.push({ role: 'assistant', content: message.content || '', tool_calls: calls });
          for (const call of calls) {
            const name = call && call.function && call.function.name;
            const tool = toolMap[name];
            const args = parseToolArgs(call && call.function && call.function.arguments);
            let result;
            let status = 'done';
            if (!tool) {
              result = { error: '未知工具：' + name };
              status = 'error';
            } else {
              try {
                result = await tool.run(args);
              } catch (e) {
                result = { error: e && e.message ? e.message : String(e) };
                status = 'error';
              }
            }
            const evt = {
              mode,
              name,
              title: tool ? tool.title : name,
              status,
              summary: tool && tool.summarize ? tool.summarize(args) : (tool ? tool.title : name)
            };
            if (result && result.edit) evt.edit = result.edit;
            if (result && result.applied) evt.applied = true;
            if (result && result.error) evt.error = result.error;
            toolEvents.push(evt);
            try { event.sender.send('ai:tool-event', Object.assign({ requestId }, evt)); } catch (e) {}
            messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 60000) });
          }
          continue;
        }
        const content = parsed.content;
        if (!content) throw new Error('AI 没有返回内容，请换一种说法');
        return { success: true, requestId, content, reasoning: thinking.trim(), toolEvents };
      }
      throw new Error('工具调用次数过多，请把任务拆小一点');
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      return {
        success: false,
        requestId,
        error: message === '已停止生成' ? '已停止生成' : message,
        aborted: message === '已停止生成'
      };
    } finally {
      activeRequests.delete(requestId);
    }
  }

  function normalizeBaseUrl(input) {
    let base = String(input || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) throw new Error('接口地址必须以 http:// 或 https:// 开头');
    if (base.length > 300) throw new Error('接口地址过长');
    return base;
  }

  function chatUrl(baseUrl) {
    const base = normalizeBaseUrl(baseUrl);
    return /\/chat\/completions$/i.test(base) ? base : base + '/chat/completions';
  }

  function requestJson(url, headers, payload, signal) {
    return new Promise((resolve, reject) => {
      let parsed;
      try {
        parsed = new URL(url);
      } catch (e) {
        reject(new Error('接口地址格式不正确'));
        return;
      }
      const lib = parsed.protocol === 'http:' ? http : https;
      const body = Buffer.from(JSON.stringify(payload), 'utf-8');
      const req = lib.request(parsed, {
        method: 'POST',
        headers: Object.assign({
          'Content-Type': 'application/json',
          'Content-Length': body.length
        }, headers || {})
      }, res => {
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) {
            req.destroy(new Error('接口返回内容过大'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let data = null;
          try {
            data = text ? JSON.parse(text) : {};
          } catch (e) {
            reject(new Error('接口返回的不是有效 JSON：' + text.slice(0, 160)));
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const apiMessage = data && data.error && (data.error.message || data.error.code);
            reject(new Error('API ' + res.statusCode + '：' + (apiMessage || text.slice(0, 200) || '请求失败')));
            return;
          }
          resolve(data);
        });
        res.on('error', err => reject(err));
      });
      req.setTimeout(180000, () => req.destroy(new Error('请求超时，请检查网络或接口地址')));
      req.on('error', err => reject(err));
      if (signal) {
        if (signal.aborted) {
          req.destroy(new Error('已停止生成'));
          return;
        }
        signal.addEventListener('abort', () => req.destroy(new Error('已停止生成')), { once: true });
      }
      req.write(body);
      req.end();
    });
  }

  function requestChatStream(url, headers, payload, signal, onDelta) {
    return new Promise((resolve, reject) => {
      let parsed;
      try {
        parsed = new URL(url);
      } catch (e) {
        reject(new Error('接口地址格式不正确'));
        return;
      }
      const lib = parsed.protocol === 'http:' ? http : https;
      const body = Buffer.from(JSON.stringify(payload), 'utf-8');
      const req = lib.request(parsed, {
        method: 'POST',
        headers: Object.assign({
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          Accept: 'text/event-stream'
        }, headers || {})
      }, res => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf-8');
            let msg = text.slice(0, 200);
            try {
              const data = JSON.parse(text);
              msg = (data && data.error && (data.error.message || data.error.code)) || msg;
            } catch (e) {}
            reject(new Error('API ' + res.statusCode + '：' + (msg || '请求失败')));
          });
          return;
        }
        const message = { role: 'assistant', content: '', reasoning_content: '', tool_calls: [] };
        const callIndex = {};
        let buffer = '';
        let total = 0;
        res.setEncoding('utf-8');
        res.on('data', chunk => {
          total += chunk.length;
          if (total > 12 * 1024 * 1024) {
            req.destroy(new Error('接口返回内容过大'));
            return;
          }
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx).replace(/\r$/, '');
            buffer = buffer.slice(idx + 1);
            if (!line || line.charAt(0) === ':') continue;
            if (line.slice(0, 5) !== 'data:') continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            let json;
            try {
              json = JSON.parse(data);
            } catch (e) {
              continue;
            }
            const choice = json && json.choices && json.choices[0];
            const delta = choice && (choice.delta || choice.message);
            if (!delta) continue;
            const reasoning = String(delta.reasoning_content || delta.reasoning || '');
            const content = typeof delta.content === 'string' ? delta.content : '';
            if (reasoning) message.reasoning_content += reasoning;
            if (content) message.content += content;
            if (reasoning || content) {
              try {
                onDelta({ reasoning, content });
              } catch (e) {}
            }
            if (Array.isArray(delta.tool_calls)) {
              delta.tool_calls.forEach(call => {
                const i = typeof call.index === 'number' ? call.index : 0;
                if (!callIndex[i]) callIndex[i] = { id: '', type: 'function', function: { name: '', arguments: '' } };
                const target = callIndex[i];
                if (call.id) target.id = call.id;
                if (call.function) {
                  if (call.function.name) target.function.name += call.function.name;
                  if (call.function.arguments) target.function.arguments += call.function.arguments;
                }
              });
            }
          }
        });
        res.on('end', () => {
          const list = Object.keys(callIndex)
            .sort((a, b) => Number(a) - Number(b))
            .map(k => {
              const item = callIndex[k];
              if (!item.id) item.id = 'call_' + k;
              return item;
            });
          if (list.length) message.tool_calls = list;
          resolve({ choices: [{ message }] });
        });
        res.on('error', err => reject(err));
      });
      req.setTimeout(180000, () => req.destroy(new Error('请求超时，请检查网络或接口地址')));
      req.on('error', err => reject(err));
      if (signal) {
        if (signal.aborted) {
          req.destroy(new Error('已停止生成'));
          return;
        }
        signal.addEventListener('abort', () => req.destroy(new Error('已停止生成')), { once: true });
      }
      req.write(body);
      req.end();
    });
  }

  async function callChat(cfg, key, messages, tools, signal, onDelta) {
    const streaming = typeof onDelta === 'function';
    const payload = {
      model: cfg.model || DEFAULT_MODEL,
      messages,
      temperature: cfg.temperature,
      top_p: cfg.topP,
      stream: streaming
    };
    if (cfg.maxTokens > 0) payload.max_tokens = cfg.maxTokens;
    if (tools && tools.length) {
      payload.tools = tools;
      payload.tool_choice = 'auto';
    }
    const headers = {
      Authorization: 'Bearer ' + key,
      'User-Agent': 'ClassServiceManager'
    };
    if (streaming) {
      return requestChatStream(chatUrl(cfg.baseUrl), headers, payload, signal, onDelta);
    }
    return requestJson(chatUrl(cfg.baseUrl), headers, payload, signal);
  }

  function normalizeMessages(input, cfg) {
    if (!Array.isArray(input)) return [];
    const result = [];
    const maxMessages = Math.min(50, Math.max(4, parseInt(cfg && cfg.contextLimit, 10) || 20));
    let charBudget = 160000;
    let imageBudget = 6;
    for (let i = input.length - 1; i >= 0 && result.length < maxMessages; i--) {
      const item = input[i];
      if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue;
      let content = '';
      let textLength = 0;
      if (Array.isArray(item.content)) {
        if (item.role !== 'user') continue;
        const parts = [];
        for (const part of item.content) {
          if (!part || typeof part !== 'object') continue;
          if (part.type === 'text') {
            const text = String(part.text || '');
            if (!text) continue;
            const remain = Math.max(0, Math.min(40000, charBudget) - textLength);
            if (remain <= 0) break;
            const slice = text.slice(0, remain);
            parts.push({ type: 'text', text: slice });
            textLength += slice.length;
          } else if (part.type === 'image_url' && imageBudget > 0) {
            const url = String((part.image_url && part.image_url.url) || '');
            if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(url) && url.length <= 8 * 1024 * 1024) {
              parts.push({ type: 'image_url', image_url: { url } });
              imageBudget--;
            }
          }
        }
        if (!parts.length) continue;
        if (!parts.some(p => p.type === 'text')) parts.unshift({ type: 'text', text: '请查看图片。' });
        content = parts;
      } else {
        content = String(item.content || '').trim().slice(0, 40000);
        textLength = content.length;
      }
      if (!content || (!textLength && !Array.isArray(content))) continue;
      if (textLength > charBudget && result.length) break;
      charBudget -= textLength;
      result.unshift({ role: item.role, content });
    }
    return result;
  }

  function getTables() {
    try {
      return loadTables() || [];
    } catch (e) {
      return [];
    }
  }

  function quantTables() {
    return getTables().filter(t => (t.type || 'ranking') === 'ranking');
  }

  function scoreTables() {
    return getTables().filter(t => t.type === 'score');
  }

  function resolveQuantTable(args, tables) {
    const list = tables || quantTables();
    if (!list.length) throw new Error('还没有班级量化表');
    const wanted = String(args.tableName || '').trim();
    if (wanted) {
      const found = list.filter(t => String(t.name || '').includes(wanted));
      if (!found.length) throw new Error('找不到量化表：' + wanted + '。现有：' + list.map(t => t.name).join('、'));
      if (found.length > 1) throw new Error('有多张匹配的量化表，请更精确：' + found.map(t => t.name).join('、'));
      return found[0];
    }
    if (list.length === 1) return list[0];
    throw new Error('有多张量化表，请指定 tableName：' + list.map(t => t.name).join('、'));
  }

  function findStudentRow(table, studentName) {
    const name = String(studentName || '').trim();
    if (!name) throw new Error('请提供学生姓名');
    const exact = table.rows.filter(row => String(row.name || '').trim() === name);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw new Error('表中有多个同名学生，请先手动区分');
    const partial = table.rows.filter(row => String(row.name || '').trim().includes(name));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) throw new Error('匹配到多个学生：' + partial.map(r => r.name).join('、'));
    throw new Error('在「' + table.name + '」中找不到学生：' + name);
  }

  function toolGetOverview() {
    const info = getLicenseInfo();
    const tables = getTables();
    let roster = [];
    let rank = { students: [], exams: [] };
    let homework = { records: [] };
    try { roster = (loadRoster() || {}).students || []; } catch (e) {}
    try { rank = loadRank() || rank; } catch (e) {}
    try { homework = loadHomework() || homework; } catch (e) {}
    return {
      edition: info.label || '普通版',
      activated: !!info.activated,
      tables: tables.map(t => ({ id: t.id, name: t.name, type: t.type || 'ranking', count: (t.rows || t.score_rows || []).length })),
      rosterCount: roster.length,
      rankStudents: (rank.students || []).length,
      exams: (rank.exams || []).length,
      homeworkCount: (homework.records || []).length
    };
  }

  function toolListStudents(args) {
    const roster = (loadRoster() || {}).students || [];
    const keyword = String((args && args.keyword) || '').trim();
    const list = roster
      .filter(s => !keyword || String(s.name || '').includes(keyword) || String(s.group || '').includes(keyword))
      .slice(0, 200)
      .map(s => ({ name: s.name, group: s.group || '', note: s.note || '' }));
    return { total: roster.length, students: list };
  }

  function toolQueryQuant(args) {
    args = args || {};
    const keyword = String(args.tableName || '').trim();
    const student = String(args.studentName || '').trim();
    const tables = quantTables().filter(t => !keyword || String(t.name || '').includes(keyword));
    const result = tables.slice(0, 20).map(table => {
      let rows = (table.rows || []).filter(row => String(row.name || '').trim());
      if (student) rows = rows.filter(row => String(row.name || '').includes(student));
      return {
        id: table.id,
        name: table.name,
        columns: weekLabels,
        rows: rows.slice(0, 80).map(row => ({
          name: row.name,
          group: row.group,
          total: row.total_score,
          rank: row.personal_rank,
          cells: row.cells || []
        }))
      };
    });
    if (!result.length) return { message: '没有匹配的量化表', tables: [] };
    return { tables: result };
  }

  function toolQueryScores(args) {
    args = args || {};
    const student = String(args.studentName || '').trim();
    const examKeyword = String(args.examName || '').trim();
    const tableKeyword = String(args.tableName || '').trim();
    const scoreResult = scoreTables()
      .filter(table => !tableKeyword || String(table.name || '').includes(tableKeyword))
      .slice(0, 20)
      .map(table => {
      let rows = table.score_rows || [];
      if (student) rows = rows.filter(r => String(r.name || '').includes(student));
      return {
        name: table.name,
        subjects: table.subjects || [],
        rows: rows.slice(0, 120).map(r => ({ name: r.name, scores: r.scores || [] }))
      };
    }).filter(t => t.rows.length);
    let rank = { students: [], exams: [] };
    try { rank = loadRank() || rank; } catch (e) {}
    const studentMap = {};
    (rank.students || []).forEach(s => { studentMap[s.id] = s.name; });
    const exams = (rank.exams || [])
      .filter(e => !examKeyword || String(e.name || '').includes(examKeyword))
      .slice(-20)
      .map(e => ({
        name: e.name,
        date: e.date,
        mode: e.mode,
        scores: Object.keys(e.scores || {})
          .map(id => ({ name: studentMap[id] || '未知学生', score: e.scores[id] }))
          .filter(row => !student || row.name.includes(student))
      }));
    return { scoreTables: scoreResult, rankExams: exams };
  }

  function toolQueryHomework(args) {
    args = args || {};
    const data = loadHomework() || { records: [] };
    const student = String(args.studentName || '').trim();
    const date = String(args.date || '').trim();
    const list = (data.records || [])
      .filter(r => (!date || String(r.date || '').includes(date)))
      .filter(r => (!student || (r.missing || []).some(n => String(n).includes(student)) || String(r.content || '').includes(student)))
      .slice(-50)
      .map(r => ({ id: r.id, date: r.date, subject: r.subject, content: r.content, missing: r.missing, total: r.total }));
    return { count: list.length, records: list };
  }

  function toolQueryRank(args) {
    let rank = { students: [], exams: [] };
    try { rank = loadRank() || rank; } catch (e) {}
    const students = (rank.students || []).slice().sort((a, b) => (b.totalStars || 0) - (a.totalStars || 0));
    return {
      students: students.slice(0, 200).map(s => ({
        name: s.name,
        totalStars: s.totalStars || 0,
        rank: s.rankDisplay || '',
        major: s.rankMajor || 0,
        stars: s.rankStars || 0
      })),
      exams: (rank.exams || []).slice(-20).map(e => ({ name: e.name, date: e.date, mode: e.mode, count: Object.keys(e.scores || {}).length }))
    };
  }

  function toolAddQuantPoints(args) {
    args = args || {};
    const tables = getTables();
    const table = resolveQuantTable(args, tables.filter(t => (t.type || 'ranking') === 'ranking'));
    const row = findStudentRow(table, args.studentName);
    const points = Number(args.points);
    if (!Number.isFinite(points) || points === 0) throw new Error('points 必须是大于 0 或小于 0 的数字');
    if (Math.abs(points) > 500) throw new Error('单次加减分不能超过 500');
    const dayCount = weekLabels.length;
    let dayIndex = Number(args.day);
    if (!Number.isInteger(dayIndex) || dayIndex < 1 || dayIndex > dayCount) {
      dayIndex = 0;
      for (let i = 0; i < row.cells.length; i++) {
        if (String(row.cells[i] || '').trim() !== '') dayIndex = i;
      }
    } else {
      dayIndex -= 1;
    }
    const oldCell = String(row.cells[dayIndex] || '').trim();
    let newCell;
    if (oldCell === '' || isNumericExpression(oldCell)) {
      newCell = oldCell + formatPoints(points);
    } else {
      newCell = formatPoints(parseCellScore(oldCell) + points);
    }
    row.cells[dayIndex] = newCell;
    recomputeQuantTable(table);
    saveTables(tables);
    notify('quant');
    return {
      success: true,
      table: table.name,
      student: row.name,
      day: weekLabels[dayIndex],
      oldCell,
      newCell,
      total: row.total_score,
      rank: row.personal_rank
    };
  }

  function toolUpdateScore(args) {
    args = args || {};
    const wanted = String(args.tableName || '').trim();
    if (!wanted) throw new Error('请指定成绩表名称');
    const tables = getTables();
    const table = tables.find(t => t.type === 'score' && String(t.name || '').includes(wanted));
    if (!table) throw new Error('找不到成绩表：' + wanted);
    const rows = table.score_rows || [];
    const row = rows.find(r => String(r.name || '').trim() === String(args.studentName || '').trim());
    if (!row) throw new Error('在「' + table.name + '」中找不到学生：' + args.studentName);
    const subjects = table.subjects || [];
    const subjectIndex = subjects.findIndex(s => String(s).trim() === String(args.subject || '').trim());
    if (subjectIndex === -1) throw new Error('找不到科目：' + args.subject + '。现有：' + subjects.join('、'));
    const raw = args.score;
    if (raw === '' || raw === null || raw === undefined) {
      row.scores[subjectIndex] = '';
    } else {
      const num = Number(raw);
      if (!Number.isFinite(num)) throw new Error('成绩必须是数字或留空');
      row.scores[subjectIndex] = num;
    }
    saveTables(tables);
    notify('score');
    return { success: true, table: table.name, student: row.name, subject: subjects[subjectIndex], score: row.scores[subjectIndex] };
  }

  function toolSaveHomework(args) {
    args = args || {};
    const date = String(args.date || todayString()).trim();
    if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(date)) throw new Error('日期格式应为 YYYY-MM-DD');
    const subject = String(args.subject || '').trim();
    const content = String(args.content || '').trim();
    if (!subject) throw new Error('请提供科目');
    if (!content) throw new Error('请提供作业内容');
    let missing = args.missing;
    if (typeof missing === 'string') missing = missing.split(/[,，、\s]+/);
    if (!Array.isArray(missing)) missing = [];
    missing = missing.map(n => String(n).trim()).filter(Boolean);
    const total = Number(args.total);
    const data = loadHomework() || { version: 1, records: [] };
    const record = {
      id: crypto.randomUUID(),
      date,
      subject,
      content,
      missing,
      total: Number.isFinite(total) && total > 0 ? total : 0,
      created_at: new Date().toLocaleString('zh-CN', { hour12: false })
    };
    data.records = (data.records || []).concat(record);
    saveHomework(data);
    notify('homework');
    return { success: true, record };
  }

  function toolAddRosterStudent(args) {
    args = args || {};
    const name = String(args.name || '').trim();
    if (!name) throw new Error('请提供学生姓名');
    const roster = loadRoster() || { version: 1, students: [] };
    if ((roster.students || []).some(s => String(s.name || '').trim() === name)) {
      throw new Error('学生名单中已存在：' + name);
    }
    roster.students = (roster.students || []).concat({
      id: '',
      name,
      group: args.group === undefined || args.group === null ? '' : String(args.group),
      note: String(args.note || '')
    });
    const saved = saveRoster(roster);
    notify('roster');
    return { success: true, name, studentCount: (saved.students || []).length };
  }

  function toolCreateQuantTable(args) {
    args = args || {};
    const name = String(args.name || '').trim();
    const totalPeople = parseInt(args.totalPeople, 10);
    const membersPerGroup = parseInt(args.membersPerGroup, 10);
    if (!name) throw new Error('请提供表格名称');
    if (!Number.isFinite(totalPeople) || totalPeople <= 0 || totalPeople > 200) throw new Error('学生人数应在 1-200 之间');
    if (!Number.isFinite(membersPerGroup) || membersPerGroup <= 0 || membersPerGroup > 50) throw new Error('每组人数应在 1-50 之间');
    if (quantTables().some(t => String(t.name || '').trim() === name)) throw new Error('已存在同名量化表：' + name);
    const table = createTable(name, totalPeople, membersPerGroup, false);
    const tables = getTables();
    tables.push(table);
    saveTables(tables);
    notify('quant');
    return { success: true, table: table.name, id: table.id, totalPeople, membersPerGroup };
  }

  function notify(scope) {
    if (typeof notifyDataChanged !== 'function') return;
    try { notifyDataChanged(scope); } catch (e) {}
  }

  function findAnyTable(args) {
    const tables = getTables();
    const id = String((args && args.tableId) || '').trim();
    if (id) {
      const found = tables.find(t => String(t.id) === id);
      if (!found) throw new Error('找不到指定表格，可能已被删除');
      return { tables, table: found };
    }
    const wanted = String((args && args.tableName) || '').trim();
    if (!wanted) throw new Error('请提供表格名称');
    const exact = tables.filter(t => String(t.name || '').trim() === wanted);
    if (exact.length === 1) return { tables, table: exact[0] };
    if (exact.length > 1) throw new Error('有多张同名表格，请改用 tableId');
    const partial = tables.filter(t => String(t.name || '').includes(wanted));
    if (partial.length === 1) return { tables, table: partial[0] };
    if (partial.length > 1) throw new Error('有多张匹配的表格，请更精确：' + partial.map(t => t.name).join('、'));
    throw new Error('找不到表格：' + wanted + '。现有：' + tables.map(t => t.name).join('、'));
  }

  function findRosterStudent(roster, nameValue) {
    const name = String(nameValue || '').trim();
    if (!name) throw new Error('请提供学生姓名');
    const students = (roster && roster.students) || [];
    const exact = students.filter(s => String(s.name || '').trim() === name);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw new Error('名单中有多名同名学生，请先手动区分');
    const partial = students.filter(s => String(s.name || '').includes(name));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) throw new Error('匹配到多个学生：' + partial.map(s => s.name).join('、'));
    throw new Error('学生名单中找不到：' + name);
  }

  function toolListTables() {
    const tables = getTables();
    return {
      count: tables.length,
      tables: tables.map(t => ({
        id: t.id,
        name: t.name,
        type: t.type || 'ranking',
        rows: (t.rows || t.score_rows || []).length,
        totalPeople: t.total_people,
        groups: t.num_groups,
        membersPerGroup: t.members_per_group,
        createdAt: t.created_at
      }))
    };
  }

  function toolQuerySeat(args) {
    args = args || {};
    const keyword = String(args.tableName || '').trim();
    const tables = getTables().filter(t => t.type === 'seat' && (!keyword || String(t.name || '').includes(keyword)));
    if (!tables.length) return { message: '还没有座位表', tables: [] };
    return {
      count: tables.length,
      tables: tables.slice(0, 20).map(t => ({
        id: t.id,
        name: t.name,
        layout: t.seat_layout || null,
        seats: (t.rows || [])
          .filter(r => String(r.name || '').trim())
          .map(r => ({
            name: r.name,
            row: (Number(r.seat_row) || 0) + 1,
            col: (Number(r.seat_col) || 0) + 1,
            rank: r.personal_rank || '',
            score: r.total_score || 0
          }))
      }))
    };
  }

  function toolGetSettings() {
    if (typeof getSettingsSnapshot !== 'function') throw new Error('当前环境无法读取设置');
    return getSettingsSnapshot();
  }

  function toolGetSchedule() {
    if (typeof getScheduleSnapshot !== 'function') throw new Error('当前环境无法读取课程表');
    return getScheduleSnapshot();
  }

  function toolGetDuty() {
    const duty = loadDuty() || { tasks: [], days: {} };
    return { tasks: duty.tasks || [], days: duty.days || {} };
  }

  function toolListAutoBackups() {
    const list = typeof listAutoBackups === 'function' ? listAutoBackups() : [];
    return { count: list.length, backups: list.slice(0, 30) };
  }

  function toolGetLogs(args) {
    const limit = Math.min(100, Math.max(1, parseInt((args && args.limit), 10) || 30));
    try {
      const file = path.join(dataDir, 'operation-log.json');
      if (!fs.existsSync(file)) return { logs: [] };
      const logs = JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
      return { logs: (Array.isArray(logs) ? logs : []).slice(0, limit) };
    } catch (e) {
      return { logs: [] };
    }
  }

  function toolOpenTable(args) {
    const info = findAnyTable(args || {});
    if (typeof openTableInMain !== 'function') throw new Error('当前环境无法打开表格');
    const result = openTableInMain(info.table.id);
    if (result && result.success === false) throw new Error(result.error || '打开表格失败');
    return { success: true, table: info.table.name, type: info.table.type || 'ranking' };
  }

  function toolUpdateQuantCell(args) {
    args = args || {};
    const tables = getTables();
    const table = resolveQuantTable(args, tables.filter(t => (t.type || 'ranking') === 'ranking'));
    const row = findStudentRow(table, args.studentName);
    const dayIndex = Number(args.day) - 1;
    if (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex >= weekLabels.length) {
      throw new Error('day 必须是 1-' + weekLabels.length);
    }
    const content = args.content === undefined || args.content === null ? '' : String(args.content).trim().slice(0, 200);
    const oldCell = String(row.cells[dayIndex] || '');
    row.cells[dayIndex] = content;
    recomputeQuantTable(table);
    saveTables(tables);
    notify('quant');
    return {
      success: true,
      table: table.name,
      student: row.name,
      day: weekLabels[dayIndex],
      oldCell,
      newCell: content,
      total: row.total_score,
      rank: row.personal_rank
    };
  }

  function toolRenameTable(args) {
    args = args || {};
    const info = findAnyTable(args);
    const newName = String(args.newName || args.name || '').trim();
    if (!newName) throw new Error('请提供新表格名称');
    if (newName.length > 60) throw new Error('表格名称不能超过 60 个字符');
    if (info.tables.some(t => t.id !== info.table.id && String(t.name || '').trim() === newName)) {
      throw new Error('已存在同名表格：' + newName);
    }
    const oldName = info.table.name;
    info.table.name = newName;
    saveTables(info.tables);
    notify('tables');
    return { success: true, oldName, newName };
  }

  function toolDeleteTable(args) {
    const info = findAnyTable(args || {});
    const remaining = info.tables.filter(t => t.id !== info.table.id);
    saveTables(remaining);
    notify('tables');
    return { success: true, deleted: info.table.name, remaining: remaining.length };
  }

  function toolManageQuantRows(args) {
    args = args || {};
    const tables = getTables();
    const table = resolveQuantTable(args, tables.filter(t => (t.type || 'ranking') === 'ranking'));
    const action = String(args.action || 'add');
    if (action === 'add') {
      const name = String(args.studentName || '').trim();
      if (!name) throw new Error('请提供学生姓名');
      if ((table.rows || []).some(r => String(r.name || '').trim() === name)) throw new Error('表中已有该学生：' + name);
      const numGroups = Math.max(1, Number(table.num_groups) || 1);
      const group = Math.max(1, Math.min(numGroups, parseInt(args.group, 10) || numGroups));
      table.rows = (table.rows || []).concat({
        group,
        name,
        personal_rank: '',
        total_score: 0,
        cells: Array(weekLabels.length).fill('')
      });
      table.total_people = (Number(table.total_people) || 0) + 1;
      if (!table.group_ranks) table.group_ranks = {};
      if (!table.group_ranks[String(group)]) table.group_ranks[String(group)] = '';
      recomputeQuantTable(table);
      saveTables(tables);
      notify('quant');
      return { success: true, action: 'add', table: table.name, student: name, group, totalPeople: table.total_people };
    }
    if (action === 'remove') {
      const row = findStudentRow(table, args.studentName);
      table.rows = (table.rows || []).filter(r => r !== row);
      table.total_people = Math.max(0, (Number(table.total_people) || table.rows.length + 1) - 1);
      recomputeQuantTable(table);
      saveTables(tables);
      notify('quant');
      return { success: true, action: 'remove', table: table.name, student: row.name, totalPeople: table.total_people };
    }
    throw new Error('action 仅支持 add 或 remove');
  }

  function toolCreateCycleTable(args) {
    args = args || {};
    const tables = getTables();
    const source = resolveQuantTable(args, tables.filter(t => (t.type || 'ranking') === 'ranking'));
    const raw = String(args.newName || args.name || '').trim();
    if (!raw) throw new Error('请提供新表格名称');
    const used = new Set(tables.map(t => String(t.name || '')));
    let finalName = raw;
    if (used.has(finalName)) {
      let i = 1;
      while (used.has(raw + '(' + i + ')')) i++;
      finalName = raw + '(' + i + ')';
    }
    const rows = (source.rows || []).map(r => ({
      group: Number(r.group) || 1,
      name: String(r && r.name != null ? r.name : ''),
      personal_rank: '',
      total_score: 0,
      cells: Array(weekLabels.length).fill('')
    }));
    const numGroups = Number(source.num_groups) || (rows.length ? Math.max.apply(null, rows.map(r => r.group)) : 0);
    const groupRanks = {};
    const groupScores = {};
    for (let g = 1; g <= numGroups; g++) {
      groupRanks[String(g)] = '';
      groupScores[String(g)] = 0;
    }
    const table = {
      id: crypto.randomUUID(),
      type: 'ranking',
      name: finalName,
      created_at: new Date().toLocaleString('zh-CN', { hour12: false }),
      total_people: rows.length,
      num_groups: numGroups,
      members_per_group: Number(source.members_per_group) || 0,
      group_ranks: groupRanks,
      group_scores: groupScores,
      rows
    };
    tables.push(table);
    saveTables(tables);
    notify('quant');
    return { success: true, table: finalName, source: source.name, totalPeople: rows.length };
  }

  function toolCreateScoreTable(args) {
    args = args || {};
    const name = String(args.name || '').trim();
    if (!name) throw new Error('请提供成绩表名称');
    const people = parseInt(args.totalPeople, 10);
    if (!Number.isFinite(people) || people <= 0 || people > 200) throw new Error('学生人数应在 1-200 之间');
    let subjects = Array.isArray(args.subjects) ? args.subjects.map(s => String(s).trim()).filter(Boolean) : [];
    if (!subjects.length) {
      const count = parseInt(args.subjectCount, 10);
      if (!Number.isFinite(count) || count <= 0 || count > 15) throw new Error('请提供 subjects 数组，或 1-15 之间的 subjectCount');
      const presets = ['语文', '数学', '英语', '物理', '化学', '生物', '政治', '历史', '地理'];
      for (let i = 0; i < count; i++) subjects.push(presets[i] || ('科目' + (i + 1)));
    }
    if (subjects.length > 15) throw new Error('科目最多 15 个');
    const tables = getTables();
    if (tables.some(t => String(t.name || '').trim() === name)) throw new Error('已存在同名表格：' + name);
    const scoreRows = [];
    for (let j = 0; j < people; j++) {
      scoreRows.push({
        uid: 'r' + Date.now().toString(36) + '_' + j + '_' + Math.random().toString(36).slice(2, 7),
        name: '',
        scores: new Array(subjects.length).fill('')
      });
    }
    const table = {
      id: 'score-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10),
      type: 'score',
      name,
      created_at: new Date().toLocaleString('zh-CN', { hour12: false }),
      total_people: people,
      num_groups: 0,
      members_per_group: 0,
      num_subjects: subjects.length,
      subjects,
      score_rows: scoreRows
    };
    tables.push(table);
    saveTables(tables);
    notify('score');
    return { success: true, table: name, id: table.id, totalPeople: people, subjects };
  }

  function toolUpdateRosterStudent(args) {
    args = args || {};
    const roster = loadRoster() || { version: 1, students: [] };
    const student = findRosterStudent(roster, args.currentName || args.studentName || args.name);
    const newName = args.newName === undefined ? student.name : String(args.newName || '').trim();
    if (!newName) throw new Error('姓名不能为空');
    if (newName !== student.name && (roster.students || []).some(s => s !== student && String(s.name || '').trim() === newName)) {
      throw new Error('已存在同名学生：' + newName);
    }
    student.name = newName;
    if (args.group !== undefined) student.group = String(args.group);
    if (args.note !== undefined) student.note = String(args.note);
    const saved = saveRoster(roster);
    notify('roster');
    return {
      success: true,
      student: { name: student.name, group: student.group || '', note: student.note || '' },
      total: ((saved && saved.students) || []).length
    };
  }

  function toolDeleteRosterStudent(args) {
    args = args || {};
    const roster = loadRoster() || { version: 1, students: [] };
    const student = findRosterStudent(roster, args.studentName || args.name);
    roster.students = (roster.students || []).filter(s => s !== student);
    const saved = saveRoster(roster);
    notify('roster');
    return { success: true, removed: student.name, remaining: ((saved && saved.students) || []).length };
  }

  function toolUpdateHomework(args) {
    args = args || {};
    const data = loadHomework() || { version: 1, records: [] };
    const id = String(args.id || '').trim();
    let record = null;
    if (id) record = (data.records || []).find(r => String(r.id) === id);
    if (!record && args.date && args.subject) {
      const matches = (data.records || []).filter(r => String(r.date || '') === String(args.date) && String(r.subject || '') === String(args.subject));
      if (matches.length === 1) record = matches[0];
      else if (matches.length > 1) throw new Error('同一天同一科目有多条记录，请提供 id');
    }
    if (!record) throw new Error('找不到作业记录，请先用 query_homework 查询 id');
    if (args.date !== undefined && args.date !== '') {
      const date = String(args.date).trim();
      if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(date)) throw new Error('日期格式应为 YYYY-MM-DD');
      record.date = date;
    }
    if (args.subject !== undefined) record.subject = String(args.subject).trim();
    if (args.content !== undefined) record.content = String(args.content).trim();
    if (args.missing !== undefined) {
      let missing = args.missing;
      if (typeof missing === 'string') missing = missing.split(/[,，、\s]+/);
      record.missing = Array.isArray(missing) ? missing.map(n => String(n).trim()).filter(Boolean) : [];
    }
    if (args.total !== undefined) {
      const total = Number(args.total);
      record.total = Number.isFinite(total) && total > 0 ? total : 0;
    }
    saveHomework(data);
    notify('homework');
    return { success: true, record };
  }

  function toolDeleteHomework(args) {
    args = args || {};
    const data = loadHomework() || { version: 1, records: [] };
    const id = String(args.id || '').trim();
    let index = -1;
    if (id) index = (data.records || []).findIndex(r => String(r.id) === id);
    if (index < 0 && args.date && args.subject) {
      const matches = (data.records || []).map((r, i) => ({ r, i }))
        .filter(x => String(x.r.date || '') === String(args.date) && String(x.r.subject || '') === String(args.subject));
      if (matches.length === 1) index = matches[0].i;
      else if (matches.length > 1) throw new Error('同一天同一科目有多条记录，请提供 id');
    }
    if (index < 0) throw new Error('找不到作业记录，请先用 query_homework 查询 id');
    const removed = data.records.splice(index, 1)[0];
    saveHomework(data);
    notify('homework');
    return { success: true, removed: { date: removed.date, subject: removed.subject, content: removed.content } };
  }

  function toolSetDuty(args) {
    args = args || {};
    const duty = loadDuty() || { tasks: [], days: {} };
    const dayMap = { '1': '周一', '2': '周二', '3': '周三', '4': '周四', '5': '周五', '6': '周六', '7': '周日' };
    let day = String(args.day || '').trim();
    if (dayMap[day]) day = dayMap[day];
    if (day.indexOf('星期') === 0) day = '周' + day.slice(2);
    const days = duty.days || {};
    if (!days[day] || typeof days[day] !== 'object') {
      throw new Error('无效的值日日期：' + (args.day || '') + '。可用：' + Object.keys(days).join('、'));
    }
    const task = String(args.task || '').trim();
    if (!task) throw new Error('请提供值日任务');
    if ((duty.tasks || []).indexOf(task) === -1) {
      throw new Error('没有该值日任务：' + task + '。现有：' + (duty.tasks || []).join('、'));
    }
    let students = args.students;
    if (typeof students === 'string') students = students.split(/[,，、\s]+/);
    if (!Array.isArray(students)) throw new Error('请提供学生姓名数组 students');
    const names = students.map(n => String(n).trim()).filter(Boolean);
    days[day][task] = names;
    const saved = saveDuty(duty);
    notify('duty');
    return { success: true, day, task, students: names, saved: !!saved };
  }

  function toolAddRankExam(args) {
    args = args || {};
    if (typeof saveRank !== 'function' || typeof recalcAllStars !== 'function') throw new Error('当前环境无法操作班级段位');
    const name = String(args.examName || args.name || '').trim();
    if (!name) throw new Error('请提供考试名称');
    const date = String(args.date || todayString()).trim();
    if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(date)) throw new Error('日期格式应为 YYYY-MM-DD');
    const mode = args.mode === 'rank' ? 'rank' : 'score';
    const list = args.scores;
    if (!Array.isArray(list) || !list.length) throw new Error('请提供 scores 数组，如 [{name:"张三",score:95}]');
    const rank = loadRank() || { students: [], exams: [] };
    if (!Array.isArray(rank.students)) rank.students = [];
    if (!Array.isArray(rank.exams)) rank.exams = [];
    const byName = {};
    rank.students.forEach(s => { byName[String(s.name || '').trim()] = s; });
    const scores = {};
    let matched = 0;
    const addedNames = [];
    for (const item of list) {
      const nm = String((item && (item.name || item.studentName)) || '').trim();
      const raw = item && item.score;
      if (!nm || raw === undefined || raw === null || raw === '') continue;
      const num = Number(raw);
      if (!Number.isFinite(num)) throw new Error('「' + nm + '」的成绩不是数字');
      let stu = byName[nm];
      if (!stu) {
        stu = { id: 'stu_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12), name: nm, totalStars: 0 };
        rank.students.push(stu);
        byName[nm] = stu;
        addedNames.push(nm);
      }
      scores[stu.id] = num;
      matched++;
    }
    if (!matched) throw new Error('没有有效成绩');
    const exam = {
      id: 'exam_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
      name,
      date,
      mode,
      scores
    };
    rank.exams.push(exam);
    recalcAllStars(rank);
    saveRank(rank);
    notify('rank');
    return { success: true, exam: name, date, mode, matched, addedNames, examCount: rank.exams.length };
  }

  function toolDeleteRankExam(args) {
    args = args || {};
    if (typeof saveRank !== 'function' || typeof recalcAllStars !== 'function') throw new Error('当前环境无法操作班级段位');
    const name = String(args.examName || args.name || '').trim();
    if (!name) throw new Error('请提供考试名称');
    const rank = loadRank() || { students: [], exams: [] };
    const matches = (rank.exams || []).filter(e => String(e.name || '').includes(name));
    if (!matches.length) throw new Error('找不到考试：' + name);
    if (matches.length > 1) {
      throw new Error('有多场匹配的考试，请更精确：' + matches.map(e => e.name + '(' + e.date + ')').join('、'));
    }
    rank.exams = (rank.exams || []).filter(e => e !== matches[0]);
    recalcAllStars(rank);
    saveRank(rank);
    notify('rank');
    return { success: true, removed: matches[0].name, examCount: rank.exams.length };
  }

  function toolCreateSeatTable(args) {
    args = args || {};
    const groups = Math.max(1, Math.min(10, parseInt(args.groups, 10) || 3));
    const colsPerGroup = Math.max(1, Math.min(12, parseInt(args.colsPerGroup, 10) || 4));
    let names = [];
    if (Array.isArray(args.students) && args.students.length) {
      names = args.students.map(n => String(n && n.name ? n.name : n).trim()).filter(Boolean);
    } else {
      const sourceType = String(args.source || 'roster');
      const sourceName = String(args.sourceTableName || args.tableName || '').trim();
      if (sourceName) {
        const info = findAnyTable({ tableName: sourceName });
        const src = info.table;
        if ((src.type || 'ranking') === 'score') {
          names = (src.score_rows || [])
            .map(r => ({
              name: String(r.name || '').trim(),
              score: (r.scores || []).reduce((sum, v) => {
                const n = Number(v);
                return sum + (Number.isFinite(n) ? n : 0);
              }, 0)
            }))
            .filter(x => x.name)
            .sort((a, b) => b.score - a.score)
            .map(x => x.name);
        } else {
          names = (src.rows || [])
            .map(r => ({ name: String(r.name || '').trim(), score: Number(r.total_score) || 0 }))
            .filter(x => x.name)
            .sort((a, b) => b.score - a.score)
            .map(x => x.name);
        }
      }
      if (!names.length) {
        const roster = (loadRoster() || {}).students || [];
        names = roster.map(s => String(s.name || '').trim()).filter(Boolean);
      }
      if (sourceType === 'random' || args.random === true) {
        for (let i = names.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          const tmp = names[i];
          names[i] = names[j];
          names[j] = tmp;
        }
      }
    }
    names = names.filter(Boolean);
    if (!names.length) throw new Error('没有可用于排座位的学生，请先导入学生名单或指定 students');
    const seatsPerRow = groups * colsPerGroup;
    const rows = Math.ceil(names.length / seatsPerRow);
    const totalCols = groups * colsPerGroup + (groups - 1);
    const aisleCols = [];
    for (let g = 1; g < groups; g++) aisleCols.push(g * colsPerGroup + (g - 1));
    const seatCols = [];
    for (let c = 0; c < totalCols; c++) {
      if (aisleCols.indexOf(c) === -1) seatCols.push(c);
    }
    const tableRows = [];
    let idx = 0;
    for (let r = 0; r < rows; r++) {
      for (let k = 0; k < seatCols.length; k++) {
        const name = idx < names.length ? names[idx] : '';
        tableRows.push({
          group: r + 1,
          name,
          personal_rank: '',
          total_score: 0,
          cells: Array(weekLabels.length).fill(''),
          seat_row: r,
          seat_col: seatCols[k]
        });
        if (name) idx++;
      }
    }
    const tables = getTables();
    const baseName = String(args.name || '').trim() || ('座位表_' + todayString());
    const used = new Set(tables.map(t => String(t.name || '')));
    let finalName = baseName;
    if (used.has(finalName)) {
      let i = 1;
      while (used.has(baseName + '(' + i + ')')) i++;
      finalName = baseName + '(' + i + ')';
    }
    const table = {
      id: crypto.randomUUID(),
      type: 'seat',
      name: finalName,
      created_at: new Date().toLocaleString('zh-CN', { hour12: false }),
      total_people: names.length,
      num_groups: rows,
      members_per_group: seatCols.length,
      group_ranks: {},
      rows: tableRows,
      seat_layout: { rows, totalCols, aisle: aisleCols, seatCols }
    };
    tables.push(table);
    saveTables(tables);
    notify('seat');
    return {
      success: true,
      table: finalName,
      totalPeople: names.length,
      rows,
      groups,
      colsPerGroup,
      frontRows: names.slice(0, Math.min(names.length, seatsPerRow * 2))
    };
  }

  const AI_SETTING_KEYS = [
    'soundEnabled', 'soundVolume', 'language', 'fontFamily', 'bgmEnabled', 'bgmVolume',
    'autoSave', 'autoLock', 'themeSkin', 'displayTheme',
    'show_island', 'island_auto_start', 'island_top_margin', 'island_alert_width',
    'island_alert_hold_ms', 'island_hide_on_fullscreen', 'island_show_wakeup_anim',
    'show_sub_island', 'sub_island_collapsed', 'sub_island_auto_collapse_sec',
    'anim_fade_panel', 'anim_fade_text', 'anim_duration',
    'island_advance_minutes', 'island_countdown_sec'
  ];

  function toolUpdateSettings(args) {
    args = args || {};
    if (typeof applySettings !== 'function') throw new Error('当前环境无法修改设置');
    const patch = {};
    AI_SETTING_KEYS.forEach(key => {
      let value = args[key];
      if (value === undefined && args.settings && typeof args.settings === 'object') value = args.settings[key];
      if (value === undefined) return;
      patch[key] = value;
    });
    if (!Object.keys(patch).length) throw new Error('请提供要修改的设置项，可用：' + AI_SETTING_KEYS.join('、'));
    const result = applySettings(patch);
    if (result && result.success === false) throw new Error(result.error || '保存设置失败');
    notify('settings');
    return { success: true, changed: patch, settings: typeof getSettingsSnapshot === 'function' ? getSettingsSnapshot() : null };
  }

  function toolSetIslandCourse(args) {
    args = args || {};
    if (typeof applySettings !== 'function') throw new Error('当前环境无法修改课程表');
    const day = parseInt(args.day, 10);
    const period = parseInt(args.period, 10);
    if (!Number.isFinite(day) || day < 1 || day > 7) throw new Error('day 应为 1-7（周一至周日）');
    if (!Number.isFinite(period) || period < 1 || period > 16) throw new Error('period 应为 1-16');
    const week = args.week === 'even' ? 'even' : (args.week === 'odd' ? 'odd' : '');
    if (!week) throw new Error('week 仅支持 odd（单周）或 even（双周）');
    const schedule = typeof getScheduleSnapshot === 'function' ? getScheduleSnapshot() : null;
    if (!schedule) throw new Error('当前环境无法读取课程表');
    const source = week === 'even' ? schedule.timetableEven : schedule.timetableOdd;
    const timetable = {};
    for (let d = 0; d < 7; d++) {
      timetable[String(d)] = Array.isArray(source && source[String(d)]) ? source[String(d)].slice() : [];
    }
    const courses = timetable[String(day - 1)];
    while (courses.length < period) courses.push('');
    const oldCourse = String(courses[period - 1] || '');
    const newCourse = String(args.course || '').trim();
    courses[period - 1] = newCourse;
    while (courses.length && !String(courses[courses.length - 1] || '').trim()) courses.pop();
    const patch = week === 'even' ? { island_timetable_even: timetable } : { island_timetable: timetable };
    const result = applySettings(patch);
    if (result && result.success === false) throw new Error(result.error || '保存课程表失败');
    notify('island');
    return {
      success: true,
      week: week === 'even' ? '双周' : '单周',
      day,
      period,
      oldCourse,
      newCourse
    };
  }

  function toolUpdateIslandPeriod(args) {
    args = args || {};
    if (typeof applySettings !== 'function') throw new Error('当前环境无法修改节次时间');
    const period = parseInt(args.period, 10);
    if (!Number.isFinite(period) || period < 1 || period > 16) throw new Error('period 应为 1-16');
    const schedule = typeof getScheduleSnapshot === 'function' ? getScheduleSnapshot() : null;
    const periods = ((schedule && schedule.periods) || []).map(p => ({
      name: String(p.name || ''),
      start: String(p.start || ''),
      end: String(p.end || '')
    }));
    while (periods.length < period) {
      periods.push({ name: '第' + (periods.length + 1) + '节', start: '08:00', end: '08:45' });
    }
    const item = periods[period - 1];
    const timeRe = /^([01]?\d|2[0-3]):([0-5]\d)$/;
    if (args.start !== undefined) {
      if (!timeRe.test(String(args.start).trim())) throw new Error('开始时间格式应为 HH:MM');
      item.start = String(args.start).trim();
    }
    if (args.end !== undefined) {
      if (!timeRe.test(String(args.end).trim())) throw new Error('结束时间格式应为 HH:MM');
      item.end = String(args.end).trim();
    }
    if (args.name !== undefined) item.name = String(args.name).trim().slice(0, 20) || item.name;
    const result = applySettings({ island_periods: periods });
    if (result && result.success === false) throw new Error(result.error || '保存节次时间失败');
    notify('island');
    return { success: true, period, name: item.name, start: item.start, end: item.end };
  }

  function toolShowIslandAlert(args) {
    args = args || {};
    if (typeof showIslandAlert !== 'function') throw new Error('当前环境无法控制灵动岛');
    const text = String(args.text || '').trim();
    if (!text) throw new Error('请提供提醒文字');
    const type = ['info', 'success', 'warn', 'warning'].indexOf(String(args.type || '')) >= 0 ? String(args.type) : 'info';
    const ms = Math.min(10000, Math.max(0, parseInt(args.ms, 10) || 0));
    const result = showIslandAlert({ text, type, ms });
    if (result && result.success === false) throw new Error(result.error || '灵动岛提醒发送失败');
    return { success: true, text, type };
  }

  function toolRestoreAutoBackup(args) {
    args = args || {};
    if (typeof restoreAutoBackup !== 'function') throw new Error('当前环境无法恢复备份');
    const file = String(args.file || '').trim();
    if (!file) throw new Error('请提供备份文件名，可先用 list_auto_backups 查看');
    const result = restoreAutoBackup(file);
    if (!result || !result.success) throw new Error((result && result.error) || '恢复失败');
    notify('all');
    return { success: true, restored: file, note: '恢复前的数据已自动保存到 backups/_prerestore' };
  }

  async function toolConvertFile(args) {
    args = args || {};
    if (typeof convertFile !== 'function') throw new Error('当前环境不支持格式转换');
    const result = await convertFile(args.filePath, args.outputFormat, args.outputPath);
    if (!result || !result.success) throw new Error((result && result.error) || '转换失败');
    return result;
  }

  const PAGE_NAMES = {
    home: '首页',
    manage: '班级量化表',
    roster: '学生名单',
    seat: '座位表',
    score: '成绩排名',
    homework: '作业登记',
    grade: '班级段位',
    island: '灵动岛',
    converter: '格式转换',
    backup: '数据与备份',
    settings: '设置'
  };

  function toolOpenPage(args, ctx) {
    const page = String((args && args.page) || '').trim();
    if (!PAGE_NAMES[page]) throw new Error('未知页面：' + page + '。可用：' + Object.keys(PAGE_NAMES).join('、'));
    if (typeof navigateMainPage === 'function') navigateMainPage(page);
    else ctx.sender.send('ai:navigate', page);
    return { success: true, page, label: PAGE_NAMES[page] };
  }

  // ===== 座位表工具 =====
  function normalizeSeatLayout(table) {
    const rows = Array.isArray(table.rows) ? table.rows.filter(r => r && String(r.name || '').trim() !== '') : [];
    const allRows = Array.isArray(table.rows) ? table.rows : [];
    const layout = table.seat_layout && typeof table.seat_layout === 'object' ? table.seat_layout : {};
    const maxRow = allRows.reduce((m, r) => Math.max(m, Number(r.seat_row) || 0), -1);
    const maxCol = allRows.reduce((m, r) => Math.max(m, Number(r.seat_col) || 0), -1);
    const rowCount = Math.max(1, parseInt(layout.rows, 10) || (maxRow + 1));
    const totalCols = Math.max(1, parseInt(layout.totalCols, 10) || (maxCol + 1));
    let aisle = Array.isArray(layout.aisle) ? layout.aisle.map(Number) : [];
    aisle = Array.from(new Set(aisle.filter(n => Number.isInteger(n) && n >= 0 && n < totalCols))).sort((a, b) => a - b);
    let seatCols = Array.isArray(layout.seatCols) ? layout.seatCols.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < totalCols && aisle.indexOf(n) === -1) : [];
    seatCols = Array.from(new Set(seatCols)).sort((a, b) => a - b);
    if (!seatCols.length) {
      for (let c = 0; c < totalCols; c++) if (aisle.indexOf(c) === -1) seatCols.push(c);
    }
    return { rows: rowCount, totalCols, aisle, seatCols };
  }

  function resolveSeatTable(args) {
    args = args || {};
    let info;
    if (!args.tableId && !args.tableName) {
      const seats = getTables().filter(t => (t.type || '') === 'seat');
      if (!seats.length) throw new Error('还没有座位表，请先创建座位表');
      seats.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
      info = { tables: getTables(), table: seats[0] };
    } else {
      info = findAnyTable(args);
    }
    if ((info.table.type || '') !== 'seat') throw new Error('「' + info.table.name + '」不是座位表');
    return { tables: info.tables, table: info.table, layout: normalizeSeatLayout(info.table) };
  }

  function seatKey(row, col) {
    return Number(row) + '_' + Number(col);
  }

  function seatCellMap(table) {
    const map = {};
    (table.rows || []).forEach(row => {
      const r = Number(row.seat_row);
      const c = Number(row.seat_col);
      if (Number.isInteger(r) && Number.isInteger(c)) map[seatKey(r, c)] = row;
    });
    return map;
  }

  function findSeatRowByName(table, nameValue) {
    const name = String(nameValue || '').trim();
    if (!name) throw new Error('请提供学生姓名');
    const rows = (table.rows || []).filter(r => String(r.name || '').trim() !== '');
    const exact = rows.filter(r => String(r.name || '').trim() === name);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw new Error('座位表中有多个同名座位：' + name);
    const partial = rows.filter(r => String(r.name || '').includes(name));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) throw new Error('匹配到多个学生：' + partial.map(r => r.name).join('、'));
    throw new Error('座位表中找不到学生：' + name);
  }

  function seatPositionFromOrdinal(layout, rowValue, colValue) {
    const row = parseInt(rowValue, 10) - 1;
    const ordinal = parseInt(colValue, 10) - 1;
    if (!Number.isInteger(row) || row < 0 || row >= layout.rows) {
      throw new Error('排号必须在 1-' + layout.rows + ' 之间');
    }
    if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= layout.seatCols.length) {
      throw new Error('列号必须在 1-' + layout.seatCols.length + ' 之间（不含走道）');
    }
    return { row, col: layout.seatCols[ordinal] };
  }

  function describeSeatPosition(layout, row, col) {
    const ordinal = layout.seatCols.indexOf(Number(col));
    return '第' + (Number(row) + 1) + '排第' + (ordinal >= 0 ? ordinal + 1 : '?') + '列';
  }

  function seatGridText(table, layout) {
    const map = seatCellMap(table);
    const lines = [];
    for (let r = 0; r < layout.rows; r++) {
      const cells = [];
      for (let c = 0; c < layout.totalCols; c++) {
        if (layout.aisle.indexOf(c) !== -1) {
          cells.push('│');
        } else {
          const row = map[seatKey(r, c)];
          const name = row ? String(row.name || '').trim() : '';
          cells.push(name || '·');
        }
      }
      lines.push('第' + (r + 1) + '排  ' + cells.join('  '));
    }
    return lines.join('\n');
  }

  function seatGridPreview(layout, assignment) {
    const map = {};
    Object.keys(assignment || {}).forEach(name => {
      const pos = assignment[name];
      map[seatKey(pos.row, pos.col)] = name;
    });
    const lines = [];
    for (let r = 0; r < layout.rows; r++) {
      const cells = [];
      for (let c = 0; c < layout.totalCols; c++) {
        if (layout.aisle.indexOf(c) !== -1) {
          cells.push('│');
        } else {
          cells.push(map[seatKey(r, c)] || '·');
        }
      }
      lines.push('第' + (r + 1) + '排  ' + cells.join('  '));
    }
    return lines.join('\n');
  }

  function toolSeatLayoutPreview(args) {
    const info = resolveSeatTable(args || {});
    const map = seatCellMap(info.table);
    let occupied = 0;
    const names = [];
    for (let r = 0; r < info.layout.rows; r++) {
      for (let c = 0; c < info.layout.totalCols; c++) {
        if (info.layout.aisle.indexOf(c) !== -1) continue;
        const row = map[seatKey(r, c)];
        const name = row ? String(row.name || '').trim() : '';
        if (name && name !== '——') { occupied++; names.push(name); }
      }
    }
    const totalSeats = info.layout.rows * info.layout.seatCols.length;
    return {
      table: info.table.name,
      rows: info.layout.rows,
      totalCols: info.layout.totalCols,
      seatCols: info.layout.seatCols.length,
      aisle: info.layout.aisle,
      totalSeats,
      occupied,
      empty: totalSeats - occupied,
      duplicateNames: names.filter((n, i) => names.indexOf(n) !== i),
      grid: seatGridText(info.table, info.layout)
    };
  }

  function toolSeatLayoutValidate(args) {
    const info = resolveSeatTable(args || {});
    const layout = info.layout;
    const table = info.table;
    const issues = [];
    const error = msg => issues.push({ level: 'error', message: msg });
    const warn = msg => issues.push({ level: 'warning', message: msg });
    const map = seatCellMap(table);
    const seenPositions = {};
    const names = [];
    (table.rows || []).forEach(row => {
      const name = String(row.name || '').trim();
      const r = Number(row.seat_row);
      const c = Number(row.seat_col);
      if (!Number.isInteger(r) || !Number.isInteger(c)) {
        warn('有座位行缺少有效的 seat_row / seat_col');
        return;
      }
      if (r < 0 || r >= layout.rows || c < 0 || c >= layout.totalCols) {
        error('「' + (name || '空位') + '」坐标 ' + (r + 1) + '排' + (c + 1) + '列 超出布局范围');
      }
      if (layout.aisle.indexOf(c) !== -1) error('「' + (name || '空位') + '」被放在走道上');
      const key = seatKey(r, c);
      if (seenPositions[key]) error('座位坐标重复：' + describeSeatPosition(layout, r, c));
      seenPositions[key] = true;
      if (name && name !== '——') {
        names.push(name);
        if (names.filter(n => n === name).length > 1) error('座位表中有重复学生：' + name);
      }
    });
    let occupied = 0;
    for (let r = 0; r < layout.rows; r++) {
      for (let c = 0; c < layout.totalCols; c++) {
        if (layout.aisle.indexOf(c) !== -1) continue;
        const row = map[seatKey(r, c)];
        if (row && String(row.name || '').trim()) occupied++;
      }
    }
    const totalSeats = layout.rows * layout.seatCols.length;
    if (occupied < totalSeats) warn('还有 ' + (totalSeats - occupied) + ' 个空座位');
    const declared = Number(table.total_people);
    if (Number.isFinite(declared) && declared > 0 && declared !== names.length) {
      warn('total_people=' + declared + '，实际已入座 ' + names.length + ' 人');
    }
    const roster = (loadRoster() || {}).students || [];
    const rosterNames = roster.map(s => String(s.name || '').trim()).filter(Boolean);
    const missing = rosterNames.filter(n => names.indexOf(n) === -1);
    const extra = names.filter(n => rosterNames.length && rosterNames.indexOf(n) === -1);
    if (missing.length) warn('名单中还有 ' + missing.length + ' 人未入座：' + missing.slice(0, 12).join('、'));
    if (extra.length) warn('座位表中有 ' + extra.length + ' 人不在当前名单：' + extra.slice(0, 12).join('、'));
    return {
      table: table.name,
      valid: !issues.some(i => i.level === 'error'),
      issueCount: issues.length,
      issues: issues.slice(0, 50),
      totalSeats,
      occupied,
      empty: totalSeats - occupied,
      rosterCount: rosterNames.length,
      missing,
      extra
    };
  }

  function toolSeatMoveStudent(args) {
    args = args || {};
    const info = resolveSeatTable(args);
    const table = info.table;
    const layout = info.layout;
    const source = findSeatRowByName(table, args.studentName);
    const target = seatPositionFromOrdinal(layout, args.row, args.col);
    const map = seatCellMap(table);
    const occupant = map[seatKey(target.row, target.col)];
    const from = describeSeatPosition(layout, source.seat_row, source.seat_col);
    const to = describeSeatPosition(layout, target.row, target.col);
    if (Number(source.seat_row) === target.row && Number(source.seat_col) === target.col) {
      return { success: true, table: table.name, student: source.name, from, to, moved: false };
    }
    let swappedWith = '';
    if (occupant && occupant !== source) {
      if (String(occupant.name || '').trim()) {
        if (!args.swap) {
          throw new Error('目标座位已有「' + occupant.name + '」，如需交换请设置 swap=true');
        }
        const oldRow = source.seat_row;
        const oldCol = source.seat_col;
        occupant.seat_row = oldRow;
        occupant.seat_col = oldCol;
        occupant.group = Number(oldRow) + 1;
        swappedWith = occupant.name;
      } else {
        const index = table.rows.indexOf(occupant);
        if (index !== -1) table.rows.splice(index, 1);
      }
    }
    source.seat_row = target.row;
    source.seat_col = target.col;
    source.group = target.row + 1;
    saveTables(info.tables);
    notify('seat');
    return { success: true, table: table.name, student: source.name, from, to, moved: true, swappedWith };
  }

  function toolSeatSwapStudents(args) {
    args = args || {};
    const info = resolveSeatTable(args);
    const table = info.table;
    const layout = info.layout;
    const first = findSeatRowByName(table, args.studentA);
    const second = findSeatRowByName(table, args.studentB);
    if (first === second) throw new Error('两个姓名对应同一个座位');
    const firstFrom = describeSeatPosition(layout, first.seat_row, first.seat_col);
    const secondFrom = describeSeatPosition(layout, second.seat_row, second.seat_col);
    const r1 = first.seat_row;
    const c1 = first.seat_col;
    first.seat_row = second.seat_row;
    first.seat_col = second.seat_col;
    first.group = Number(first.seat_row) + 1;
    second.seat_row = r1;
    second.seat_col = c1;
    second.group = Number(second.seat_row) + 1;
    saveTables(info.tables);
    notify('seat');
    return {
      success: true,
      table: table.name,
      studentA: first.name,
      studentB: second.name,
      aFrom: firstFrom,
      aTo: secondFrom,
      bFrom: secondFrom,
      bTo: firstFrom
    };
  }

  function toolSeatClear(args) {
    args = args || {};
    const info = resolveSeatTable(args);
    const table = info.table;
    const layout = info.layout;
    let target = null;
    if (args.studentName) {
      target = findSeatRowByName(table, args.studentName);
    } else {
      const pos = seatPositionFromOrdinal(layout, args.row, args.col);
      target = seatCellMap(table)[seatKey(pos.row, pos.col)] || null;
      if (!target) throw new Error('该座位没有可清空的行');
    }
    const oldName = String(target.name || '').trim();
    const position = describeSeatPosition(layout, target.seat_row, target.seat_col);
    target.name = '';
    target.personal_rank = '';
    target.total_score = 0;
    target.cells = Array(weekLabels.length).fill('');
    table.total_people = (table.rows || []).filter(r => String(r.name || '').trim() && String(r.name || '').trim() !== '——').length;
    saveTables(info.tables);
    notify('seat');
    return { success: true, table: table.name, cleared: oldName, position };
  }

  function toolSeatFillEmpty(args) {
    args = args || {};
    const info = resolveSeatTable(args);
    const table = info.table;
    const layout = info.layout;
    const existing = new Set((table.rows || []).map(r => String(r.name || '').trim()).filter(Boolean));
    let names = Array.isArray(args.names) ? args.names.map(n => String(n).trim()).filter(Boolean) : [];
    if (!names.length) {
      names = ((loadRoster() || {}).students || []).map(s => String(s.name || '').trim()).filter(Boolean);
    }
    names = names.filter(n => !existing.has(n));
    if (!names.length) return { success: true, table: table.name, filled: [], remaining: 0, message: '没有需要补入的学生' };
    const map = seatCellMap(table);
    const emptyPositions = [];
    for (let r = 0; r < layout.rows; r++) {
      for (const c of layout.seatCols) {
        const row = map[seatKey(r, c)];
        if (!row || !String(row.name || '').trim()) emptyPositions.push({ row: r, col: c });
      }
    }
    if (!emptyPositions.length) return { success: true, table: table.name, filled: [], remaining: names.length, message: '没有空座位' };
    const filled = [];
    for (let i = 0; i < names.length && i < emptyPositions.length; i++) {
      const pos = emptyPositions[i];
      let row = map[seatKey(pos.row, pos.col)];
      if (!row) {
        row = {
          group: pos.row + 1,
          name: '',
          personal_rank: '',
          total_score: 0,
          cells: Array(weekLabels.length).fill(''),
          seat_row: pos.row,
          seat_col: pos.col
        };
        table.rows.push(row);
        map[seatKey(pos.row, pos.col)] = row;
      }
      row.name = names[i];
      filled.push({ name: names[i], row: pos.row + 1, col: layout.seatCols.indexOf(pos.col) + 1 });
    }
    table.total_people = (table.rows || []).filter(r => String(r.name || '').trim()).length;
    saveTables(info.tables);
    notify('seat');
    return { success: true, table: table.name, filled, remaining: names.length - filled.length };
  }

  function normalizeSeatRule(rule) {
    rule = rule || {};
    const strategies = ['score_desc', 'score_asc', 'name', 'random', 'custom'];
    const strategy = strategies.indexOf(rule.strategy) >= 0 ? rule.strategy : 'score_desc';
    const toNames = value => Array.isArray(value) ? value.map(n => String(n && n.name ? n.name : n).trim()).filter(Boolean) : [];
    let fixed = Array.isArray(rule.fixed) ? rule.fixed : [];
    fixed = fixed.map(item => ({
      name: String((item && (item.name || item.studentName)) || '').trim(),
      row: parseInt(item && item.row, 10),
      col: parseInt(item && item.col, 10)
    })).filter(item => item.name && Number.isInteger(item.row) && Number.isInteger(item.col));
    let separate = Array.isArray(rule.separate) ? rule.separate : [];
    separate = separate.map(item => {
      if (Array.isArray(item)) return [String(item[0] || '').trim(), String(item[1] || '').trim()];
      return [String((item && (item.a || item.first)) || '').trim(), String((item && (item.b || item.second)) || '').trim()];
    }).filter(pair => pair[0] && pair[1]);
    return {
      strategy,
      frontRows: Math.max(1, Math.min(20, parseInt(rule.frontRows, 10) || 2)),
      preferFront: toNames(rule.preferFront),
      fixed,
      separate,
      customOrder: toNames(rule.customOrder),
      updatedAt: new Date().toLocaleString('zh-CN', { hour12: false })
    };
  }

  function seatScoreMap() {
    const tables = quantTables().slice().sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    const map = {};
    if (tables.length) {
      (tables[0].rows || []).forEach(r => {
        const name = String(r.name || '').trim();
        if (name) map[name] = Number(r.total_score) || 0;
      });
    }
    return map;
  }

  function buildSeatArrangement(table, layout, rule) {
    const names = (table.rows || []).map(r => String(r.name || '').trim()).filter(Boolean);
    if (!names.length) throw new Error('座位表里还没有学生');
    const uniq = Array.from(new Set(names));
    if (uniq.length !== names.length) throw new Error('座位表中有重复学生，请先修复后再重排');
    const scores = seatScoreMap();
    let order = uniq.slice();
    if (rule.strategy === 'score_desc') order.sort((a, b) => (scores[b] || 0) - (scores[a] || 0));
    else if (rule.strategy === 'score_asc') order.sort((a, b) => (scores[a] || 0) - (scores[b] || 0));
    else if (rule.strategy === 'name') order.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    else if (rule.strategy === 'random') {
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
      }
    } else if (rule.strategy === 'custom') {
      const custom = rule.customOrder.filter(n => uniq.indexOf(n) !== -1);
      order = custom.concat(uniq.filter(n => custom.indexOf(n) === -1));
    }
    const positions = [];
    for (let r = 0; r < layout.rows; r++) {
      for (const c of layout.seatCols) positions.push({ row: r, col: c });
    }
    if (order.length > positions.length) throw new Error('学生人数超过座位数');
    const assignment = {};
    const used = {};
    rule.fixed.forEach(item => {
      const pos = seatPositionFromOrdinal(layout, item.row, item.col);
      const key = seatKey(pos.row, pos.col);
      if (used[key]) throw new Error('固定座位重复：' + item.name);
      if (assignment[item.name]) throw new Error('同一学生设置了多个固定座位：' + item.name);
      assignment[item.name] = pos;
      used[key] = true;
      if (order.indexOf(item.name) === -1) order.push(item.name);
    });
    const prefer = order.filter(n => rule.preferFront.indexOf(n) !== -1 && !assignment[n]);
    const frontPositions = positions.filter(p => p.row < rule.frontRows && !used[seatKey(p.row, p.col)]);
    for (let i = 0; i < prefer.length && i < frontPositions.length; i++) {
      const pos = frontPositions[i];
      assignment[prefer[i]] = pos;
      used[seatKey(pos.row, pos.col)] = true;
    }
    const remaining = order.filter(n => !assignment[n]);
    remaining.sort((a, b) => {
      const ap = prefer.indexOf(a) !== -1 ? 0 : 1;
      const bp = prefer.indexOf(b) !== -1 ? 0 : 1;
      return ap - bp;
    });
    const free = positions.filter(p => !used[seatKey(p.row, p.col)]);
    for (let i = 0; i < remaining.length; i++) {
      if (!free[i]) throw new Error('座位数量不足');
      assignment[remaining[i]] = free[i];
    }
    const ordinalOf = (pos) => layout.seatCols.indexOf(pos.col);
    rule.separate.forEach(pair => {
      const a = pair[0];
      const b = pair[1];
      if (!assignment[a] || !assignment[b]) return;
      const pa = assignment[a];
      const pb = assignment[b];
      if (pa.row !== pb.row || Math.abs(ordinalOf(pa) - ordinalOf(pb)) !== 1) return;
      const candidates = order.filter(n => n !== a && n !== b && !rule.fixed.some(f => f.name === n));
      for (const n of candidates) {
        const pn = assignment[n];
        const oldB = assignment[b];
        if (pn.row === pa.row && Math.abs(ordinalOf(pn) - ordinalOf(pa)) === 1) continue;
        if (pn.row === oldB.row && Math.abs(ordinalOf(pn) - ordinalOf(oldB)) === 1) continue;
        assignment[b] = pn;
        assignment[n] = oldB;
        break;
      }
    });
    return { assignment, order };
  }

  function seatRuleDiff(table, layout, arrangement) {
    const map = seatCellMap(table);
    const before = {};
    for (let r = 0; r < layout.rows; r++) {
      for (const c of layout.seatCols) {
        const row = map[seatKey(r, c)];
        if (row && String(row.name || '').trim()) before[row.name] = { pos: describeSeatPosition(layout, r, c), row: r, col: c };
      }
    }
    const moves = [];
    Object.keys(arrangement).forEach(name => {
      const pos = arrangement[name];
      const old = before[name];
      const after = describeSeatPosition(layout, pos.row, pos.col);
      if (!old || old.row !== pos.row || old.col !== pos.col) {
        moves.push({ name, from: old ? old.pos : '未入座', to: after });
      }
    });
    return moves;
  }

  function toolSeatRuleSet(args) {
    args = args || {};
    const info = resolveSeatTable(args);
    const rule = normalizeSeatRule(args.rule || args);
    info.table.seat_rule = rule;
    saveTables(info.tables);
    notify('seat');
    return { success: true, table: info.table.name, rule };
  }

  function toolSeatRulePreview(args) {
    args = args || {};
    const info = resolveSeatTable(args);
    const rule = normalizeSeatRule(args.rule || args);
    const arrangement = buildSeatArrangement(info.table, info.layout, rule);
    const moves = seatRuleDiff(info.table, info.layout, arrangement.assignment);
    return {
      table: info.table.name,
      rule,
      moves,
      moveCount: moves.length,
      currentGrid: seatGridText(info.table, info.layout),
      grid: seatGridPreview(info.layout, arrangement.assignment),
      message: '这是重排预览，尚未修改数据。确认后调用 seat_rule_apply 应用。'
    };
  }

  function toolSeatRuleApply(args) {
    args = args || {};
    const info = resolveSeatTable(args);
    const rule = normalizeSeatRule(args.rule || info.table.seat_rule || {});
    const arrangement = buildSeatArrangement(info.table, info.layout, rule);
    const moves = seatRuleDiff(info.table, info.layout, arrangement.assignment);
    info.table.rows = (info.table.rows || []).filter(r => String(r.name || '').trim());
    const map = seatCellMap(info.table);
    const rowsByName = {};
    (info.table.rows || []).forEach(r => {
      const name = String(r.name || '').trim();
      if (name) rowsByName[name] = r;
    });
    Object.keys(arrangement.assignment).forEach(name => {
      const pos = arrangement.assignment[name];
      let row = rowsByName[name];
      if (!row) {
        row = {
          group: pos.row + 1,
          name,
          personal_rank: '',
          total_score: 0,
          cells: Array(weekLabels.length).fill(''),
          seat_row: pos.row,
          seat_col: pos.col
        };
        info.table.rows.push(row);
        rowsByName[name] = row;
      }
      row.seat_row = pos.row;
      row.seat_col = pos.col;
      row.group = pos.row + 1;
      map[seatKey(pos.row, pos.col)] = row;
    });
    info.table.seat_rule = rule;
    info.table.total_people = info.table.rows.length;
    saveTables(info.tables);
    notify('seat');
    return { success: true, table: info.table.name, moved: moves.length, moves: moves.slice(0, 80) };
  }

  async function toolSeatExport(args) {
    args = args || {};
    const info = resolveSeatTable(args);
    return exportTableTool(Object.assign({}, args, { tableId: info.table.id }));
  }

  // ===== 表格结构与文件导出工具 =====
  function tableTypeLabel(type) {
    if (type === 'score') return '成绩表';
    if (type === 'seat') return '座位表';
    return '量化表';
  }

  function toolTableDescribe(args) {
    const info = findAnyTable(args || {});
    const t = info.table;
    const type = t.type || 'ranking';
    const result = {
      id: t.id,
      name: t.name,
      type,
      typeLabel: tableTypeLabel(type),
      createdAt: t.created_at,
      totalPeople: t.total_people,
      fields: Object.keys(t).filter(k => k !== 'rows' && k !== 'score_rows'),
      rowCount: (t.rows || t.score_rows || []).length
    };
    if (type === 'score') {
      result.subjects = t.subjects || [];
      result.rowCount = (t.score_rows || []).length;
    } else if (type === 'seat') {
      result.layout = normalizeSeatLayout(t);
      result.aisle = result.layout.aisle;
      result.seatCols = result.layout.seatCols.length;
    } else {
      result.numGroups = t.num_groups;
      result.membersPerGroup = t.members_per_group;
      result.weekLabels = weekLabels;
    }
    return result;
  }

  function toolTableReadRows(args) {
    args = args || {};
    const info = findAnyTable(args);
    const t = info.table;
    const type = t.type || 'ranking';
    const offset = Math.max(0, parseInt(args.offset, 10) || 0);
    const limit = Math.min(200, Math.max(1, parseInt(args.limit, 10) || 50));
    const nameFilter = String(args.studentName || args.name || '').trim();
    const groupFilter = args.group === undefined || args.group === null || String(args.group).trim() === '' ? '' : String(args.group).trim();
    let rows = [];
    if (type === 'score') {
      rows = (t.score_rows || []).map(r => ({
        uid: r.uid,
        name: r.name || '',
        scores: Array.isArray(r.scores) ? r.scores : [],
        total: (r.scores || []).reduce((sum, v) => sum + (Number(v) || 0), 0)
      }));
    } else if (type === 'seat') {
      const layout = normalizeSeatLayout(t);
      rows = (t.rows || []).map(r => ({
        name: r.name || '',
        row: Number(r.seat_row) + 1,
        col: layout.seatCols.indexOf(Number(r.seat_col)) + 1,
        gridCol: Number(r.seat_col) + 1,
        group: r.group,
        totalScore: r.total_score || 0
      }));
    } else {
      rows = (t.rows || []).map(r => ({
        group: r.group,
        name: r.name || '',
        personalRank: r.personal_rank || '',
        totalScore: r.total_score || 0,
        cells: Array.isArray(r.cells) ? r.cells : []
      }));
    }
    if (nameFilter) rows = rows.filter(r => String(r.name || '').includes(nameFilter));
    if (groupFilter) rows = rows.filter(r => String(r.group) === groupFilter);
    const total = rows.length;
    rows = rows.slice(offset, offset + limit);
    return {
      table: t.name,
      type,
      typeLabel: tableTypeLabel(type),
      total,
      offset,
      limit,
      hasMore: offset + rows.length < total,
      rows
    };
  }

  function toolTableSchemaValidate(args) {
    const info = findAnyTable(args || {});
    const t = info.table;
    const type = t.type || 'ranking';
    const issues = [];
    const error = msg => issues.push({ level: 'error', message: msg });
    const warn = msg => issues.push({ level: 'warning', message: msg });
    if (!t.name) error('表格缺少名称');
    if (type === 'score') {
      if (!Array.isArray(t.subjects) || !t.subjects.length) error('成绩表缺少 subjects');
      if (!Array.isArray(t.score_rows)) error('成绩表缺少 score_rows');
      (t.score_rows || []).forEach((row, i) => {
        if (!Array.isArray(row.scores)) error('第 ' + (i + 1) + ' 行 scores 不是数组');
      });
    } else if (type === 'seat') {
      if (!t.seat_layout || typeof t.seat_layout !== 'object') warn('座位表缺少 seat_layout，将按 rows 坐标推断');
      (t.rows || []).forEach((row, i) => {
        if (!Number.isInteger(Number(row.seat_row)) || !Number.isInteger(Number(row.seat_col))) {
          error('第 ' + (i + 1) + ' 行缺少有效的 seat_row / seat_col');
        }
      });
    } else {
      if (!Array.isArray(t.rows)) error('量化表缺少 rows');
      (t.rows || []).forEach((row, i) => {
        if (!Array.isArray(row.cells)) error('第 ' + (i + 1) + ' 行 cells 不是数组');
      });
    }
    return { table: t.name, type, valid: !issues.some(i => i.level === 'error'), issues };
  }

  function toolTableDuplicate(args) {
    args = args || {};
    const info = findAnyTable(args);
    const tables = info.tables;
    const source = JSON.parse(JSON.stringify(info.table));
    const baseName = String(args.newName || (info.table.name + ' 副本')).trim().slice(0, 60);
    let name = baseName;
    let i = 1;
    while (tables.some(t => String(t.name || '').trim() === name)) {
      name = baseName + '(' + i + ')';
      i++;
    }
    source.id = crypto.randomUUID();
    source.name = name;
    source.created_at = new Date().toLocaleString('zh-CN', { hour12: false });
    tables.push(source);
    saveTables(tables);
    notify('tables');
    return { success: true, source: info.table.name, table: name, id: source.id };
  }

  async function exportTableTool(args) {
    args = args || {};
    if (typeof exportTableFile !== 'function') throw new Error('当前环境不支持导出文件');
    const info = findAnyTable(args);
    const table = info.table;
    const format = String(args.format || 'xlsx').toLowerCase();
    if (['xlsx', 'csv', 'json', 'html', 'md'].indexOf(format) === -1) {
      throw new Error('format 仅支持 xlsx、csv、json、html、md');
    }
    let token = String(args.token || '').trim();
    if (!token) {
      if (typeof requestExportTarget !== 'function') throw new Error('当前环境不支持选择导出路径');
      const target = await requestExportTarget({
        kind: 'file',
        title: '导出「' + table.name + '」',
        defaultName: table.name + '.' + format,
        filters: [{ name: format.toUpperCase(), extensions: [format] }]
      });
      if (!target || !target.success) return { success: false, cancelled: true, message: '用户取消了导出' };
      token = target.token;
    }
    const result = exportTableFile({ tableId: table.id, format, token });
    logExport({ action: 'export_table', table: table.name, format, path: result.path, size: result.size });
    return result;
  }

  async function toolTableExport(args) {
    return exportTableTool(args || {});
  }

  async function toolExportPathRequest(args) {
    args = args || {};
    if (typeof requestExportTarget !== 'function') throw new Error('当前环境不支持选择路径');
    const kind = args.kind === 'folder' ? 'folder' : (args.kind === 'open-file' ? 'open-file' : 'file');
    const target = await requestExportTarget({
      kind,
      title: args.title || (kind === 'folder' ? '选择导出文件夹' : '选择导出位置'),
      defaultName: args.defaultName,
      filters: Array.isArray(args.filters) ? args.filters : undefined
    });
    if (!target || !target.success) return { success: false, cancelled: true, message: '用户取消了选择' };
    return target;
  }

  async function toolFileWrite(args) {
    args = args || {};
    if (typeof writeExportFile !== 'function') throw new Error('当前环境不支持写入文件');
    let token = String(args.token || '').trim();
    if (!token) {
      if (typeof requestExportTarget !== 'function') throw new Error('当前环境不支持选择保存路径');
      const target = await requestExportTarget({
        kind: 'file',
        title: '保存文件',
        defaultName: args.filename || 'export.txt',
        filters: [{ name: '所有文件', extensions: ['*'] }]
      });
      if (!target || !target.success) return { success: false, cancelled: true, message: '用户取消了保存' };
      token = target.token;
    }
    const result = writeExportFile({ token, filename: args.filename, content: args.content });
    logExport({ action: 'write_file', table: '', format: path.extname(result.path).replace('.', ''), path: result.path, size: result.size });
    return result;
  }

  async function toolFileReadText(args) {
    args = args || {};
    if (typeof readTextFile !== 'function') throw new Error('当前环境不支持读取文件');
    return readTextFile({ title: args.title || '选择要读取的文件' });
  }

  function toolExportHistory(args) {
    const limit = Math.min(50, Math.max(1, parseInt((args && args.limit), 10) || 20));
    const list = loadExportHistory().slice(0, limit).map(item => {
      let exists = false;
      try { exists = !!(item.path && fs.existsSync(item.path)); } catch (e) {}
      return Object.assign({}, item, { exists });
    });
    return { count: list.length, exports: list };
  }

  // ===== 批量操作工具 =====
  function normalizeNameList(value) {
    if (Array.isArray(value)) return value.map(n => String(n && n.name ? n.name : n).trim()).filter(Boolean);
    if (typeof value === 'string') return value.split(/[,，、\s]+/).map(n => n.trim()).filter(Boolean);
    return [];
  }

  function toolBatchAddPoints(args) {
    args = args || {};
    const tables = getTables();
    const table = resolveQuantTable(args, tables.filter(t => (t.type || 'ranking') === 'ranking'));
    const names = normalizeNameList(args.students || args.studentNames || args.studentName);
    if (!names.length) throw new Error('请提供 students 学生姓名数组');
    const points = Number(args.points);
    if (!Number.isFinite(points) || points === 0) throw new Error('points 必须是大于 0 或小于 0 的数字');
    if (Math.abs(points) > 500) throw new Error('单次加减分不能超过 500');
    const dryRun = args.dryRun === true;
    const fixedDay = args.day === undefined || args.day === null || String(args.day).trim() === '' ? null : Number(args.day);
    if (fixedDay !== null && (!Number.isInteger(fixedDay) || fixedDay < 1 || fixedDay > weekLabels.length)) {
      throw new Error('day 必须是 1-' + weekLabels.length);
    }
    const results = [];
    const errors = [];
    names.forEach(name => {
      try {
        const row = findStudentRow(table, name);
        let dayIndex = fixedDay === null ? 0 : fixedDay - 1;
        if (fixedDay === null) {
          for (let i = 0; i < row.cells.length; i++) {
            if (String(row.cells[i] || '').trim() !== '') dayIndex = i;
          }
        }
        const oldCell = String(row.cells[dayIndex] || '').trim();
        const newCell = oldCell === '' || isNumericExpression(oldCell)
          ? oldCell + formatPoints(points)
          : formatPoints(parseCellScore(oldCell) + points);
        if (!dryRun) row.cells[dayIndex] = newCell;
        results.push({ student: row.name, day: weekLabels[dayIndex], oldCell, newCell, points });
      } catch (e) {
        errors.push({ student: name, error: e.message });
      }
    });
    if (!dryRun && results.length) {
      recomputeQuantTable(table);
      saveTables(tables);
      notify('quant');
    }
    return {
      success: errors.length === 0,
      dryRun,
      table: table.name,
      count: results.length,
      results,
      errors,
      message: dryRun ? '这是预览，尚未修改数据' : '已批量更新量化分'
    };
  }

  function toolBatchUpdateCells(args) {
    args = args || {};
    const tables = getTables();
    const table = resolveQuantTable(args, tables.filter(t => (t.type || 'ranking') === 'ranking'));
    const updates = Array.isArray(args.updates) ? args.updates : [];
    if (!updates.length) throw new Error('请提供 updates 数组');
    const dryRun = args.dryRun === true;
    const results = [];
    const errors = [];
    updates.forEach(item => {
      try {
        const row = findStudentRow(table, item.studentName || item.name);
        const dayIndex = Number(item.day) - 1;
        if (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex >= weekLabels.length) {
          throw new Error('day 必须是 1-' + weekLabels.length);
        }
        const content = item.content === undefined || item.content === null ? '' : String(item.content).trim().slice(0, 200);
        const oldCell = String(row.cells[dayIndex] || '');
        if (!dryRun) row.cells[dayIndex] = content;
        results.push({ student: row.name, day: weekLabels[dayIndex], oldCell, newCell: content });
      } catch (e) {
        errors.push({ student: item && (item.studentName || item.name), error: e.message });
      }
    });
    if (!dryRun && results.length) {
      recomputeQuantTable(table);
      saveTables(tables);
      notify('quant');
    }
    return { success: errors.length === 0, dryRun, table: table.name, count: results.length, results, errors };
  }

  function toolBatchMoveSeats(args) {
    args = args || {};
    const info = resolveSeatTable(args);
    const table = info.table;
    const layout = info.layout;
    const moves = Array.isArray(args.moves) ? args.moves : [];
    if (!moves.length) throw new Error('请提供 moves 数组');
    const dryRun = args.dryRun === true;
    const results = [];
    const errors = [];
    const nameByKey = {};
    const posByName = {};
    (table.rows || []).forEach(r => {
      const name = String(r.name || '').trim();
      if (!name) return;
      const row = Number(r.seat_row);
      const col = Number(r.seat_col);
      if (!Number.isInteger(row) || !Number.isInteger(col)) return;
      nameByKey[seatKey(row, col)] = name;
      posByName[name] = { row, col };
    });
    moves.forEach(item => {
      try {
        const wanted = String((item && (item.studentName || item.name)) || '').trim();
        if (!wanted) throw new Error('缺少学生姓名');
        const row = findSeatRowByName(table, wanted);
        const student = row.name;
        const target = seatPositionFromOrdinal(layout, item.row, item.col);
        const targetKey = seatKey(target.row, target.col);
        const occupantName = nameByKey[targetKey];
        const fromPos = posByName[student];
        if (!fromPos) throw new Error('找不到「' + student + '」的当前座位');
        if (fromPos.row === target.row && fromPos.col === target.col) {
          results.push({ student, from: describeSeatPosition(layout, fromPos.row, fromPos.col), to: describeSeatPosition(layout, target.row, target.col), moved: false });
          return;
        }
        if (occupantName && occupantName !== student && !item.swap) {
          throw new Error('目标座位已有「' + occupantName + '」');
        }
        const fromText = describeSeatPosition(layout, fromPos.row, fromPos.col);
        const toText = describeSeatPosition(layout, target.row, target.col);
        let swappedWith = '';
        if (!dryRun) {
          if (occupantName && occupantName !== student) {
            const occupantRow = (table.rows || []).find(r => String(r.name || '').trim() === occupantName &&
              Number(r.seat_row) === target.row && Number(r.seat_col) === target.col);
            if (!occupantRow) throw new Error('目标座位的「' + occupantName + '」数据异常');
            occupantRow.seat_row = fromPos.row;
            occupantRow.seat_col = fromPos.col;
            occupantRow.group = fromPos.row + 1;
            swappedWith = occupantName;
          } else {
            const blankIndex = (table.rows || []).findIndex(r => !String(r.name || '').trim() &&
              Number(r.seat_row) === target.row && Number(r.seat_col) === target.col);
            if (blankIndex !== -1) table.rows.splice(blankIndex, 1);
          }
          row.seat_row = target.row;
          row.seat_col = target.col;
          row.group = target.row + 1;
        }
        delete nameByKey[seatKey(fromPos.row, fromPos.col)];
        delete posByName[student];
        posByName[student] = { row: target.row, col: target.col };
        nameByKey[targetKey] = student;
        if (swappedWith) {
          posByName[swappedWith] = { row: fromPos.row, col: fromPos.col };
          nameByKey[seatKey(fromPos.row, fromPos.col)] = swappedWith;
        }
        results.push({ student, from: fromText, to: toText, moved: true, swappedWith });
      } catch (e) {
        errors.push({ student: item && (item.studentName || item.name), error: e.message });
      }
    });
    if (!dryRun && results.some(r => r.moved)) {
      saveTables(info.tables);
      notify('seat');
    }
    return { success: errors.length === 0, dryRun, table: table.name, count: results.filter(r => r.moved).length, results, errors };
  }

  function toolBatchImportRoster(args) {
    args = args || {};
    let students = Array.isArray(args.students) ? args.students : [];
    if (!students.length && typeof args.text === 'string') {
      students = args.text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
        const parts = line.split(/[,，\t]/).map(s => s.trim());
        return { name: parts[0], group: parts[1] || '', note: parts.slice(2).join(' ') };
      });
    }
    if (!students.length) throw new Error('请提供 students 数组或 text 文本');
    const roster = loadRoster() || { version: 1, students: [] };
    const existing = new Set((roster.students || []).map(s => String(s.name || '').trim()));
    const dryRun = args.dryRun === true;
    const added = [];
    const skipped = [];
    students.forEach(item => {
      const name = String(item && item.name ? item.name : item).trim();
      if (!name) return;
      if (existing.has(name)) { skipped.push(name); return; }
      existing.add(name);
      added.push({
        id: '',
        name,
        group: item && item.group !== undefined && item.group !== null ? String(item.group) : '',
        note: item && item.note !== undefined ? String(item.note) : ''
      });
    });
    if (!dryRun && added.length) {
      roster.students = (roster.students || []).concat(added);
      saveRoster(roster);
      notify('roster');
    }
    return { success: true, dryRun, addedCount: added.length, skippedCount: skipped.length, added, skipped };
  }

  function toolBatchUpdateHomework(args) {
    args = args || {};
    const records = Array.isArray(args.records) ? args.records : [];
    if (!records.length) throw new Error('请提供 records 数组');
    const dryRun = args.dryRun === true;
    const data = loadHomework() || { version: 1, records: [] };
    const created = [];
    const errors = [];
    records.forEach(item => {
      try {
        const date = String((item && item.date) || args.date || todayString()).trim();
        if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(date)) throw new Error('日期格式应为 YYYY-MM-DD');
        const subject = String((item && item.subject) || args.subject || '').trim();
        const content = String((item && item.content) || args.content || '').trim();
        if (!subject) throw new Error('缺少科目');
        if (!content) throw new Error('缺少作业内容');
        let missing = item && item.missing !== undefined ? item.missing : args.missing;
        if (typeof missing === 'string') missing = missing.split(/[,，、\s]+/);
        if (!Array.isArray(missing)) missing = [];
        missing = missing.map(n => String(n).trim()).filter(Boolean);
        const total = Number(item && item.total !== undefined ? item.total : args.total);
        created.push({
          id: crypto.randomUUID(),
          date,
          subject,
          content,
          missing,
          total: Number.isFinite(total) && total > 0 ? total : 0,
          created_at: new Date().toLocaleString('zh-CN', { hour12: false })
        });
      } catch (e) {
        errors.push({ error: e.message });
      }
    });
    if (!dryRun && created.length) {
      data.records = (data.records || []).concat(created);
      saveHomework(data);
      notify('homework');
    }
    return { success: errors.length === 0, dryRun, count: created.length, records: created, errors };
  }

  function toolBatchDeleteTables(args) {
    args = args || {};
    const items = Array.isArray(args.tables) ? args.tables : (Array.isArray(args.names) ? args.names : []);
    if (!items.length) throw new Error('请提供 tables 数组');
    const tables = getTables();
    const targets = [];
    const errors = [];
    items.forEach(item => {
      try {
        const wanted = String(item && (item.tableName || item.name || item.id) || item).trim();
        const byId = tables.find(t => String(t.id) === wanted);
        const matched = byId ? [byId] : tables.filter(t => String(t.name || '').trim() === wanted);
        const use = matched.length ? matched : tables.filter(t => String(t.name || '').includes(wanted));
        if (!use.length) throw new Error('找不到表格：' + wanted);
        if (use.length > 1) throw new Error('匹配到多张表格：' + use.map(t => t.name).join('、'));
        if (!targets.some(t => t.id === use[0].id)) targets.push(use[0]);
      } catch (e) {
        errors.push({ table: item, error: e.message });
      }
    });
    const dryRun = args.dryRun === true;
    if (!dryRun && targets.length) {
      const ids = new Set(targets.map(t => t.id));
      saveTables(tables.filter(t => !ids.has(t.id)));
      notify('tables');
    }
    return {
      success: errors.length === 0,
      dryRun,
      count: targets.length,
      deleted: targets.map(t => t.name),
      errors
    };
  }

  async function toolBatchExportTables(args) {
    args = args || {};
    if (typeof exportTableFile !== 'function') throw new Error('当前环境不支持导出文件');
    const items = Array.isArray(args.tables) ? args.tables : [];
    if (!items.length) throw new Error('请提供 tables 数组');
    const format = String(args.format || 'xlsx').toLowerCase();
    if (['xlsx', 'csv', 'json', 'html', 'md'].indexOf(format) === -1) throw new Error('不支持的导出格式');
    let token = String(args.token || '').trim();
    if (!token) {
      if (typeof requestExportTarget !== 'function') throw new Error('当前环境不支持选择文件夹');
      const target = await requestExportTarget({ kind: 'folder', title: '选择批量导出文件夹' });
      if (!target || !target.success) return { success: false, cancelled: true, message: '用户取消了导出' };
      token = target.token;
    }
    const exported = [];
    const errors = [];
    items.forEach(item => {
      try {
        const wanted = String(item && (item.tableName || item.name || item.id) || item).trim();
        const info = findAnyTable({ tableName: wanted });
        const result = exportTableFile({ tableId: info.table.id, format, token });
        logExport({ action: 'batch_export', table: info.table.name, format, path: result.path, size: result.size });
        exported.push({ table: info.table.name, path: result.path, size: result.size });
      } catch (e) {
        errors.push({ table: item, error: e.message });
      }
    });
    return { success: errors.length === 0, count: exported.length, exported, errors };
  }

  // ===== 撤销与数据健康检查 =====
  function toolUndoLastAction() {
    if (!undoStack.length) throw new Error('没有可撤销的 AI 操作');
    const entry = undoStack.pop();
    const current = captureDataSnapshot();
    restoreDataSnapshot(entry.before);
    redoStack.push({ label: entry.label, at: entry.at, before: entry.before, after: current });
    while (redoStack.length > MAX_UNDO) redoStack.shift();
    return { success: true, undone: entry.label, time: entry.at, remaining: undoStack.length };
  }

  function toolRedoLastAction() {
    if (!redoStack.length) throw new Error('没有可重做的 AI 操作');
    const entry = redoStack.pop();
    const current = captureDataSnapshot();
    restoreDataSnapshot(entry.after);
    undoStack.push({ label: entry.label, at: entry.at, before: current, after: entry.after });
    while (undoStack.length > MAX_UNDO) undoStack.shift();
    return { success: true, redone: entry.label, time: entry.at, remaining: redoStack.length };
  }

  function toolActionHistory() {
    return {
      undoCount: undoStack.length,
      redoCount: redoStack.length,
      undo: undoStack.slice().reverse().map(item => ({ label: item.label, at: item.at })),
      redo: redoStack.slice().reverse().map(item => ({ label: item.label, at: item.at }))
    };
  }

  function toolActionPreview(args) {
    args = args || {};
    const name = String(args.toolName || args.name || '').trim();
    if (!name) throw new Error('请提供 toolName');
    const tool = TOOL_MAP[name];
    if (!tool) throw new Error('没有该工具：' + name);
    let summary = '';
    try { summary = tool.summarize ? tool.summarize(args.args || args.arguments || {}) : tool.title; } catch (e) { summary = tool.title; }
    return {
      tool: name,
      title: tool.title,
      summary,
      write: !!tool.write,
      args: args.args || args.arguments || {},
      note: '仅生成操作摘要，未执行任何修改。'
    };
  }

  function toolDataHealthCheck() {
    const tables = getTables();
    const issues = [];
    const warn = (kind, message) => issues.push({ kind, message });
    const ids = {};
    const names = {};
    tables.forEach(t => {
      if (!t.id) warn('table', '表格「' + (t.name || '未命名') + '」缺少 id');
      else if (ids[t.id]) warn('table', '表格 id 重复：' + t.id);
      ids[t.id] = true;
      const name = String(t.name || '').trim();
      if (!name) warn('table', '有表格缺少名称');
      else if (names[name]) warn('table', '表格名称重复：' + name);
      names[name] = true;
      if ((t.type || 'ranking') === 'ranking' && !Array.isArray(t.rows)) warn('table', '量化表「' + name + '」缺少 rows');
      if (t.type === 'score' && !Array.isArray(t.score_rows)) warn('table', '成绩表「' + name + '」缺少 score_rows');
      if (t.type === 'seat') {
        const layout = normalizeSeatLayout(t);
        if (layout.aisle.length && layout.aisle[0] === 0) warn('seat', '座位表「' + name + '」第一列被标记为走道，请检查布局');
      }
    });
    const roster = (loadRoster() || {}).students || [];
    const rosterNames = roster.map(s => String(s.name || '').trim()).filter(Boolean);
    const dupRoster = rosterNames.filter((n, i) => rosterNames.indexOf(n) !== i);
    if (dupRoster.length) warn('roster', '名单中姓名重复：' + Array.from(new Set(dupRoster)).join('、'));
    const homework = (loadHomework() || {}).records || [];
    homework.forEach(rec => {
      (rec.missing || []).forEach(name => {
        if (rosterNames.length && rosterNames.indexOf(name) === -1) warn('homework', '作业记录中的缺交学生不在名单：' + name);
      });
    });
    const rank = loadRank() || { students: [], exams: [] };
    (rank.students || []).forEach(s => {
      const name = String(s.name || '').trim();
      if (name && rosterNames.length && rosterNames.indexOf(name) === -1) warn('rank', '段位学生不在名单：' + name);
    });
    return {
      healthy: !issues.some(i => i.kind === 'table' || i.kind === 'roster'),
      tableCount: tables.length,
      rosterCount: rosterNames.length,
      homeworkCount: homework.length,
      rankStudents: (rank.students || []).length,
      issues: issues.slice(0, 80)
    };
  }

  // ===== 界面状态、截图与查询分析 =====
  async function toolUiGetState() {
    if (typeof getUiState !== 'function') throw new Error('当前环境不支持读取界面状态');
    const state = await getUiState();
    return state || { page: 'unknown' };
  }

  async function toolUiScreenshot(args) {
    if (typeof captureAppScreenshot !== 'function') throw new Error('当前环境不支持截图');
    const result = await captureAppScreenshot({ target: (args && args.target) || 'main' });
    logExport({ action: 'screenshot', table: '', format: 'png', path: result.path, size: result.size });
    return result;
  }

  async function toolUiReadVisibleText() {
    if (typeof readVisibleText !== 'function') throw new Error('当前环境不支持读取页面文本');
    const result = await readVisibleText();
    return typeof result === 'string' ? { text: result } : (result || { text: '' });
  }

  async function toolUiHighlightElement(args) {
    if (typeof highlightElement !== 'function') throw new Error('当前环境不支持高亮元素');
    return highlightElement({ selector: args && args.selector });
  }

  function toolSearchStudents(args) {
    args = args || {};
    const query = String(args.query || args.name || '').trim();
    if (!query) throw new Error('请提供要搜索的姓名');
    const limit = Math.min(50, Math.max(1, parseInt(args.limit, 10) || 20));
    const matches = [];
    const roster = (loadRoster() || {}).students || [];
    roster.forEach(s => {
      if (String(s.name || '').includes(query)) matches.push({ source: '名单', name: s.name, detail: s.group ? ('第' + s.group + '组') : '' });
    });
    getTables().forEach(t => {
      const type = t.type || 'ranking';
      if (type === 'score') {
        (t.score_rows || []).forEach(r => {
          if (String(r.name || '').includes(query)) matches.push({ source: '成绩表', table: t.name, name: r.name });
        });
      } else if (type === 'seat') {
        (t.rows || []).forEach(r => {
          if (String(r.name || '').includes(query)) matches.push({ source: '座位表', table: t.name, name: r.name, detail: '第' + (Number(r.seat_row) + 1) + '排' });
        });
      } else {
        (t.rows || []).forEach(r => {
          if (String(r.name || '').includes(query)) matches.push({ source: '量化表', table: t.name, name: r.name, detail: '总分 ' + (r.total_score || 0) });
        });
      }
    });
    ((loadHomework() || {}).records || []).forEach(rec => {
      (rec.missing || []).forEach(n => {
        if (String(n).includes(query)) matches.push({ source: '作业缺交', table: rec.subject + ' ' + rec.date, name: n });
      });
    });
    ((loadRank() || {}).students || []).forEach(s => {
      if (String(s.name || '').includes(query)) matches.push({ source: '段位', name: s.name, detail: s.rankDisplay || '' });
    });
    return { query, count: matches.length, matches: matches.slice(0, limit) };
  }

  function latestTableByType(type) {
    return getTables().filter(t => (t.type || 'ranking') === type)
      .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))[0] || null;
  }

  function toolStudentProfile(args) {
    args = args || {};
    const query = String(args.name || args.studentName || '').trim();
    if (!query) throw new Error('请提供学生姓名');
    const roster = (loadRoster() || {}).students || [];
    const rosterMatch = roster.filter(s => String(s.name || '').trim() === query);
    const rosterStudent = rosterMatch[0] || roster.find(s => String(s.name || '').includes(query));
    if (!rosterStudent) throw new Error('名单中找不到学生：' + query);
    const name = String(rosterStudent.name || '').trim();
    const result = { name, group: rosterStudent.group || '', note: rosterStudent.note || '', quant: null, score: null, homework: null, rank: null };
    const quant = latestTableByType('ranking');
    if (quant) {
      const row = (quant.rows || []).find(r => String(r.name || '').trim() === name);
      if (row) {
        result.quant = {
          table: quant.name,
          totalScore: row.total_score || 0,
          personalRank: row.personal_rank || '',
          cells: row.cells || []
        };
      }
    }
    const score = latestTableByType('score');
    if (score) {
      const row = (score.score_rows || []).find(r => String(r.name || '').trim() === name);
      if (row) {
        const scores = Array.isArray(row.scores) ? row.scores : [];
        const nums = scores.map(Number).filter(Number.isFinite);
        result.score = {
          table: score.name,
          subjects: score.subjects || [],
          scores,
          total: Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100,
          average: nums.length ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length * 100) / 100 : 0
        };
      }
    }
    const homework = (loadHomework() || {}).records || [];
    const missingRecords = homework.filter(rec => (rec.missing || []).indexOf(name) !== -1);
    result.homework = {
      totalRecords: homework.length,
      missingCount: missingRecords.length,
      missing: missingRecords.slice(-10).map(rec => ({ date: rec.date, subject: rec.subject, content: rec.content }))
    };
    const rank = (loadRank() || {}).students || [];
    const rankStudent = rank.find(s => String(s.name || '').trim() === name);
    if (rankStudent) result.rank = rankStudent;
    return result;
  }

  function toolClassReport() {
    const roster = (loadRoster() || {}).students || [];
    const tables = getTables();
    const quant = latestTableByType('ranking');
    const score = latestTableByType('score');
    const homework = (loadHomework() || {}).records || [];
    const top = quant ? (quant.rows || []).slice().sort((a, b) => (b.total_score || 0) - (a.total_score || 0)).slice(0, 8).map(r => ({ name: r.name, score: r.total_score || 0 })) : [];
    let subjectAvg = [];
    if (score) {
      const subjects = score.subjects || [];
      subjectAvg = subjects.map((subject, index) => {
        const nums = (score.score_rows || []).map(r => Number((r.scores || [])[index])).filter(Number.isFinite);
        return { subject, average: nums.length ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length * 100) / 100 : 0 };
      });
    }
    const missingCount = {};
    homework.forEach(rec => (rec.missing || []).forEach(n => { missingCount[n] = (missingCount[n] || 0) + 1; }));
    const homeworkRank = Object.keys(missingCount).map(name => ({ name, count: missingCount[name] })).sort((a, b) => b.count - a.count).slice(0, 10);
    return {
      generatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
      rosterCount: roster.length,
      tableCount: tables.length,
      quantTable: quant ? quant.name : '',
      scoreTable: score ? score.name : '',
      topQuant: top,
      subjectAverage: subjectAvg,
      homeworkRecords: homework.length,
      homeworkMissingTop: homeworkRank
    };
  }

  function toolHomeworkReminder(args) {
    args = args || {};
    let records = (loadHomework() || {}).records || [];
    if (args.date) records = records.filter(rec => String(rec.date) === String(args.date));
    const days = Math.max(1, Math.min(30, parseInt(args.days, 10) || 7));
    records = records.slice(-days);
    const byStudent = {};
    records.forEach(rec => (rec.missing || []).forEach(name => {
      if (!byStudent[name]) byStudent[name] = [];
      byStudent[name].push({ date: rec.date, subject: rec.subject, content: rec.content });
    }));
    const list = Object.keys(byStudent).map(name => ({ name, count: byStudent[name].length, items: byStudent[name] })).sort((a, b) => b.count - a.count);
    return {
      recordCount: records.length,
      studentCount: list.length,
      list,
      text: list.map(item => item.name + '：' + item.items.map(i => i.subject + '(' + i.date + ')').join('、')).join('\n')
    };
  }

  function shuffleArray(list) {
    const arr = list.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
    }
    return arr;
  }

  function toolDutyGenerate(args) {
    args = args || {};
    const duty = loadDuty() || { tasks: [], days: {} };
    const days = Array.isArray(args.days) && args.days.length ? args.days.map(String) : Object.keys(duty.days || {});
    const tasks = Array.isArray(args.tasks) && args.tasks.length ? args.tasks.map(String) : (duty.tasks || []);
    if (!days.length || !tasks.length) throw new Error('没有可用的值日天数或任务');
    let names = normalizeNameList(args.names);
    if (!names.length) names = ((loadRoster() || {}).students || []).map(s => String(s.name || '').trim()).filter(Boolean);
    if (!names.length) throw new Error('名单为空，无法生成值日');
    if (args.shuffle !== false) names = shuffleArray(names);
    const perSlot = Math.max(1, Math.min(6, parseInt(args.perSlot, 10) || 1));
    const assignments = {};
    let cursor = 0;
    days.forEach(day => {
      assignments[day] = {};
      tasks.forEach(task => {
        const slot = [];
        for (let i = 0; i < perSlot; i++) {
          slot.push(names[cursor % names.length]);
          cursor++;
        }
        assignments[day][task] = slot;
      });
    });
    if (args.apply === true) {
      duty.days = duty.days || {};
      days.forEach(day => {
        duty.days[day] = duty.days[day] || {};
        tasks.forEach(task => { duty.days[day][task] = assignments[day][task]; });
      });
      duty.tasks = Array.from(new Set((duty.tasks || []).concat(tasks)));
      duty.updated_at = new Date().toLocaleString('zh-CN', { hour12: false });
      saveDuty(duty);
      notify('duty');
    }
    return {
      success: true,
      applied: args.apply === true,
      days,
      tasks,
      perSlot,
      assignments,
      message: args.apply === true ? '已写入值日表' : '这是轮换建议，尚未写入；确认后设置 apply=true'
    };
  }

  function toolRankForecast(args) {
    args = args || {};
    const data = loadRank() || { students: [], exams: [] };
    const exams = (data.exams || []).slice(-8);
    const students = data.students || [];
    const target = String(args.name || args.studentName || '').trim();
    const selected = target ? students.filter(s => String(s.name || '').includes(target)) : students;
    if (target && !selected.length) throw new Error('段位数据中找不到学生：' + target);
    const list = selected.slice(0, target ? 3 : 60).map(stu => {
      const placements = exams.map(exam => ({ exam: exam.name, date: exam.date, score: Number((exam.scores || {})[stu.id]) }))
        .filter(item => Number.isFinite(item.score));
      const recent = placements.slice(-3);
      const earlier = placements.slice(-6, -3);
      const avg = arr => arr.length ? arr.reduce((a, b) => a + b.score, 0) / arr.length : null;
      const recentAvg = avg(recent);
      const earlierAvg = avg(earlier);
      let trend = '数据不足';
      if (recentAvg !== null && earlierAvg !== null) {
        if (recentAvg < earlierAvg - 0.2) trend = '上升';
        else if (recentAvg > earlierAvg + 0.2) trend = '下降';
        else trend = '持平';
      }
      return {
        name: stu.name,
        rankDisplay: stu.rankDisplay,
        totalStars: stu.totalStars,
        examCount: placements.length,
        recentPlacements: recent,
        recentAveragePlacement: recentAvg === null ? null : Math.round(recentAvg * 100) / 100,
        trend,
        note: '按历次考试名次趋势估算，仅供参考'
      };
    });
    return { examCount: exams.length, students: list };
  }

  const templateFile = path.join(dataDir, 'ai-templates.json');

  function loadTemplates() {
    try {
      if (!fs.existsSync(templateFile)) return [];
      const data = JSON.parse(fs.readFileSync(templateFile, 'utf-8').replace(/^\uFEFF/, ''));
      return Array.isArray(data && data.templates) ? data.templates : [];
    } catch (e) {
      return [];
    }
  }

  function saveTemplates(list) {
    fs.writeFileSync(templateFile, JSON.stringify({ version: 1, templates: list.slice(0, 30) }, null, 2), 'utf-8');
  }

  function toolTemplateSave(args) {
    args = args || {};
    const info = findAnyTable(args);
    const source = JSON.parse(JSON.stringify(info.table));
    const name = String(args.templateName || source.name || '模板').trim().slice(0, 60);
    const templates = loadTemplates().filter(t => t.name !== name);
    templates.unshift({
      id: crypto.randomUUID(),
      name,
      type: source.type || 'ranking',
      createdAt: new Date().toLocaleString('zh-CN', { hour12: false }),
      table: Object.assign({}, source, { id: '', name: '', created_at: '' })
    });
    saveTemplates(templates);
    return { success: true, template: name, count: templates.length };
  }

  function toolTemplateApply(args) {
    args = args || {};
    const name = String(args.templateName || args.name || '').trim();
    const templates = loadTemplates();
    const tpl = templates.find(t => String(t.name) === name) || templates.find(t => String(t.name).includes(name));
    if (!tpl) throw new Error('找不到模板：' + name);
    const table = JSON.parse(JSON.stringify(tpl.table || {}));
    const tables = getTables();
    const baseName = String(args.newName || (tpl.name + ' 新表')).trim().slice(0, 60);
    let newName = baseName;
    let i = 1;
    while (tables.some(t => String(t.name || '').trim() === newName)) { newName = baseName + '(' + i + ')'; i++; }
    table.id = crypto.randomUUID();
    table.name = newName;
    table.created_at = new Date().toLocaleString('zh-CN', { hour12: false });
    tables.push(table);
    saveTables(tables);
    notify('tables');
    return { success: true, template: tpl.name, table: newName, id: table.id };
  }

  function toolTemplateList() {
    return { count: loadTemplates().length, templates: loadTemplates().map(t => ({ name: t.name, type: t.type, createdAt: t.createdAt })) };
  }

  // ===== 长期记忆工具 =====
  function requireMemoryEnabled() {
    if (!loadAiConfig().longTermMemory) {
      throw new Error('长期记忆未开启，请先在 AI 设置中打开“长期记忆”');
    }
  }

  function toolMemorySave(args) {
    args = args || {};
    requireMemoryEnabled();
    const text = String(args.text || args.content || '').trim();
    if (!text) throw new Error('请提供要记住的内容');
    if (text.length > 500) throw new Error('单条记忆不能超过 500 字');
    const data = loadAiMemory();
    if (data.entries.some(item => item.text === text)) {
      return { success: true, duplicate: true, message: '这条记忆已经存在', count: data.entries.length };
    }
    data.entries.push({
      id: crypto.randomUUID(),
      text,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    saveAiMemory(data);
    return { success: true, saved: text, count: data.entries.length };
  }

  function toolMemoryList() {
    requireMemoryEnabled();
    const data = loadAiMemory();
    return { count: data.entries.length, entries: data.entries.slice().reverse() };
  }

  function toolMemorySearch(args) {
    args = args || {};
    requireMemoryEnabled();
    const query = String(args.query || '').trim();
    if (!query) throw new Error('请提供 query');
    const list = loadAiMemory().entries.filter(item => item.text.includes(query));
    return { query, count: list.length, entries: list.slice().reverse() };
  }

  function toolMemoryDelete(args) {
    args = args || {};
    requireMemoryEnabled();
    const id = String(args.id || '').trim();
    const text = String(args.text || '').trim();
    if (!id && !text) throw new Error('请提供 id 或 text');
    const data = loadAiMemory();
    const before = data.entries.length;
    data.entries = data.entries.filter(item => {
      if (id) return item.id !== id;
      return item.text !== text;
    });
    const removed = before - data.entries.length;
    if (removed) saveAiMemory(data);
    return { success: true, removed, remaining: data.entries.length };
  }

  const TOOL_DEFS = [
    {
      name: 'get_app_overview',
      title: '读取软件概况',
      description: '读取当前版本、表格数量、学生人数、考试和作业数量等概况。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolGetOverview()
    },
    {
      name: 'list_students',
      title: '读取学生名单',
      description: '读取学生名单，可按姓名或分组筛选。',
      parameters: {
        type: 'object',
        properties: { keyword: { type: 'string', description: '姓名或分组关键词，可省略' } },
        additionalProperties: false
      },
      run: args => toolListStudents(args)
    },
    {
      name: 'query_quant',
      title: '查询班级量化',
      description: '查询量化表的姓名、分组、总分、排名和各天单元格，可按表名和学生筛选。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '量化表名称，可省略' },
          studentName: { type: 'string', description: '学生姓名，可省略' }
        },
        additionalProperties: false
      },
      run: args => toolQueryQuant(args)
    },
    {
      name: 'query_scores',
      title: '查询成绩',
      description: '查询成绩表以及班级段位中的考试记录，可按学生或考试名称筛选。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '成绩表名称，可省略' },
          studentName: { type: 'string', description: '学生姓名，可省略' },
          examName: { type: 'string', description: '考试名称，可省略' }
        },
        additionalProperties: false
      },
      run: args => toolQueryScores(args)
    },
    {
      name: 'query_rank',
      title: '查询班级段位',
      description: '查询班级段位学生星数、段位和考试记录。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolQueryRank()
    },
    {
      name: 'query_homework',
      title: '查询作业登记',
      description: '查询作业记录，可按学生或日期筛选。',
      parameters: {
        type: 'object',
        properties: {
          studentName: { type: 'string', description: '学生姓名，可省略' },
          date: { type: 'string', description: '日期，如 2026-12-06，可省略' }
        },
        additionalProperties: false
      },
      run: args => toolQueryHomework(args)
    },
    {
      name: 'open_app_page',
      title: '打开软件页面',
      description: '在软件中打开指定页面。可用页面：home、manage、roster、seat、score、homework、grade、island、converter、backup、settings。',
      parameters: {
        type: 'object',
        properties: { page: { type: 'string', enum: Object.keys(PAGE_NAMES), description: '页面标识' } },
        required: ['page'],
        additionalProperties: false
      },
      run: (args, ctx) => toolOpenPage(args, ctx)
    },
    {
      name: 'add_quant_points',
      title: '修改量化分数',
      description: '给某位学生在量化表的某一天加减分。写入前会请求用户确认。day 为第几天（1 开始），省略时使用该学生最近有记录的一天。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '量化表名称，可省略' },
          studentName: { type: 'string', description: '学生姓名' },
          points: { type: 'number', description: '加分正数，扣分负数，如 2 或 -1' },
          day: { type: 'integer', description: '第几天，从 1 开始，可省略' }
        },
        required: ['studentName', 'points'],
        additionalProperties: false
      },
      summarize: args => '在量化表中给「' + (args.studentName || '') + '」' + (Number(args.points) >= 0 ? '加 ' : '扣 ') + Math.abs(Number(args.points) || 0) + ' 分' + (args.day ? '，第 ' + args.day + ' 天' : '，最近有记录的一天'),
      run: args => toolAddQuantPoints(args)
    },
    {
      name: 'update_score',
      title: '修改成绩',
      description: '修改成绩表中某位学生某科目的成绩，留空表示清除。写入前会请求用户确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '成绩表名称' },
          studentName: { type: 'string', description: '学生姓名' },
          subject: { type: 'string', description: '科目名称' },
          score: { type: 'string', description: '新成绩，数字文本；留空字符串表示清除' }
        },
        required: ['tableName', 'studentName', 'subject', 'score'],
        additionalProperties: false
      },
      summarize: args => '把「' + (args.tableName || '') + '」中「' + (args.studentName || '') + '」的「' + (args.subject || '') + '」成绩改为 ' + (args.score === '' ? '空' : args.score),
      run: args => toolUpdateScore(args)
    },
    {
      name: 'save_homework_record',
      title: '新增作业记录',
      description: '新增一条作业登记记录。写入前会请求用户确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日期 YYYY-MM-DD，可省略为今天' },
          subject: { type: 'string', description: '科目' },
          content: { type: 'string', description: '作业内容' },
          missing: { type: 'array', items: { type: 'string' }, description: '未交学生姓名列表，可省略' },
          total: { type: 'number', description: '应交人数，可省略' }
        },
        required: ['subject', 'content'],
        additionalProperties: false
      },
      summarize: args => '新增作业记录：' + (args.subject || '') + '，' + (args.content || '').slice(0, 60),
      run: args => toolSaveHomework(args)
    },
    {
      name: 'add_roster_student',
      title: '新增学生',
      description: '向学生名单新增一名学生。写入前会请求用户确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '学生姓名' },
          group: { type: 'string', description: '分组，可省略' },
          note: { type: 'string', description: '备注，可省略' }
        },
        required: ['name'],
        additionalProperties: false
      },
      summarize: args => '在学生名单中新增「' + (args.name || '') + '」' + (args.group ? '，分组 ' + args.group : ''),
      run: args => toolAddRosterStudent(args)
    },
    {
      name: 'create_quant_table',
      title: '新建量化表',
      description: '新建一张班级量化表。写入前会请求用户确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '表格名称' },
          totalPeople: { type: 'integer', description: '学生人数' },
          membersPerGroup: { type: 'integer', description: '每组人数' }
        },
        required: ['name', 'totalPeople', 'membersPerGroup'],
        additionalProperties: false
      },
      summarize: args => '新建量化表「' + (args.name || '') + '」，' + (args.totalPeople || '') + ' 人，每组 ' + (args.membersPerGroup || '') + ' 人',
      run: args => toolCreateQuantTable(args)
    },
    {
      name: 'list_tables',
      title: '读取全部表格',
      description: '列出软件中的全部表格（量化表、成绩表、座位表），含 id、名称、人数和创建时间。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolListTables()
    },
    {
      name: 'query_seat',
      title: '查询座位表',
      description: '查询座位表布局和每个座位的姓名、行列、排名。',
      parameters: {
        type: 'object',
        properties: { tableName: { type: 'string', description: '座位表名称，可省略' } },
        additionalProperties: false
      },
      run: args => toolQuerySeat(args)
    },
    {
      name: 'get_settings',
      title: '读取软件设置',
      description: '读取通用设置和灵动岛的开关、外观、时间等配置（不包含密码）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolGetSettings()
    },
    {
      name: 'get_schedule',
      title: '读取课程表',
      description: '读取灵动岛的节次时间、单双周课程表以及当前课程状态。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolGetSchedule()
    },
    {
      name: 'get_duty',
      title: '读取值日表',
      description: '读取值日任务和周一至周五每天的值日学生。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolGetDuty()
    },
    {
      name: 'list_auto_backups',
      title: '列出自动备份',
      description: '列出数据目录中的自动备份文件，可用于恢复数据。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolListAutoBackups()
    },
    {
      name: 'get_logs',
      title: '读取操作日志',
      description: '读取最近的操作日志，可按条数限制。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: '最多返回条数，默认 30，最大 100' } },
        additionalProperties: false
      },
      run: args => toolGetLogs(args)
    },
    {
      name: 'open_table',
      title: '打开指定表格',
      description: '在主界面直接打开指定表格的编辑页，可用 tableName 或 tableId 指定。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '表格名称，可省略' },
          tableId: { type: 'string', description: '表格 id，可省略' }
        },
        additionalProperties: false
      },
      run: args => toolOpenTable(args)
    },
    {
      name: 'update_quant_cell',
      title: '修改量化单元格',
      description: '直接把量化表中某位学生某一天的单元格内容改为指定文本。写入前会请求确认。day 为第几天（1 开始）。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '量化表名称，可省略' },
          studentName: { type: 'string', description: '学生姓名' },
          day: { type: 'integer', description: '第几天，从 1 开始' },
          content: { type: 'string', description: '新的单元格内容，留空表示清除' }
        },
        required: ['studentName', 'day', 'content'],
        additionalProperties: false
      },
      summarize: args => '把「' + (args.studentName || '') + '」第 ' + (args.day || '') + ' 天的量化内容改为「' + String(args.content == null ? '' : args.content) + '」',
      run: args => toolUpdateQuantCell(args)
    },
    {
      name: 'rename_table',
      title: '重命名表格',
      description: '重命名任意表格。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '当前表格名称' },
          tableId: { type: 'string', description: '表格 id，可省略' },
          newName: { type: 'string', description: '新名称' }
        },
        required: ['newName'],
        additionalProperties: false
      },
      summarize: args => '把表格「' + (args.tableName || args.tableId || '') + '」重命名为「' + (args.newName || '') + '」',
      run: args => toolRenameTable(args)
    },
    {
      name: 'delete_table',
      title: '删除表格',
      description: '删除任意表格，删除后不可恢复。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '表格名称' },
          tableId: { type: 'string', description: '表格 id，可省略' }
        },
        required: ['tableName'],
        additionalProperties: false
      },
      summarize: args => '删除表格「' + (args.tableName || '') + '」',
      run: args => toolDeleteTable(args)
    },
    {
      name: 'manage_quant_rows',
      title: '增删量化表学生行',
      description: '向量化表添加一行学生，或按姓名删除一行学生。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'remove'], description: 'add 添加，remove 删除' },
          tableName: { type: 'string', description: '量化表名称，可省略' },
          studentName: { type: 'string', description: '学生姓名' },
          group: { type: 'integer', description: '添加时的分组，可省略' }
        },
        required: ['action', 'studentName'],
        additionalProperties: false
      },
      summarize: args => (args.action === 'remove' ? '从量化表删除「' : '向量化表添加「') + (args.studentName || '') + '」',
      run: args => toolManageQuantRows(args)
    },
    {
      name: 'create_cycle_table',
      title: '生成下一周期量化表',
      description: '基于现有量化表生成下一周期表：保留姓名与分组，清空积分和排名，旧表不变。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '来源量化表名称，可省略' },
          newName: { type: 'string', description: '新表格名称' }
        },
        required: ['newName'],
        additionalProperties: false
      },
      summarize: args => '基于「' + (args.tableName || '当前量化表') + '」生成下一周期表「' + (args.newName || '') + '」',
      run: args => toolCreateCycleTable(args)
    },
    {
      name: 'create_score_table',
      title: '新建成绩表',
      description: '新建一张成绩表，可指定人数和科目列表。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '成绩表名称' },
          totalPeople: { type: 'integer', description: '学生人数' },
          subjects: { type: 'array', items: { type: 'string' }, description: '科目名称列表，可省略' },
          subjectCount: { type: 'integer', description: '未提供 subjects 时的科目数量' }
        },
        required: ['name', 'totalPeople'],
        additionalProperties: false
      },
      summarize: args => '新建成绩表「' + (args.name || '') + '」，' + (args.totalPeople || '') + ' 人' + (Array.isArray(args.subjects) && args.subjects.length ? '，科目：' + args.subjects.join('、') : ''),
      run: args => toolCreateScoreTable(args)
    },
    {
      name: 'update_roster_student',
      title: '修改学生信息',
      description: '修改学生名单中的姓名、分组或备注。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          currentName: { type: 'string', description: '当前姓名' },
          newName: { type: 'string', description: '新姓名，可省略' },
          group: { type: 'string', description: '新分组，可省略' },
          note: { type: 'string', description: '新备注，可省略' }
        },
        required: ['currentName'],
        additionalProperties: false
      },
      summarize: args => '修改学生「' + (args.currentName || '') + '」' + (args.newName ? ' 的姓名为「' + args.newName + '」' : '') + (args.group !== undefined ? '，分组改为 ' + args.group : '') + (args.note !== undefined ? '，备注改为 ' + args.note : ''),
      run: args => toolUpdateRosterStudent(args)
    },
    {
      name: 'delete_roster_student',
      title: '删除学生',
      description: '从学生名单删除一名学生。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: { studentName: { type: 'string', description: '学生姓名' } },
        required: ['studentName'],
        additionalProperties: false
      },
      summarize: args => '从学生名单删除「' + (args.studentName || '') + '」',
      run: args => toolDeleteRosterStudent(args)
    },
    {
      name: 'update_homework_record',
      title: '修改作业记录',
      description: '修改已有作业登记的日期、科目、内容、未交名单或人数。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '作业记录 id，可省略' },
          date: { type: 'string', description: '日期 YYYY-MM-DD，可省略' },
          subject: { type: 'string', description: '科目，可省略' },
          content: { type: 'string', description: '作业内容，可省略' },
          missing: { type: 'array', items: { type: 'string' }, description: '未交学生姓名列表，可省略' },
          total: { type: 'number', description: '应交人数，可省略' }
        },
        additionalProperties: false
      },
      summarize: args => '修改作业记录' + (args.id ? '（' + args.id + '）' : '') + (args.subject ? '：' + args.subject : '') + (args.content ? '，内容改为「' + String(args.content).slice(0, 50) + '」' : ''),
      run: args => toolUpdateHomework(args)
    },
    {
      name: 'delete_homework_record',
      title: '删除作业记录',
      description: '删除一条作业记录。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '作业记录 id，可省略' },
          date: { type: 'string', description: '日期，可省略' },
          subject: { type: 'string', description: '科目，可省略' }
        },
        additionalProperties: false
      },
      summarize: args => '删除作业记录' + (args.id ? '（' + args.id + '）' : '') + (args.date ? '，' + args.date : '') + (args.subject ? ' ' + args.subject : ''),
      run: args => toolDeleteHomework(args)
    },
    {
      name: 'set_duty_assignees',
      title: '安排值日学生',
      description: '设置某天某项值日任务的学生名单，传空数组表示清空。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          day: { type: 'string', description: '周一至周五，或 1-5' },
          task: { type: 'string', description: '值日任务，如 扫地、拖地、擦黑板' },
          students: { type: 'array', items: { type: 'string' }, description: '学生姓名列表' }
        },
        required: ['day', 'task', 'students'],
        additionalProperties: false
      },
      summarize: args => '把' + (args.day || '') + '的「' + (args.task || '') + '」安排为：' + (Array.isArray(args.students) ? args.students.join('、') : String(args.students || '')),
      run: args => toolSetDuty(args)
    },
    {
      name: 'add_rank_exam',
      title: '录入段位考试',
      description: '向班级段位系统新增一次考试并录入成绩，学生不存在时自动添加。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          examName: { type: 'string', description: '考试名称' },
          date: { type: 'string', description: '考试日期 YYYY-MM-DD，可省略为今天' },
          mode: { type: 'string', enum: ['score', 'rank'], description: 'score 为分数，rank 为排名' },
          scores: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: '学生姓名' },
                score: { type: 'number', description: '分数或排名' }
              },
              required: ['name', 'score'],
              additionalProperties: false
            },
            description: '学生成绩列表'
          }
        },
        required: ['examName', 'scores'],
        additionalProperties: false
      },
      summarize: args => '新增段位考试「' + (args.examName || '') + '」，录入 ' + (Array.isArray(args.scores) ? args.scores.length : 0) + ' 人成绩',
      run: args => toolAddRankExam(args)
    },
    {
      name: 'delete_rank_exam',
      title: '删除段位考试',
      description: '删除班级段位系统中的一次考试，删除后段位会重新计算。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: { examName: { type: 'string', description: '考试名称' } },
        required: ['examName'],
        additionalProperties: false
      },
      summarize: args => '删除段位考试「' + (args.examName || '') + '」',
      run: args => toolDeleteRankExam(args)
    },
    {
      name: 'create_seat_table',
      title: '生成座位表',
      description: '按学生名单或指定顺序生成并保存座位表。可指定排数分组、每组列数，默认 3 组每组 4 列。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '座位表名称，可省略' },
          source: { type: 'string', enum: ['roster', 'random', 'score', 'quant'], description: '名单来源，默认 roster；score/quant 需配合 sourceTableName' },
          sourceTableName: { type: 'string', description: '来源成绩表或量化表名称，可省略' },
          students: { type: 'array', items: { type: 'string' }, description: '直接指定学生姓名顺序，可省略' },
          groups: { type: 'integer', description: '每排分组数，默认 3' },
          colsPerGroup: { type: 'integer', description: '每组座位列数，默认 4' }
        },
        additionalProperties: false
      },
      summarize: args => '生成座位表「' + (args.name || '自动命名') + '」，' + (args.groups || 3) + ' 组，每组 ' + (args.colsPerGroup || 4) + ' 列',
      run: args => toolCreateSeatTable(args)
    },
    {
      name: 'update_settings',
      title: '修改软件设置',
      description: '修改音效、语言、字体、主题、自动保存及灵动岛相关设置（不含密码）。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          settings: {
            type: 'object',
            description: '要修改的设置键值对，可用键：soundEnabled、soundVolume、language(zh/en)、fontFamily、bgmEnabled、bgmVolume、autoSave、autoLock、themeSkin、displayTheme、show_island、island_auto_start、island_top_margin、island_alert_width、island_alert_hold_ms、island_hide_on_fullscreen、island_show_wakeup_anim、show_sub_island、sub_island_collapsed、sub_island_auto_collapse_sec、anim_fade_panel、anim_fade_text、anim_duration、island_advance_minutes、island_countdown_sec',
            additionalProperties: true
          }
        },
        required: ['settings'],
        additionalProperties: false
      },
      summarize: args => '修改设置：' + Object.keys((args && args.settings) || {}).map(k => k + '=' + args.settings[k]).join('，'),
      run: args => toolUpdateSettings(args)
    },
    {
      name: 'set_island_course',
      title: '修改课程表',
      description: '修改单周或双周某天某节的课程，course 留空表示清除。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          week: { type: 'string', enum: ['odd', 'even'], description: 'odd 单周，even 双周' },
          day: { type: 'integer', description: '1-7，周一至周日' },
          period: { type: 'integer', description: '第几节，从 1 开始' },
          course: { type: 'string', description: '课程名称，留空清除' }
        },
        required: ['week', 'day', 'period', 'course'],
        additionalProperties: false
      },
      summarize: args => '把' + (args.week === 'even' ? '双周' : '单周') + '周' + ['一', '二', '三', '四', '五', '六', '日'][(args.day || 1) - 1] + '第 ' + (args.period || '') + ' 节改为「' + (args.course || '空') + '」',
      run: args => toolSetIslandCourse(args)
    },
    {
      name: 'update_island_period',
      title: '修改节次时间',
      description: '修改某一节课的名称或起止时间。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          period: { type: 'integer', description: '第几节，从 1 开始' },
          name: { type: 'string', description: '节次名称，可省略' },
          start: { type: 'string', description: '开始时间 HH:MM，可省略' },
          end: { type: 'string', description: '结束时间 HH:MM，可省略' }
        },
        required: ['period'],
        additionalProperties: false
      },
      summarize: args => '修改第 ' + (args.period || '') + ' 节' + (args.name ? '名称为 ' + args.name : '') + (args.start ? '，开始 ' + args.start : '') + (args.end ? '，结束 ' + args.end : ''),
      run: args => toolUpdateIslandPeriod(args)
    },
    {
      name: 'show_island_alert',
      title: '灵动岛提醒',
      description: '立即在灵动岛上显示一条提醒文字。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '提醒文字' },
          type: { type: 'string', enum: ['info', 'success', 'warn', 'warning'], description: '提醒类型，可省略' },
          ms: { type: 'integer', description: '显示时长毫秒，可省略' }
        },
        required: ['text'],
        additionalProperties: false
      },
      run: args => toolShowIslandAlert(args)
    },
    {
      name: 'restore_auto_backup',
      title: '恢复自动备份',
      description: '用指定自动备份覆盖当前表格数据，恢复前会自动保存当前数据。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: { file: { type: 'string', description: '备份文件名，先用 list_auto_backups 查询' } },
        required: ['file'],
        additionalProperties: false
      },
      summarize: args => '用自动备份「' + (args.file || '') + '」覆盖当前表格数据',
      run: args => toolRestoreAutoBackup(args)
    },
    {
      name: 'convert_file',
      title: '转换文件格式',
      description: '把本机 Excel/CSV 文件转换为 xlsx、csv 或 pdf。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: '源文件完整路径' },
          outputFormat: { type: 'string', enum: ['xlsx', 'csv', 'pdf'], description: '输出格式' },
          outputPath: { type: 'string', description: '输出文件路径，可省略（默认与源文件同目录）' }
        },
        required: ['filePath', 'outputFormat'],
        additionalProperties: false
      },
      summarize: args => '把「' + (args.filePath || '') + '」转换为 ' + String(args.outputFormat || '').toUpperCase(),
      run: args => toolConvertFile(args)
    },
    {
      name: 'seat_layout_preview',
      title: '预览座位表布局',
      description: '读取座位表的文本网格、行列、走道、空位和重复姓名。只读。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略（默认最近一张）' },
          tableId: { type: 'string', description: '座位表 ID，可省略' }
        },
        additionalProperties: false
      },
      run: args => toolSeatLayoutPreview(args)
    },
    {
      name: 'seat_layout_validate',
      title: '校验座位表布局',
      description: '检查越界、走道冲突、坐标重复、重名、空位、名单未入座等问题。只读。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          tableId: { type: 'string', description: '座位表 ID，可省略' }
        },
        additionalProperties: false
      },
      run: args => toolSeatLayoutValidate(args)
    },
    {
      name: 'seat_move_student',
      title: '移动学生座位',
      description: '把学生移动到指定排/列（列号不含走道）。目标有人时需 swap=true 才会交换。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          studentName: { type: 'string', description: '学生姓名' },
          row: { type: 'integer', description: '目标排号，从 1 开始' },
          col: { type: 'integer', description: '目标列号，从 1 开始（不含走道）' },
          swap: { type: 'boolean', description: '目标有人时是否交换，默认 false' }
        },
        required: ['studentName', 'row', 'col'],
        additionalProperties: false
      },
      summarize: args => '把「' + args.studentName + '」移到第' + args.row + '排第' + args.col + '列' + (args.swap ? '（必要时交换）' : ''),
      run: args => toolSeatMoveStudent(args)
    },
    {
      name: 'seat_swap_students',
      title: '交换两个座位',
      description: '交换两名学生的座位。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          studentA: { type: 'string', description: '第一个学生姓名' },
          studentB: { type: 'string', description: '第二个学生姓名' }
        },
        required: ['studentA', 'studentB'],
        additionalProperties: false
      },
      summarize: args => '交换「' + args.studentA + '」和「' + args.studentB + '」的座位',
      run: args => toolSeatSwapStudents(args)
    },
    {
      name: 'seat_clear',
      title: '清空座位',
      description: '按学生姓名或排/列清空一个座位。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          studentName: { type: 'string', description: '要清空的学生姓名，可省略' },
          row: { type: 'integer', description: '排号，从 1 开始' },
          col: { type: 'integer', description: '列号，从 1 开始（不含走道）' }
        },
        additionalProperties: false
      },
      summarize: args => args.studentName ? ('清空「' + args.studentName + '」的座位') : ('清空第' + args.row + '排第' + args.col + '列'),
      run: args => toolSeatClear(args)
    },
    {
      name: 'seat_fill_empty',
      title: '填充空座位',
      description: '把未入座学生按从前到后、从左到右填入空位。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          names: { type: 'array', items: { type: 'string' }, description: '指定要补入的学生，省略则使用名单' }
        },
        additionalProperties: false
      },
      summarize: () => '把未入座学生依次填入空座位',
      run: args => toolSeatFillEmpty(args)
    },
    {
      name: 'seat_rule_set',
      title: '保存排座规则',
      description: '保存结构化排座规则到座位表，不立即重排。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          rule: { type: 'object', description: '规则对象', properties: {
            strategy: { type: 'string', enum: ['score_desc', 'score_asc', 'name', 'random', 'custom'] },
            frontRows: { type: 'integer', description: '前几排优先' },
            preferFront: { type: 'array', items: { type: 'string' } },
            fixed: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, row: { type: 'integer' }, col: { type: 'integer' } }, required: ['name', 'row', 'col'] } },
            separate: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
            customOrder: { type: 'array', items: { type: 'string' } }
          } }
        },
        required: ['rule'],
        additionalProperties: false
      },
      summarize: args => '保存「' + (args.tableName || '当前座位表') + '」的排座规则',
      run: args => toolSeatRuleSet(args)
    },
    {
      name: 'seat_rule_preview',
      title: '预览排座结果',
      description: '按规则计算新座位并返回调整清单和网格，不修改数据。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          rule: { type: 'object', description: '规则对象，字段同 seat_rule_set' }
        },
        additionalProperties: false
      },
      run: args => toolSeatRulePreview(args)
    },
    {
      name: 'seat_rule_apply',
      title: '应用排座规则',
      description: '按规则实际重排座位；省略 rule 时使用已保存的规则。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          rule: { type: 'object', description: '规则对象，省略则使用座位表已保存规则' }
        },
        additionalProperties: false
      },
      summarize: args => '按排座规则重排「' + (args.tableName || '当前座位表') + '」',
      run: args => toolSeatRuleApply(args)
    },
    {
      name: 'seat_export',
      title: '导出座位表',
      description: '把座位表导出为 xlsx、csv、json、html 或 md，会弹出保存位置选择框。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          format: { type: 'string', enum: ['xlsx', 'csv', 'json', 'html', 'md'], description: '导出格式，默认 xlsx' }
        },
        additionalProperties: false
      },
      run: args => toolSeatExport(args)
    },
    {
      name: 'table_describe',
      title: '读取表格结构',
      description: '读取任意表格的类型、字段、行列数、布局、科目等结构信息。只读。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '表格名称' },
          tableId: { type: 'string', description: '表格 ID' }
        },
        additionalProperties: false
      },
      run: args => toolTableDescribe(args)
    },
    {
      name: 'table_read_rows',
      title: '分页读取表格行',
      description: '分页读取表格行，可按学生姓名或小组筛选。只读。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '表格名称' },
          tableId: { type: 'string', description: '表格 ID' },
          offset: { type: 'integer', description: '起始位置，默认 0' },
          limit: { type: 'integer', description: '读取数量，默认 50，最多 200' },
          studentName: { type: 'string', description: '按姓名筛选，可省略' },
          group: { type: 'string', description: '按小组筛选，可省略' }
        },
        additionalProperties: false
      },
      run: args => toolTableReadRows(args)
    },
    {
      name: 'table_schema_validate',
      title: '校验表格结构',
      description: '检查表格必要字段、坐标、数组结构是否完整。只读。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '表格名称' },
          tableId: { type: 'string', description: '表格 ID' }
        },
        additionalProperties: false
      },
      run: args => toolTableSchemaValidate(args)
    },
    {
      name: 'table_duplicate',
      title: '复制表格',
      description: '复制任意表格为新表格。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '源表格名称' },
          newName: { type: 'string', description: '新表格名称，可省略' }
        },
        required: ['tableName'],
        additionalProperties: false
      },
      summarize: args => '复制表格「' + args.tableName + '」',
      run: args => toolTableDuplicate(args)
    },
    {
      name: 'table_export',
      title: '导出表格文件',
      description: '把任意表格导出为 xlsx、csv、json、html 或 md，会弹出保存位置选择框。',
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '表格名称' },
          tableId: { type: 'string', description: '表格 ID' },
          format: { type: 'string', enum: ['xlsx', 'csv', 'json', 'html', 'md'], description: '导出格式，默认 xlsx' }
        },
        additionalProperties: false
      },
      run: args => toolTableExport(args)
    },
    {
      name: 'export_path_request',
      title: '选择导出路径',
      description: '弹出系统保存/文件夹选择框，返回一次性导出令牌。AI 不能自行指定任意路径。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['file', 'folder'], description: '文件或文件夹，默认 file' },
          defaultName: { type: 'string', description: '默认文件名，可省略' },
          title: { type: 'string', description: '对话框标题，可省略' }
        },
        additionalProperties: false
      },
      run: args => toolExportPathRequest(args)
    },
    {
      name: 'file_write',
      title: '写入文件',
      description: '把文本内容写入用户选择的文件；没有令牌时会弹出保存位置选择框。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要写入的文本内容' },
          filename: { type: 'string', description: '文件名/建议文件名，可省略' },
          token: { type: 'string', description: 'export_path_request 返回的令牌，可省略' }
        },
        required: ['content'],
        additionalProperties: false
      },
      run: args => toolFileWrite(args)
    },
    {
      name: 'file_read_text',
      title: '读取文本文件',
      description: '让用户选择一个文本/CSV/JSON 文件并读取内容，最大 5 MB。只读。',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string', description: '选择框标题，可省略' } },
        additionalProperties: false
      },
      run: args => toolFileReadText(args)
    },
    {
      name: 'export_history',
      title: '查看导出记录',
      description: '查看最近的导出/写文件记录及文件是否仍存在。只读。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: '返回条数，默认 20，最多 50' } },
        additionalProperties: false
      },
      run: args => toolExportHistory(args)
    },
    {
      name: 'batch_add_points',
      title: '批量加减分',
      description: '给多名学生批量加减量化分，支持 dryRun 预览。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '量化表名称，可省略' },
          students: { type: 'array', items: { type: 'string' }, description: '学生姓名数组' },
          points: { type: 'number', description: '加减分值，负数为扣分' },
          day: { type: 'integer', description: '第几周，1-12，可省略' },
          dryRun: { type: 'boolean', description: 'true 时只预览不写入' }
        },
        required: ['students', 'points'],
        additionalProperties: false
      },
      summarize: args => '批量给 ' + (args.students || []).length + ' 名学生' + (Number(args.points) >= 0 ? '加' : '扣') + Math.abs(Number(args.points) || 0) + '分',
      run: args => toolBatchAddPoints(args)
    },
    {
      name: 'batch_update_cells',
      title: '批量修改量化单元格',
      description: '批量修改量化表多个学生的周记录，支持 dryRun。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '量化表名称，可省略' },
          updates: { type: 'array', items: { type: 'object', properties: {
            studentName: { type: 'string' },
            day: { type: 'integer' },
            content: { type: 'string' }
          }, required: ['studentName', 'day', 'content'] } },
          dryRun: { type: 'boolean' }
        },
        required: ['updates'],
        additionalProperties: false
      },
      summarize: args => '批量修改 ' + (args.updates || []).length + ' 个量化单元格',
      run: args => toolBatchUpdateCells(args)
    },
    {
      name: 'batch_move_seats',
      title: '批量移动座位',
      description: '一次移动多名学生，支持 dryRun。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '座位表名称，可省略' },
          moves: { type: 'array', items: { type: 'object', properties: {
            studentName: { type: 'string' },
            row: { type: 'integer' },
            col: { type: 'integer' },
            swap: { type: 'boolean' }
          }, required: ['studentName', 'row', 'col'] } },
          dryRun: { type: 'boolean' }
        },
        required: ['moves'],
        additionalProperties: false
      },
      summarize: args => '批量移动 ' + (args.moves || []).length + ' 名学生座位',
      run: args => toolBatchMoveSeats(args)
    },
    {
      name: 'batch_import_roster',
      title: '批量导入名单',
      description: '从数组或文本批量导入学生，自动跳过重名，支持 dryRun。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          students: { type: 'array', items: { type: 'object' }, description: '学生对象数组，至少包含 name' },
          text: { type: 'string', description: '每行“姓名,小组,备注”的文本，可省略' },
          dryRun: { type: 'boolean' }
        },
        additionalProperties: false
      },
      summarize: args => '批量导入名单',
      run: args => toolBatchImportRoster(args)
    },
    {
      name: 'batch_update_homework',
      title: '批量登记作业',
      description: '一次登记多条作业记录，支持 dryRun。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          records: { type: 'array', items: { type: 'object', properties: {
            date: { type: 'string' },
            subject: { type: 'string' },
            content: { type: 'string' },
            missing: { type: 'array', items: { type: 'string' } },
            total: { type: 'integer' }
          }, required: ['subject', 'content'] } },
          date: { type: 'string', description: '默认日期，可省略' },
          dryRun: { type: 'boolean' }
        },
        required: ['records'],
        additionalProperties: false
      },
      summarize: args => '批量登记 ' + (args.records || []).length + ' 条作业',
      run: args => toolBatchUpdateHomework(args)
    },
    {
      name: 'batch_delete_tables',
      title: '批量删除表格',
      description: '按名称或 ID 批量删除表格，支持 dryRun。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tables: { type: 'array', items: { type: 'string' }, description: '表格名称或 ID 数组' },
          dryRun: { type: 'boolean' }
        },
        required: ['tables'],
        additionalProperties: false
      },
      summarize: args => '批量删除 ' + (args.tables || []).length + ' 张表格',
      run: args => toolBatchDeleteTables(args)
    },
    {
      name: 'batch_export_tables',
      title: '批量导出表格',
      description: '选择文件夹后把多张表格批量导出为同一种格式。',
      parameters: {
        type: 'object',
        properties: {
          tables: { type: 'array', items: { type: 'string' }, description: '表格名称或 ID 数组' },
          format: { type: 'string', enum: ['xlsx', 'csv', 'json', 'html', 'md'], description: '导出格式' }
        },
        required: ['tables'],
        additionalProperties: false
      },
      run: args => toolBatchExportTables(args)
    },
    {
      name: 'undo_last_action',
      title: '撤销上一步 AI 操作',
      description: '恢复最近一次 AI 写操作前的数据快照，覆盖表格、名单、作业、段位和值日数据。写入前会请求确认。',
      write: true,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      summarize: () => '撤销最近一次 AI 数据修改',
      run: () => toolUndoLastAction()
    },
    {
      name: 'redo_last_action',
      title: '重做上一步 AI 操作',
      description: '重新应用最近一次被撤销的 AI 修改。写入前会请求确认。',
      write: true,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      summarize: () => '重做最近一次被撤销的 AI 修改',
      run: () => toolRedoLastAction()
    },
    {
      name: 'action_history',
      title: '查看操作历史',
      description: '查看当前可撤销/可重做的 AI 操作列表。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolActionHistory()
    },
    {
      name: 'action_preview',
      title: '预览工具操作摘要',
      description: '返回某个工具调用会做什么、是否需要确认，不执行修改。只读。',
      parameters: {
        type: 'object',
        properties: {
          toolName: { type: 'string', description: '工具名' },
          arguments: { type: 'object', description: '工具参数，可省略' }
        },
        required: ['toolName'],
        additionalProperties: false
      },
      run: args => toolActionPreview(args)
    },
    {
      name: 'data_health_check',
      title: '检查数据健康',
      description: '检查重复表格、异常坐标、重名、作业与段位孤立记录等问题。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolDataHealthCheck()
    },
    {
      name: 'ui_get_state',
      title: '读取界面状态',
      description: '读取当前页面、打开的表格、弹窗、编辑状态和可见文字。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolUiGetState()
    },
    {
      name: 'ui_screenshot',
      title: '截取软件窗口',
      description: '截取主窗口或 AI 窗口并保存为 PNG，返回文件路径。',
      parameters: {
        type: 'object',
        properties: { target: { type: 'string', enum: ['main', 'ai'], description: '窗口，默认 main' } },
        additionalProperties: false
      },
      run: args => toolUiScreenshot(args)
    },
    {
      name: 'ui_read_visible_text',
      title: '读取页面可见文字',
      description: '读取当前主页面可见文本，最多 6000 字。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolUiReadVisibleText()
    },
    {
      name: 'ui_highlight_element',
      title: '高亮界面元素',
      description: '按 CSS 选择器滚动并高亮页面元素，帮助用户找到入口。',
      parameters: {
        type: 'object',
        properties: { selector: { type: 'string', description: 'CSS 选择器，如 #btn-save' } },
        required: ['selector'],
        additionalProperties: false
      },
      run: args => toolUiHighlightElement(args)
    },
    {
      name: 'search_students',
      title: '跨模块搜索学生',
      description: '在名单、量化、成绩、座位、作业、段位中搜索学生。只读。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '姓名关键词' },
          limit: { type: 'integer', description: '最多返回条数，默认 20' }
        },
        required: ['query'],
        additionalProperties: false
      },
      run: args => toolSearchStudents(args)
    },
    {
      name: 'student_profile',
      title: '读取学生综合画像',
      description: '汇总单个学生的名单、量化、成绩、作业缺交和段位信息。只读。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '学生姓名' } },
        required: ['name'],
        additionalProperties: false
      },
      run: args => toolStudentProfile(args)
    },
    {
      name: 'class_report',
      title: '生成班级统计摘要',
      description: '汇总人数、量化前列、各科平均分、作业缺交排行。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolClassReport()
    },
    {
      name: 'homework_reminder',
      title: '生成作业缺交提醒',
      description: '按学生汇总最近作业缺交情况。只读。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '指定日期 YYYY-MM-DD，可省略' },
          days: { type: 'integer', description: '最近几条记录，默认 7' }
        },
        additionalProperties: false
      },
      run: args => toolHomeworkReminder(args)
    },
    {
      name: 'duty_generate',
      title: '生成值日轮换',
      description: '按名单轮换生成值日安排；apply=true 时写入值日表。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'array', items: { type: 'string' }, description: '星期列表，可省略' },
          tasks: { type: 'array', items: { type: 'string' }, description: '任务列表，可省略' },
          names: { type: 'array', items: { type: 'string' }, description: '参与名单，省略则用全班' },
          perSlot: { type: 'integer', description: '每个任务几人，默认 1' },
          shuffle: { type: 'boolean', description: '是否打乱，默认 true' },
          apply: { type: 'boolean', description: '是否写入值日表，默认 false' }
        },
        additionalProperties: false
      },
      summarize: args => args.apply ? '按轮换生成并写入值日表' : '生成值日轮换建议',
      run: args => toolDutyGenerate(args)
    },
    {
      name: 'rank_forecast',
      title: '查看段位趋势',
      description: '根据最近考试名次计算学生的上升/下降趋势，仅供参考。只读。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '学生姓名，省略则返回多人' } },
        additionalProperties: false
      },
      run: args => toolRankForecast(args)
    },
    {
      name: 'template_save',
      title: '保存表格模板',
      description: '把指定表格保存为可复用的本地模板。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          tableName: { type: 'string', description: '源表格名称' },
          templateName: { type: 'string', description: '模板名称，可省略' }
        },
        required: ['tableName'],
        additionalProperties: false
      },
      run: args => toolTemplateSave(args)
    },
    {
      name: 'template_apply',
      title: '从模板建表',
      description: '用已保存模板创建一张新表格。写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          templateName: { type: 'string', description: '模板名称' },
          newName: { type: 'string', description: '新表格名称，可省略' }
        },
        required: ['templateName'],
        additionalProperties: false
      },
      summarize: args => '从模板「' + args.templateName + '」创建新表格',
      run: args => toolTemplateApply(args)
    },
    {
      name: 'template_list',
      title: '查看表格模板',
      description: '列出已保存的本地表格模板。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolTemplateList()
    },
    {
      name: 'memory_save',
      title: '保存长期记忆',
      description: '保存一条长期偏好或规则；需在 AI 设置中开启长期记忆，写入前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '要记住的内容，最多 500 字' } },
        required: ['text'],
        additionalProperties: false
      },
      run: args => toolMemorySave(args)
    },
    {
      name: 'memory_list',
      title: '查看长期记忆',
      description: '列出已保存的长期记忆。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      run: () => toolMemoryList()
    },
    {
      name: 'memory_search',
      title: '搜索长期记忆',
      description: '按关键词搜索长期记忆。只读。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '关键词' } },
        required: ['query'],
        additionalProperties: false
      },
      run: args => toolMemorySearch(args)
    },
    {
      name: 'memory_delete',
      title: '删除长期记忆',
      description: '按 id 或原文删除一条长期记忆，删除前会请求确认。',
      write: true,
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '记忆 id，可省略' },
          text: { type: 'string', description: '记忆原文，可省略' }
        },
        additionalProperties: false
      },
      run: args => toolMemoryDelete(args)
    }
  ];

  const TOOL_MAP = {};
  TOOL_DEFS.forEach(tool => { TOOL_MAP[tool.name] = tool; });

  function toolsForApi() {
    return TOOL_DEFS.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }
    }));
  }

  function systemPrompt(cfg) {
    const info = getLicenseInfo();
    const base = [
      '你是“班级服务管理系统”内置的全功能 AI 助手，可以回答任何问题，也可以直接操作软件里的全部功能。',
      '当前版本：' + (info.label || '普通版') + '；当前日期：' + todayString() + '。',
      cfg.allowData
        ? '你可以调用工具读取或操作软件：打开页面与表格、量化表、成绩表、学生名单、作业、值日、班级段位、座位表、灵动岛与课程表、设置、自动备份、文件格式转换等。也可以预览/校验/重排座位、批量操作、撤销上一步 AI 修改、读取界面状态与截图、导出文件、搜索学生和生成统计。涉及修改、删除、恢复时必须调用写工具，系统会自动让用户确认；用户取消后不得声称已修改成功。不要编造数据，也不要在没有工具结果时声称操作成功。'
        : '用户已关闭“允许访问班级数据”，因此本次不能调用任何数据工具。如果用户要求查询或修改数据，请让他在 AI 设置中开启数据访问。',
      '工具返回的数据可能包含学生姓名和成绩，请只引用回答所需的部分，不要无必要地整段复述。',
      '用户可能随消息发送图片或文件。文本类文件的内容会直接附在消息里，Word/PDF/PPT/Excel 会先提取文字，图片会作为视觉内容提供。请直接读取并回答，不要要求用户重新发送或另存为路径；如果附件内容确实缺失，再说明原因。如果当前模型无法识别图片，请明确提示用户切换到支持视觉的模型。',
      '导出文件必须使用工具，并让用户在系统对话框中选择保存位置；不要自行编造路径。批量工具可先用 dryRun 预览。',
      '数学、物理、化学公式使用标准 LaTeX：行内用 $...$，独立公式用 $$...$$；变量和运算优先使用符号，不要用英文单词代替变量名，中文说明放在公式外，必要时使用 \\text{}。',
      '回答语言：' + (cfg.responseLanguage === 'en' ? '英文' : (cfg.responseLanguage === 'auto' ? '跟随用户提问的语言' : '简体中文')) + '。' +
        '回答风格：' + (cfg.responseStyle === 'concise' ? '优先给出简洁结论，只保留必要步骤。' : (cfg.responseStyle === 'detailed' ? '在关键步骤展开说明，必要时使用小标题和列表。' : '保持简洁、准确、可执行。')) +
        '涉及多步操作时按顺序调用工具，并在完成后用一两句话汇报结果。'
    ];
    if (cfg.showThinking !== false) {
      base.push('在正式回答前，先用 <thinking>...</thinking> 写出简短的思考过程（关键判断、步骤和是否需要调用工具），然后给出正式回答；思考过程控制在 8 行以内，不要重复正式回答。');
    }
    if (cfg.customInstructions) {
      base.push('以下是用户设置的自定义指令，请在不违反上述数据安全与确认规则的前提下优先遵守：\n' + cfg.customInstructions);
    }
    if (cfg.longTermMemory) {
      const entries = loadAiMemory().entries.slice(-20);
      if (entries.length) {
        base.push('以下是用户开启长期记忆后保存的偏好/规则，相关时使用；如需新增请调用 memory_save：\n' +
          entries.map((item, index) => (index + 1) + '. ' + item.text).join('\n'));
      }
    }
    return base.join('\n');
  }

  function askConfirmation(sender, action, signal) {
    return new Promise(resolve => {
      if (signal && signal.aborted) { resolve(false); return; }
      const id = crypto.randomUUID();
      let onAbort = null;
      const timer = setTimeout(() => {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        pendingConfirmations.delete(id);
        resolve(false);
      }, 180000);
      pendingConfirmations.set(id, approved => {
        clearTimeout(timer);
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        pendingConfirmations.delete(id);
        resolve(approved === true);
      });
      if (signal) {
        onAbort = () => {
          clearTimeout(timer);
          pendingConfirmations.delete(id);
          try { sender.send('ai:confirm-cancel', { id }); } catch (e) {}
          resolve(false);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        sender.send('ai:confirm', Object.assign({ id }, action));
      } catch (e) {
        clearTimeout(timer);
        pendingConfirmations.delete(id);
        resolve(false);
      }
    });
  }

  function parseToolArgs(raw) {
    if (!raw) return {};
    if (typeof raw === 'object') return raw;
    try {
      const parsed = JSON.parse(String(raw));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function splitThinking(content) {
    let text = String(content || '');
    const parts = [];
    text = text.replace(/<(thinking|reasoning)>([\s\S]*?)<\/\1>/gi, (match, tag, inner) => {
      const value = String(inner || '').trim();
      if (value) parts.push(value);
      return '';
    });
    const open = text.search(/<(thinking|reasoning)>/i);
    if (open >= 0) {
      const inner = text.slice(open).replace(/<\/?(thinking|reasoning)>/gi, '').trim();
      if (inner) parts.push(inner);
      text = text.slice(0, open);
    }
    return { content: text.trim(), thinking: parts.join('\n\n') };
  }

  async function handleChat(event, payload) {
    const denied = accessError();
    if (denied) return denied;
    const cfg = loadAiConfig();
    const key = getStoredApiKey();
    if (!key) {
      return { success: false, error: '还没有配置 API Key。请打开 AI 设置填写。', needConfig: true };
    }
    const input = normalizeMessages(payload && payload.messages, cfg);
    if (!input.length) return { success: false, error: '请输入内容' };
    const requestId = String((payload && payload.requestId) || crypto.randomUUID());
    const controller = new AbortController();
    activeRequests.set(requestId, controller);
    const toolEvents = [];
    try {
      let messages = [{ role: 'system', content: systemPrompt(cfg) }].concat(input);
      const tools = cfg.allowData ? toolsForApi() : null;
      let thinking = '';
      const streamDelta = chunk => {
        try {
          event.sender.send('ai:stream', {
            requestId,
            mode: 'chat',
            reasoning: chunk.reasoning || '',
            content: chunk.content || ''
          });
        } catch (e) {}
      };
      for (let round = 0; round < 10; round++) {
        if (controller.signal.aborted) throw new Error('已停止生成');
        const data = await callChat(cfg, key, messages, tools, controller.signal, streamDelta);
        const choice = data && data.choices && data.choices[0];
        const message = choice && choice.message;
        if (!message) throw new Error('接口没有返回有效消息');
        const parsed = splitThinking(message.content || '');
        const nativeThinking = String(message.reasoning_content || message.reasoning || '').trim();
        if (nativeThinking) thinking += (thinking ? '\n\n' : '') + nativeThinking;
        if (parsed.thinking) thinking += (thinking ? '\n\n' : '') + parsed.thinking;
        const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        if (calls.length) {
          messages.push({
            role: 'assistant',
            content: message.content || '',
            tool_calls: calls
          });
          for (const call of calls) {
            const name = call && call.function && call.function.name;
            const tool = TOOL_MAP[name];
            const args = parseToolArgs(call && call.function && call.function.arguments);
            let result;
            let status = 'done';
            if (!tool) {
              result = { error: '未知工具：' + name };
              status = 'error';
            } else {
              let beforeSnapshot = null;
              try {
                if (tool.write) {
                  const isPreview = args && (args.dryRun === true || (name === 'duty_generate' && args.apply !== true));
                  if (isPreview) {
                    result = await tool.run(args, { sender: event.sender });
                  } else {
                    const approved = await askConfirmation(event.sender, {
                      tool: name,
                      title: tool.title,
                      summary: tool.summarize ? tool.summarize(args) : tool.title,
                      args
                    }, controller.signal);
                    if (controller.signal.aborted) {
                      result = { cancelled: true, message: '用户停止了生成' };
                      status = 'cancelled';
                    } else if (!approved) {
                      result = { cancelled: true, message: '用户取消了这次修改' };
                      status = 'cancelled';
                    } else {
                      if (NO_SNAPSHOT_TOOLS.indexOf(name) === -1) beforeSnapshot = captureDataSnapshot();
                      result = await tool.run(args, { sender: event.sender });
                      if (beforeSnapshot && result && !result.cancelled && !result.error) {
                        recordUndoEntry(
                          tool.title + (tool.summarize ? ('：' + tool.summarize(args)) : ''),
                          beforeSnapshot,
                          captureDataSnapshot()
                        );
                      }
                    }
                  }
                } else {
                  result = await tool.run(args, { sender: event.sender });
                }
              } catch (e) {
                result = { error: e && e.message ? e.message : String(e) };
                status = 'error';
              }
            }
            const evt = {
              name,
              title: tool ? tool.title : name,
              status,
              summary: tool && tool.summarize ? tool.summarize(args) : (tool ? tool.title : name)
            };
            toolEvents.push(evt);
            try { event.sender.send('ai:tool-event', Object.assign({ requestId }, evt)); } catch (e) {}
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify(result).slice(0, 30000)
            });
          }
          continue;
        }
        const content = parsed.content;
        if (!content) throw new Error('AI 没有返回内容，请换一种问法');
        return { success: true, requestId, content, reasoning: thinking.trim(), toolEvents };
      }
      throw new Error('工具调用次数过多，请把问题拆小一点');
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      const hasImages = input.some(function (m) {
        return m && Array.isArray(m.content) && m.content.some(function (part) { return part && part.type === 'image_url'; });
      });
      let error = message === '已停止生成' ? '已停止生成' : message;
      if (hasImages && message !== '已停止生成' && /image|vision|multimodal|content|unsupported|invalid|不支持|无法/i.test(message)) {
        error = message + '\n\n当前模型可能不支持图片识别。请在 AI 设置中改用支持视觉的模型，或移除图片后重试。';
      }
      return {
        success: false,
        requestId,
        error: error,
        aborted: message === '已停止生成'
      };
    } finally {
      activeRequests.delete(requestId);
    }
  }

  function register() {
    if (registered) return;
    registered = true;

    ipcMain.handle('ai-get-config', () => {
      const denied = accessError();
      if (denied) return denied;
      return { success: true, config: publicConfig() };
    });

    ipcMain.handle('ai-set-config', (event, input) => {
      const denied = accessError();
      if (denied) return denied;
      try {
        const current = loadAiConfig();
        const cfg = {
          baseUrl: input && input.baseUrl !== undefined ? normalizeBaseUrl(input.baseUrl) : current.baseUrl,
          model: String(input && input.model !== undefined ? input.model : current.model).trim().slice(0, 120) || DEFAULT_MODEL,
          temperature: input && input.temperature !== undefined ? Math.min(1, Math.max(0, Number.isFinite(Number(input.temperature)) ? Number(input.temperature) : 0.7)) : current.temperature,
          topP: input && input.topP !== undefined ? Math.min(1, Math.max(0, Number(input.topP) || 0)) : current.topP,
          maxTokens: input && input.maxTokens !== undefined ? Math.min(8192, Math.max(0, parseInt(input.maxTokens, 10) || 0)) : current.maxTokens,
          contextLimit: input && input.contextLimit !== undefined ? Math.min(50, Math.max(4, parseInt(input.contextLimit, 10) || 20)) : current.contextLimit,
          allowData: input && input.allowData !== undefined ? input.allowData !== false : current.allowData,
          longTermMemory: input && input.longTermMemory !== undefined ? input.longTermMemory === true : current.longTermMemory,
          saveHistory: input && input.saveHistory !== undefined ? input.saveHistory !== false : current.saveHistory,
          enterToSend: input && input.enterToSend !== undefined ? input.enterToSend !== false : current.enterToSend,
          autoScroll: input && input.autoScroll !== undefined ? input.autoScroll !== false : current.autoScroll,
          showTimestamps: input && input.showTimestamps !== undefined ? input.showTimestamps === true : current.showTimestamps,
          showThinking: input && input.showThinking !== undefined ? input.showThinking !== false : current.showThinking,
          uiFontSize: input && input.uiFontSize !== undefined ? (input.uiFontSize === 'large' ? 'large' : 'normal') : current.uiFontSize,
          customInstructions: input && input.customInstructions !== undefined ? String(input.customInstructions || '').slice(0, 2000) : current.customInstructions,
          responseStyle: input && input.responseStyle !== undefined ? (['balanced', 'concise', 'detailed'].indexOf(input.responseStyle) >= 0 ? input.responseStyle : 'balanced') : current.responseStyle,
          responseLanguage: input && input.responseLanguage !== undefined ? (['zh', 'en', 'auto'].indexOf(input.responseLanguage) >= 0 ? input.responseLanguage : 'zh') : current.responseLanguage,
          providers: current.providers,
          agentWorkspace: current.agentWorkspace
        };
        saveAiConfig(cfg);
        if (input && Object.prototype.hasOwnProperty.call(input, 'apiKey')) {
          setStoredApiKey(input.apiKey);
        }
        return { success: true, config: publicConfig() };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('ai-memory-list', () => {
      const denied = accessError();
      if (denied) return denied;
      const cfg = loadAiConfig();
      return { success: true, enabled: cfg.longTermMemory, entries: loadAiMemory().entries.slice().reverse() };
    });

    ipcMain.handle('ai-memory-clear', () => {
      const denied = accessError();
      if (denied) return denied;
      saveAiMemory({ entries: [] });
      return { success: true };
    });

    ipcMain.handle('ai-test', async (event, input) => {
      const denied = accessError();
      if (denied) return denied;
      try {
        const cfg = loadAiConfig();
        const testCfg = {
          baseUrl: input && input.baseUrl ? normalizeBaseUrl(input.baseUrl) : cfg.baseUrl,
          model: String((input && input.model) || cfg.model).trim() || cfg.model,
          temperature: 0
        };
        const key = input && input.apiKey ? String(input.apiKey).trim() : getStoredApiKey();
        if (!key) return { success: false, error: '请先填写 API Key' };
        const data = await callChat(testCfg, key, [{ role: 'user', content: '只回复：连接成功' }], null, null);
        const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        return { success: true, message: String(content || '连接成功').slice(0, 200) };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('ai-provider-save', (event, input) => {
      const denied = accessError();
      if (denied) return denied;
      try {
        const current = loadAiConfig();
        const name = String((input && input.name) || '').trim().slice(0, 40);
        const model = String((input && input.model) || '').trim().slice(0, 120);
        if (!name) throw new Error('请填写供应商名称');
        if (!model) throw new Error('请填写模型名称');
        const baseUrl = normalizeBaseUrl(input && input.baseUrl);
        const editingId = input && input.id ? String(input.id) : '';
        const index = editingId ? current.providers.findIndex(provider => provider.id === editingId) : -1;
        if (editingId && index < 0) throw new Error('要编辑的供应商不存在');
        if (index < 0 && current.providers.length >= 20) throw new Error('最多只能添加 20 个供应商');
        const id = index >= 0 ? editingId : 'p_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
        const provider = { id, name, baseUrl, model };
        if (index >= 0) current.providers[index] = provider;
        else current.providers.push(provider);
        saveAiConfig(current);
        if (input && input.apiKey !== undefined) setProviderApiKey(id, input.apiKey);
        return { success: true, config: publicConfig(), providerId: id };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('ai-provider-delete', (event, input) => {
      const denied = accessError();
      if (denied) return denied;
      try {
        const id = String((input && input.id) || '');
        if (!id) throw new Error('缺少供应商 ID');
        const current = loadAiConfig();
        current.providers = current.providers.filter(provider => provider.id !== id);
        saveAiConfig(current);
        setProviderApiKey(id, '');
        return { success: true, config: publicConfig() };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('ai-provider-activate', (event, input) => {
      const denied = accessError();
      if (denied) return denied;
      try {
        const id = String((input && input.id) || '');
        const current = loadAiConfig();
        const provider = current.providers.find(item => item.id === id);
        if (!provider) throw new Error('供应商不存在');
        current.baseUrl = provider.baseUrl;
        current.model = provider.model;
        saveAiConfig(current);
        const key = getProviderApiKey(id);
        if (key) setStoredApiKey(key);
        return { success: true, config: publicConfig(), hasKey: !!key };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('ai-provider-test', async (event, input) => {
      const denied = accessError();
      if (denied) return denied;
      try {
        const id = String((input && input.id) || '');
        const current = loadAiConfig();
        const stored = id ? current.providers.find(provider => provider.id === id) : null;
        const baseUrl = normalizeBaseUrl((input && input.baseUrl) || (stored && stored.baseUrl) || current.baseUrl);
        const model = String((input && input.model) || (stored && stored.model) || current.model).trim();
        if (!model) throw new Error('请填写模型名称');
        const key = input && input.apiKey ? String(input.apiKey).trim() : (id ? getProviderApiKey(id) : '');
        if (!key) return { success: false, error: '请先填写或保存该供应商的 API Key' };
        const data = await callChat({ baseUrl, model, temperature: 0 }, key, [{ role: 'user', content: '只回复：连接成功' }], null, null);
        const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        return { success: true, message: String(content || '连接成功').slice(0, 200) };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('ai-chat', (event, payload) => handleChat(event, payload));

    ipcMain.handle('ai-abort', (event, requestId) => {
      const controller = activeRequests.get(String(requestId || ''));
      if (controller) controller.abort();
      return { success: true };
    });

    ipcMain.handle('agent-workspace-get', (event, input) => {
      const mode = input && input.mode === 'firstaid' ? 'firstaid' : 'agent';
      const denied = agentModeAccessError(mode);
      if (denied) return denied;
      try {
        return getAgentWorkspaceState(mode);
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('agent-workspace-select', async (event, input) => {
      const mode = input && input.mode === 'firstaid' ? 'firstaid' : 'agent';
      const denied = agentModeAccessError(mode);
      if (denied) return denied;
      try {
        if (mode === 'firstaid') return getAgentWorkspaceState(mode);
        if (!dialog || !dialog.showOpenDialog) return { success: false, error: '当前环境无法打开文件夹选择器' };
        const result = await dialog.showOpenDialog({
          title: '选择项目文件夹',
          properties: ['openDirectory', 'createDirectory']
        });
        if (!result || result.canceled || !result.filePaths || !result.filePaths.length) return getAgentWorkspaceState();
        setAgentWorkspace(result.filePaths[0]);
        return getAgentWorkspaceState();
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('agent-list-files', (event, input) => {
      const mode = input && input.mode === 'firstaid' ? 'firstaid' : 'agent';
      const denied = agentModeAccessError(mode);
      if (denied) return denied;
      try {
        return getAgentWorkspaceState(mode);
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('agent-read-file', (event, input) => {
      const mode = input && input.mode === 'firstaid' ? 'firstaid' : 'agent';
      const denied = agentModeAccessError(mode);
      if (denied) return denied;
      try {
        const root = resolveAgentRoot(mode);
        const file = readAgentFile(input && input.path, root);
        const lines = file.content.split('\n');
        return {
          success: true,
          path: String(input.path).replace(/\\/g, '/'),
          content: file.content,
          lines: lines.length,
          size: Buffer.byteLength(file.content, 'utf8')
        };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('agent-save-file', (event, input) => {
      const mode = input && input.mode === 'firstaid' ? 'firstaid' : 'agent';
      const denied = agentModeAccessError(mode);
      if (denied) return denied;
      try {
        const root = resolveAgentRoot(mode);
        const rel = String(input && input.path || '').replace(/\\/g, '/').trim();
        if (!rel) return { success: false, error: '缺少文件路径' };
        const content = String(input && input.content == null ? '' : input.content);
        if (content.length > 1500000) return { success: false, error: '文件内容不能超过 1.5MB' };
        if (content.indexOf('\0') >= 0) return { success: false, error: '文件内容不能包含空字符' };
        const abs = agentSafePath(rel, root);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
        return { success: true, path: rel, size: Buffer.byteLength(content, 'utf8') };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('agent-apply-edit', (event, input) => {
      const mode = input && input.mode === 'firstaid' ? 'firstaid' : 'agent';
      const denied = agentModeAccessError(mode);
      if (denied) return denied;
      try {
        const id = String(input && input.id || '');
        const edit = agentEditStore.get(id);
        if (!edit) return { success: false, error: '修改建议已过期，请让 Agent 重新生成' };
        const written = writeAgentEditRecord(edit);
        if (!written.success) return { success: false, error: written.error };
        agentEditStore.delete(id);
        return {
          success: true,
          path: edit.path,
          size: written.size,
          message: '已写入 ' + edit.path
        };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('agent-discard-edit', (event, input) => {
      agentEditStore.delete(String(input && input.id || ''));
      return { success: true };
    });

    ipcMain.handle('agent-request-upgrade', () => {
      try {
        if (showMainWindow) showMainWindow();
        if (sendMainWindowMessage) {
          setTimeout(() => {
            try { sendMainWindowMessage('license:required', { feature: '创作者 Agent' }); } catch (e) {}
          }, 220);
        }
        return { success: true };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });

    ipcMain.handle('agent-chat', (event, payload) => handleAgentChat(event, payload));

    ipcMain.on('ai-confirm-response', (event, payload) => {
      const id = payload && payload.id;
      const resolve = pendingConfirmations.get(id);
      if (resolve) resolve(payload.approved === true);
    });
  }

  return { register };
}

module.exports = { createAiService };
