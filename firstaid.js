'use strict';

// 急救箱：数据体检、损坏修复与快照回滚
// 只操作 dataDir 内的业务数据文件与 data/backups/firstaid 下的快照，不触碰安装目录。

const fs = require('fs');
const path = require('path');

// Electron 主进程中 fs 会把 app.asar 当作目录拦截，读取真实文件大小需用 original-fs
let realFs = fs;
try { realFs = require('original-fs'); } catch (e) { realFs = fs; }

const MAX_SNAPSHOTS = 20;

const CORE_FILES = [
  { key: 'tables', name: 'tables.json', label: '班级量化表', expect: 'array', backupPrefix: 'tables', required: true },
  { key: 'config', name: 'config.json', label: '软件配置', expect: 'object', backupPrefix: '', required: false },
  { key: 'secrets', name: 'secrets.json', label: '加密数据', expect: 'object', backupPrefix: '', required: false },
  { key: 'rank', name: 'rank.json', label: '班级段位', expect: 'object', backupPrefix: '', required: false },
  { key: 'roster', name: 'roster.json', label: '学生名单', expect: 'object', backupPrefix: 'roster', required: false },
  { key: 'duty', name: 'duty.json', label: '值日安排', expect: 'object', backupPrefix: 'duty', required: false },
  { key: 'homework', name: 'homework.json', label: '作业登记', expect: 'object', backupPrefix: 'homework', required: false },
  { key: 'license', name: 'license.json', label: '激活信息', expect: 'object', backupPrefix: '', required: false }
];

function pad(value, len) {
  return String(value).padStart(len || 2, '0');
}

function stampNow() {
  const d = new Date();
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' +
    pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '_' +
    pad(d.getMilliseconds(), 3);
}

function formatSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

