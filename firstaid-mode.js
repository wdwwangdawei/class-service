'use strict';

// 急救箱 · 软件自救模式
// AI 只在隔离工作区（userData/firstaid/workspace）中读写源码，构建出新 app.asar 后，
// 必须由用户点击「应用并重启」才会替换安装目录，并自动备份旧版本、支持一键回滚。
// 本模块绝不直接修改安装目录中的任何文件，除非用户显式触发 apply / rollback。

// Electron 主进程的 fs 会把 app.asar 当作目录拦截，读写真实 asar 文件必须用 original-fs
let fs = require('fs');
try { fs = require('original-fs'); } catch (e) { fs = require('fs'); }
const path = require('path');
const crypto = require('crypto');

const MAX_BACKUPS = 5;
const MAX_WORKSPACE_FILES = 4000;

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

function createFirstAidModeService(options) {
  const dataRoot = options.dataRoot;
  const resourcesDir = options.resourcesDir;
  const exePath = options.exePath;
  const appVersion = options.appVersion || '';
  const exitApp = options.exitApp || (() => process.exit(0));
  const shellOpen = options.shellOpen || null;

  function rootDir() { return path.join(dataRoot, 'firstaid'); }
  function workspaceDir() { return path.join(rootDir(), 'workspace'); }
  function buildDir() { return path.join(rootDir(), 'build'); }
  function backupDir() { return path.join(rootDir(), 'backups'); }
  function metaFile() { return path.join(rootDir(), 'meta.json'); }
  function asarPath() { return path.join(resourcesDir, 'app.asar'); }

  function readMeta() {
    try {
      return JSON.parse(fs.readFileSync(metaFile(), 'utf8')) || {};
    } catch (e) {
      return {};
    }
  }

  function writeMeta(patch) {
    const meta = Object.assign(readMeta(), patch || {});
    fs.mkdirSync(rootDir(), { recursive: true });
    fs.writeFileSync(metaFile(), JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  // ===== asar 解包 =====
  function extractAsar(asarFile, destDir) {
    const buffer = fs.readFileSync(asarFile);
    if (buffer.length < 16) throw new Error('app.asar 文件不完整');
    const headerLen = buffer.readUInt32LE(4);
    if (!headerLen || headerLen > 16 * 1024 * 1024) throw new Error('app.asar 头部异常');
    const headerBuf = buffer.slice(8, 8 + headerLen);
    const jsonLen = headerBuf.readUInt32LE(4);
    if (jsonLen <= 0 || 8 + jsonLen > headerBuf.length) throw new Error('app.asar 头部格式不支持');
    const header = JSON.parse(headerBuf.slice(8, 8 + jsonLen).toString('utf8'));
    const dataOffset = 8 + headerLen;
    let count = 0;

    fs.mkdirSync(destDir, { recursive: true });
    const walk = (node, rel) => {
      const files = node && node.files ? node.files : {};
      for (const name of Object.keys(files)) {
        if (count >= MAX_WORKSPACE_FILES) return;
        if (name === '.' || name === '..' || name.indexOf('\0') >= 0) continue;
        const entry = files[name];
        const target = path.join(destDir, rel, name);
        if (entry && entry.files) {
          fs.mkdirSync(target, { recursive: true });
          walk(entry, path.join(rel, name));
          continue;
        }
        if (!entry || entry.link || entry.unpacked) continue;
        const size = Number(entry.size) || 0;
        const offset = Number(entry.offset) || 0;
        if (offset < 0 || size < 0 || dataOffset + offset + size > buffer.length) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, buffer.slice(dataOffset + offset, dataOffset + offset + size));
        count++;
      }
    };
    walk(header, '');
    return count;
  }

  // 工作区文件总数
  function countWorkspaceFiles(dir) {
    let total = 0;
    const stack = [dir];
    while (stack.length && total < 100000) {
      const current = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (e) { continue; }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) stack.push(path.join(current, entry.name));
        else if (entry.isFile()) total++;
      }
    }
    return total;
  }

  // 确保工作区存在：首次进入时从当前 app.asar 解包，之后保留用户的修改
  function ensureWorkspace() {
    const dir = workspaceDir();
    const meta = readMeta();
    if (fs.existsSync(path.join(dir, 'main.js'))) {
      return {
        success: true,
        workspace: dir,
        created: false,
        baseVersion: meta.baseVersion || appVersion,
        fileCount: countWorkspaceFiles(dir)
      };
    }
    const sourceAsar = asarPath();
    if (!fs.existsSync(sourceAsar)) {
      return { success: false, error: '未找到当前程序的 app.asar，无法创建急救箱工作区' };
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    let count;
    try {
      count = extractAsar(sourceAsar, dir);
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      return { success: false, error: '解包当前程序失败：' + (e && e.message ? e.message : e) };
    }
    if (!fs.existsSync(path.join(dir, 'main.js'))) {
      return { success: false, error: '工作区解包不完整，请重试' };
    }
    writeMeta({ baseVersion: appVersion, createdAt: Date.now(), sourceAsar });
    return { success: true, workspace: dir, created: true, baseVersion: appVersion, fileCount: count };
  }

  // ===== 构建 =====
  function listFilesRecursive(dir) {
    const result = [];
    const walk = (current, rel) => {
      const names = fs.readdirSync(current).sort();
      for (const name of names) {
        const full = path.join(current, name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) continue;
        const nextRel = rel ? rel + '/' + name : name;
        if (stat.isDirectory()) walk(full, nextRel);
        else if (stat.isFile()) result.push({ rel: nextRel, full, size: stat.size });
      }
    };
    walk(dir, '');
    return result;
  }

  function packWorkspaceToAsar(outFile) {
    const dir = workspaceDir();
    const header = { files: {} };
    const blocks = [];
    let offset = 0;
    const walk = (absDir, node) => {
      const names = fs.readdirSync(absDir).sort();
      for (const name of names) {
        const full = path.join(absDir, name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          const child = { files: {} };
          node.files[name] = child;
          walk(full, child);
        } else if (stat.isFile()) {
          const buf = fs.readFileSync(full);
          node.files[name] = { size: buf.length, offset: String(offset) };
          offset += buf.length;
          blocks.push(buf);
        }
      }
    };
    walk(dir, header);
    if (!blocks.length) throw new Error('工作区为空，无法构建');
    const json = Buffer.from(JSON.stringify(header), 'utf8');
    const payload = 4 + json.length;
    const padLen = (4 - (payload % 4)) % 4;
    const headerBuf = Buffer.alloc(4 + payload + padLen);
    headerBuf.writeUInt32LE(payload + padLen, 0);
    headerBuf.writeUInt32LE(json.length, 4);
    json.copy(headerBuf, 8);
    const sizeBuf = Buffer.alloc(8);
    sizeBuf.writeUInt32LE(4, 0);
    sizeBuf.writeUInt32LE(headerBuf.length, 4);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, Buffer.concat([sizeBuf, headerBuf].concat(blocks)));
    return { files: blocks.length, size: fs.statSync(outFile).size };
  }

  function build() {
    const ensured = ensureWorkspace();
    if (!ensured.success) return ensured;
    const outFile = path.join(buildDir(), 'app.asar');
    try {
      const packed = packWorkspaceToAsar(outFile);
      const hash = crypto.createHash('sha256').update(fs.readFileSync(outFile)).digest('hex');
      const record = {
        at: Date.now(),
        size: packed.size,
        files: packed.files,
        hash,
        version: appVersion
      };
      writeMeta({ lastBuild: record });
      return {
        success: true,
        build: record,
        sizeText: formatSize(packed.size),
        message: '构建完成：' + packed.files + ' 个文件 · ' + formatSize(packed.size)
      };
    } catch (e) {
      return { success: false, error: '构建失败：' + (e && e.message ? e.message : e) };
    }
  }

  // ===== 备份与替换 =====
  function listBackups() {
    let names = [];
    try {
      names = fs.readdirSync(backupDir()).filter(name => /^app_[0-9_]+\.asar$/.test(name)).sort().reverse();
    } catch (e) {
      return [];
    }
    return names.map(name => {
      const full = path.join(backupDir(), name);
      let size = 0;
      let at = 0;
      try {
        const stat = fs.statSync(full);
        size = stat.size;
        at = stat.mtimeMs;
      } catch (e) {}
      return { name, size, sizeText: formatSize(size), at };
    });
  }

  function pruneBackups() {
    const list = listBackups();
    for (let i = MAX_BACKUPS; i < list.length; i++) {
      try { fs.rmSync(path.join(backupDir(), list[i].name), { force: true }); } catch (e) {}
    }
  }

  function backupCurrentAsar() {
    const source = asarPath();
    if (!fs.existsSync(source)) throw new Error('未找到当前 app.asar');
    fs.mkdirSync(backupDir(), { recursive: true });
    const name = 'app_' + stampNow() + '.asar';
    const target = path.join(backupDir(), name);
    fs.copyFileSync(source, target);
    pruneBackups();
    return { name, size: fs.statSync(target).size };
  }

  // 用批处理在进程退出后替换 app.asar 并重启，避免文件占用导致替换失败
  function replaceAsarAndRestart(newAsarFile, actionLabel) {
    const targetAsar = asarPath();
    const stamp = Date.now();
    const batPath = path.join(require('os').tmpdir(), 'firstaid_' + stamp + '.bat');
    const logPath = path.join(require('os').tmpdir(), 'firstaid_' + stamp + '.log');
    const exeName = path.basename(exePath);
    const batContent = [
      '@echo off',
      'setlocal',
      'echo FirstAid ' + actionLabel + ' > "' + logPath + '"',
      'ping 127.0.0.1 -n 4 >nul',
      'taskkill /f /im "' + exeName + '" >> "' + logPath + '" 2>&1',
      'ping 127.0.0.1 -n 3 >nul',
      'if exist "' + targetAsar + '.old" del /f /q "' + targetAsar + '.old"',
      'move /y "' + targetAsar + '" "' + targetAsar + '.old" >> "' + logPath + '" 2>&1',
      'copy /y "' + newAsarFile + '" "' + targetAsar + '" >> "' + logPath + '" 2>&1',
      'if errorlevel 1 (',
      '  echo Copy FAILED, restoring >> "' + logPath + '"',
      '  move /y "' + targetAsar + '.old" "' + targetAsar + '" >> "' + logPath + '" 2>&1',
      ') else (',
      '  del /f /q "' + targetAsar + '.old" 2>nul',
      ')',
      'cd /d "' + path.dirname(exePath) + '"',
      'start "" "' + exePath + '"',
      'ping 127.0.0.1 -n 3 >nul',
      'del /f /q "' + batPath + '" 2>nul',
      'exit'
    ].join('\r\n');
    fs.writeFileSync(batPath + '.txt', batContent, 'utf8');
    try {
      const { execSync } = require('child_process');
      execSync('powershell -NoProfile -Command "Get-Content -LiteralPath \'' + (batPath + '.txt').replace(/'/g, "''") + '\' -Encoding UTF8 | Out-File -LiteralPath \'' + batPath.replace(/'/g, "''") + '\' -Encoding Default"', { windowsHide: true });
      try { fs.unlinkSync(batPath + '.txt'); } catch (e) {}
    } catch (e) {
      fs.writeFileSync(batPath, batContent, 'utf8');
    }
    require('child_process').spawn('cmd.exe', ['/c', batPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    }).unref();
    setTimeout(() => { try { exitApp(); } catch (e) {} }, 1200);
  }

  function applyBuild() {
    const built = path.join(buildDir(), 'app.asar');
    if (!fs.existsSync(built)) return { success: false, error: '还没有构建新版本，请先构建' };
    const size = fs.statSync(built).size;
    if (size < 1024 * 1024) return { success: false, error: '构建产物异常（过小），已阻止应用' };
    let backup;
    try {
      backup = backupCurrentAsar();
    } catch (e) {
      return { success: false, error: '备份当前版本失败：' + (e && e.message ? e.message : e) };
    }
    replaceAsarAndRestart(built, 'apply');
    return {
      success: true,
      restarting: true,
      backup: backup.name,
      message: '已备份当前版本，程序即将重启并应用新版本'
    };
  }

  function rollback(name) {
    const safe = String(name || '').trim();
    if (!/^app_[0-9_]+\.asar$/.test(safe)) return { success: false, error: '备份文件名不合法' };
    const source = path.join(backupDir(), safe);
    if (!fs.existsSync(source)) return { success: false, error: '备份不存在或已被清理' };
    const size = fs.statSync(source).size;
    if (size < 1024 * 1024) return { success: false, error: '备份文件异常（过小），已阻止回滚' };
    try {
      backupCurrentAsar();
    } catch (e) {
      return { success: false, error: '回滚前备份失败：' + (e && e.message ? e.message : e) };
    }
    replaceAsarAndRestart(source, 'rollback');
    return { success: true, restarting: true, message: '正在回滚到 ' + safe + '，程序即将重启' };
  }

  function resetWorkspace() {
    const dir = workspaceDir();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      return { success: false, error: '清理工作区失败：' + (e && e.message ? e.message : e) };
    }
    return ensureWorkspace();
  }

  function status() {
    const ensured = ensureWorkspace();
    if (!ensured.success) return ensured;
    const meta = readMeta();
    return {
      success: true,
      workspace: ensured.workspace,
      created: ensured.created,
      baseVersion: meta.baseVersion || appVersion,
      fileCount: ensured.fileCount,
      build: meta.lastBuild || null,
      buildText: meta.lastBuild ? formatSize(meta.lastBuild.size) : '',
      backups: listBackups(),
      appVersion
    };
  }

  async function openWorkspace() {
    const ensured = ensureWorkspace();
    if (!ensured.success) return ensured;
    if (shellOpen) {
      const error = await shellOpen(ensured.workspace);
      return { success: !error, error: error || '' };
    }
    return { success: true };
  }

  return {
    ensureWorkspace,
    status,
    build,
    applyBuild,
    listBackups,
    rollback,
    resetWorkspace,
    openWorkspace,
    workspaceDir
  };
}

module.exports = { createFirstAidModeService };