function createFirstAidService(options) {
  const dataDir = options.dataDir;
  const resourcesDir = options.resourcesDir;
  const appVersion = options.appVersion || '';

  function backupRoot() {
    return path.join(dataDir, 'backups');
  }

  function snapshotRoot() {
    return path.join(dataDir, 'backups', 'firstaid');
  }

  // 读取 JSON：返回是否合法、是否带 BOM、解析结果
  function readJsonFile(file) {
    let raw;
    try {
      raw = fs.readFileSync(file);
    } catch (e) {
      return { ok: false, error: e.message || '读取失败', hasBom: false, data: null };
    }
    let hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    let text;
    try {
      text = raw.toString('utf8').replace(/^\uFEFF/, '');
    } catch (e) {
      return { ok: false, error: '文件编码异常', hasBom, data: null };
    }
    try {
      return { ok: true, error: '', hasBom, data: JSON.parse(text) };
    } catch (e) {
      return { ok: false, error: e.message || 'JSON 格式错误', hasBom, data: null };
    }
  }

  function matchType(data, expect) {
    if (expect === 'array') return Array.isArray(data);
    return !!data && typeof data === 'object' && !Array.isArray(data);
  }

  function findLatestValidBackup(def) {
    if (!def.backupPrefix) return null;
    const dir = backupRoot();
    let names = [];
    try {
      names = fs.readdirSync(dir)
        .filter(f => f.indexOf(def.backupPrefix + '_') === 0 && /\.json$/i.test(f))
        .sort()
        .reverse();
    } catch (e) {
      return null;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const res = readJsonFile(full);
      if (res.ok && matchType(res.data, def.expect)) return { file: full, name };
    }
    return null;
  }

  function createSnapshot(reason) {
    const root = snapshotRoot();
    fs.mkdirSync(root, { recursive: true });
    const safeReason = String(reason || 'manual').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'manual';
    const name = 'firstaid_' + stampNow() + '_' + safeReason;
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    let copied = 0;
    for (const def of CORE_FILES) {
      const src = path.join(dataDir, def.name);
      if (!fs.existsSync(src)) continue;
      try {
        fs.copyFileSync(src, path.join(dir, def.name));
        copied++;
      } catch (e) {
        // 单个文件复制失败不阻断整体快照
      }
    }
    pruneSnapshots();
    return { name, dir, copied, createdAt: Date.now() };
  }

  function listSnapshotDirs() {
    const root = snapshotRoot();
    try {
      return fs.readdirSync(root)
        .filter(name => /^firstaid_[0-9A-Za-z_-]+$/.test(name))
        .filter(name => {
          try { return fs.statSync(path.join(root, name)).isDirectory(); } catch (e) { return false; }
        })
        .sort()
        .reverse();
    } catch (e) {
      return [];
    }
  }

  function pruneSnapshots() {
    const dirs = listSnapshotDirs();
    for (let i = MAX_SNAPSHOTS; i < dirs.length; i++) {
      try { fs.rmSync(path.join(snapshotRoot(), dirs[i]), { recursive: true, force: true }); } catch (e) {}
    }
  }

  function diagnose() {
    const items = [];
    let dirOk = true;
    let dirDetail = dataDir;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.accessSync(dataDir, fs.constants.W_OK);
      dirDetail = dataDir + '（可正常读写）';
    } catch (e) {
      dirOk = false;
      dirDetail = '数据目录不可写入：' + (e.message || '未知错误');
    }
    items.push({ key: 'data-dir', label: '数据目录', status: dirOk ? 'ok' : 'error', detail: dirDetail, repairable: false });

    let tablesData = null;
    for (const def of CORE_FILES) {
      const file = path.join(dataDir, def.name);
      if (!fs.existsSync(file)) {
        items.push({
          key: def.key,
          label: def.label,
          status: def.required ? 'error' : 'warn',
          detail: def.required ? '核心数据文件缺失' : '尚未生成（使用对应功能后自动创建）',
          repairable: false
        });
        continue;
      }
      const res = readJsonFile(file);
      if (!res.ok) {
        items.push({ key: def.key, label: def.label, status: 'error', detail: 'JSON 解析失败：' + res.error, repairable: true });
        continue;
      }
      if (!matchType(res.data, def.expect)) {
        items.push({
          key: def.key,
          label: def.label,
          status: 'error',
          detail: '数据结构异常（应为' + (def.expect === 'array' ? '数组' : '对象') + '）',
          repairable: true
        });
        continue;
      }
      if (def.key === 'tables') tablesData = res.data;
      let detail = '数据正常';
      if (res.hasBom) detail = '文件带有 BOM 头，建议修复';
      try {
        detail += ' · ' + formatSize(fs.statSync(file).size);
      } catch (e) {}
      items.push({
        key: def.key,
        label: def.label,
        status: res.hasBom ? 'warn' : 'ok',
        detail,
        repairable: !!res.hasBom
      });
    }

    if (Array.isArray(tablesData)) {
      const bad = tablesData.filter(t => !t || typeof t !== 'object' || !Array.isArray(t.rows));
      if (bad.length) {
        items.push({
          key: 'tables-structure',
          label: '量化表结构',
          status: 'warn',
          detail: '共 ' + tablesData.length + ' 张表格，其中 ' + bad.length + ' 张结构不完整，建议检查',
          repairable: false
        });
      } else {
        items.push({ key: 'tables-structure', label: '量化表结构', status: 'ok', detail: '共 ' + tablesData.length + ' 张表格，结构完整', repairable: false });
      }
    }

    let backups = [];
    try {
      backups = fs.readdirSync(backupRoot())
        .filter(f => /^(tables|roster|duty|homework)_[\w.-]+\.json$/i.test(f))
        .map(f => {
          try { return { file: f, mtime: fs.statSync(path.join(backupRoot(), f)).mtimeMs }; } catch (e) { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
    } catch (e) {}
    if (backups.length) {
      const latest = new Date(backups[0].mtime).toLocaleString('zh-CN', { hour12: false });
      items.push({ key: 'auto-backup', label: '自动备份', status: 'ok', detail: '共 ' + backups.length + ' 份，最新：' + latest, repairable: false });
    } else {
      items.push({ key: 'auto-backup', label: '自动备份', status: 'warn', detail: '暂无自动备份，保存一次表格后会自动生成', repairable: false });
    }

    const asarPath = path.join(resourcesDir, 'app.asar');
    if (realFs.existsSync(asarPath)) {
      let size = 0;
      try { size = realFs.statSync(asarPath).size; } catch (e) {}
      items.push({
        key: 'app-asar',
        label: '程序文件',
        status: size > 1024 * 1024 ? 'ok' : 'warn',
        detail: 'app.asar · ' + formatSize(size) + (appVersion ? ' · v' + appVersion : ''),
        repairable: false
      });
    } else {
      items.push({ key: 'app-asar', label: '程序文件', status: 'warn', detail: '未找到 app.asar（开发模式或便携运行时可忽略）', repairable: false });
    }

    const summary = { ok: 0, warn: 0, error: 0 };
    for (const item of items) {
      if (summary[item.status] !== undefined) summary[item.status]++;
    }
    return { success: true, items, summary, dataDir, version: appVersion, checkedAt: Date.now() };
  }

  function repair() {
    let snapshot = null;
    try {
      snapshot = createSnapshot('repair');
    } catch (e) {
      return { success: false, error: '创建修复前快照失败：' + (e.message || '未知错误') };
    }
    const results = [];
    for (const def of CORE_FILES) {
      const file = path.join(dataDir, def.name);
      if (!fs.existsSync(file)) {
        results.push({ key: def.key, label: def.label, status: 'skipped', detail: '文件不存在，无需修复' });
        continue;
      }
      const res = readJsonFile(file);
      const typeOk = res.ok && matchType(res.data, def.expect);
      if (typeOk && !res.hasBom) {
        results.push({ key: def.key, label: def.label, status: 'ok', detail: '无需修复' });
        continue;
      }
      // 结构合法但带 BOM：直接重写为无 BOM 的标准 JSON
      if (typeOk && res.hasBom) {
        try {
          fs.writeFileSync(file, JSON.stringify(res.data, null, 2), 'utf-8');
          results.push({ key: def.key, label: def.label, status: 'fixed', detail: '已去除文件头 BOM' });
        } catch (e) {
          results.push({ key: def.key, label: def.label, status: 'failed', detail: '写入失败：' + (e.message || '未知错误') });
        }
        continue;
      }
      // 文件损坏或结构异常：尝试从最新合法自动备份恢复
      const candidate = findLatestValidBackup(def);
      if (candidate) {
        try {
          fs.copyFileSync(candidate.file, file);
          results.push({ key: def.key, label: def.label, status: 'fixed', detail: '已从自动备份 ' + candidate.name + ' 恢复' });
        } catch (e) {
          results.push({ key: def.key, label: def.label, status: 'failed', detail: '恢复失败：' + (e.message || '未知错误') });
        }
        continue;
      }
      results.push({
        key: def.key,
        label: def.label,
        status: 'failed',
        detail: res.ok ? '数据结构异常，且没有可用的自动备份' : '文件损坏（' + res.error + '），且没有可用的自动备份'
      });
    }
    const fixed = results.filter(r => r.status === 'fixed').length;
    const failed = results.filter(r => r.status === 'failed').length;
    return { success: true, snapshot, items: results, fixed, failed };
  }

  function listSnapshots() {
    const root = snapshotRoot();
    const names = listSnapshotDirs();
    const snapshots = names.map(name => {
      const dir = path.join(root, name);
      let files = 0;
      let size = 0;
      let time = 0;
      try {
        for (const f of fs.readdirSync(dir)) {
          if (!/\.json$/i.test(f)) continue;
          files++;
          try {
            const st = fs.statSync(path.join(dir, f));
            size += st.size;
            time = Math.max(time, st.mtimeMs);
          } catch (e) {}
        }
      } catch (e) {}
      return { name, files, size, time };
    });
    return { success: true, snapshots, dir: root };
  }

  function rollback(name) {
    const safeName = String(name || '');
    if (!/^firstaid_[0-9A-Za-z_-]+$/.test(safeName)) {
      return { success: false, error: '快照名称无效' };
    }
    const root = snapshotRoot();
    const dir = path.join(root, safeName);
    if (path.basename(dir) !== safeName || !fs.existsSync(dir)) {
      return { success: false, error: '快照不存在或已被清理' };
    }
    let snapshot = null;
    try {
      snapshot = createSnapshot('rollback');
    } catch (e) {
      return { success: false, error: '创建回滚前快照失败：' + (e.message || '未知错误') };
    }
    const restored = [];
    const skipped = [];
    for (const def of CORE_FILES) {
      const src = path.join(dir, def.name);
      if (!fs.existsSync(src)) continue;
      const res = readJsonFile(src);
      // 快照中损坏的文件不参与回滚，避免把坏数据重新写回
      if (!res.ok || !matchType(res.data, def.expect)) {
        skipped.push(def.name);
        continue;
      }
      try {
        fs.copyFileSync(src, path.join(dataDir, def.name));
        restored.push(def.name);
      } catch (e) {
        return { success: false, error: '写入 ' + def.name + ' 失败：' + (e.message || '未知错误'), snapshot, restored, skipped };
      }
    }
    if (!restored.length) {
      return { success: false, error: '快照中没有可恢复的有效数据文件', snapshot, restored, skipped };
    }
    return { success: true, restored, skipped, snapshot };
  }

  return { diagnose, repair, listSnapshots, rollback, createSnapshot };
}

module.exports = { createFirstAidService, CORE_FILES };
