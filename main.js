const { app, BrowserWindow, dialog, ipcMain, nativeTheme, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const pty = require('node-pty');
const { spawnSync } = require('child_process');
const { listLive, readDetail, tokenTally } = require('./sessions');
const codex = require('./codex');
const gemini = require('./gemini');
const copilot = require('./copilot');
const antigravity = require('./antigravity');
const { prepareHandoff, handoffPrompt } = require('./handoff');
const demo = process.env.CLAUDETERM_DEMO ? require('./demo') : null;
const {
  terminalShell,
  buildStatusLineCommand,
  buildClaudeLaunchCommand,
  buildAgentLaunchCommand,
  defaultWorkspace,
} = require('./platform');

// Under `npm start` the app would otherwise be called "Electron".
// Renamed to C3, but the data folder stays where it was so titles, open sessions
// and settings carry over.
const legacyData = path.join(app.getPath('appData'), 'ClaudeTerm');
app.setName('C3 Code');
app.setPath('userData', legacyData);

let win;
let settingsFile;
let settingsFileNoAdvisor;
let nextId = 1;
const sessions = new Map(); // id -> { pty, dataSub, statusFile, statusInterval }

// Claude Code pipes a JSON snapshot (context_window, rate_limits, workspace…)
// into the status line command on every update. We point that command at a
// per-session file via --settings, so the user's own settings stay untouched.
// Two copies: the second blanks advisorModel, so a session started without
// --advisor has no advisor even when ~/.claude/settings.json sets one.
function writeSettingsFile(advisorOff) {
  const dir = app.getPath('userData');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, advisorOff ? 'claude-settings-no-advisor.json' : 'claude-settings.json');
  const settings = {
    statusLine: {
      type: 'command',
      command: buildStatusLineCommand(process.execPath, path.join(__dirname, 'status-writer.js')),
    },
  };
  if (advisorOff) settings.advisorModel = '';
  fs.writeFileSync(file, JSON.stringify(settings));
  return file;
}

// Drop Claude Code session markers inherited from a parent Claude Code
// process (e.g. `npm start` run from inside one), otherwise the child
// session treats itself as nested and disables transcript saving.
function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function contextTokensFrom(cw) {
  const u = cw && cw.current_usage;
  if (!u) return null;
  return (
    (u.input_tokens || 0) +
    (u.cache_creation_input_tokens || 0) +
    (u.cache_read_input_tokens || 0)
  );
}

const TITLE_CHECK_MS = 15000;

function watchStatusFile(id, statusFile) {
  let lastMtime = 0;
  let aiTitle = null;
  let lastTitleCheck = 0;
  const tally = tokenTally();
  return setInterval(() => {
    let stat;
    try {
      stat = fs.statSync(statusFile);
    } catch {
      return;
    }
    if (stat.mtimeMs === lastMtime) return;
    lastMtime = stat.mtimeMs;

    let data;
    try {
      data = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    } catch {
      return; // partially written; next tick will catch it
    }

    // Claude Code names the session after the first exchange; pick it up
    // from the transcript, throttled since the file can be large.
    if (data.transcript_path && Date.now() - lastTitleCheck > TITLE_CHECK_MS) {
      lastTitleCheck = Date.now();
      aiTitle = transcriptTitle(data.transcript_path) || aiTitle;
    }

    const rl = data.rate_limits || {};
    send('status-update', {
      id,
      aiTitle,
      sessionId: data.session_id || null,
      contextTokens: contextTokensFrom(data.context_window),
      contextPct: data.context_window?.used_percentage ?? null,
      // The status line's own totals only cover the current window; sum the transcript.
      totalTokens: data.transcript_path ? tally(data.transcript_path) : null,
      model: data.model?.display_name || null,
      fiveHour: rl.five_hour || null,
      weekly: rl.seven_day || null,
      project: data.workspace?.project_dir || data.cwd || null,
    });
  }, 1000);
}

// Agents other than Claude Code have no status line hook. Each adapter finds
// the log file a session writes and folds appended lines into a status.
const ADAPTERS = {
  codex: {
    find: codex.findRollout,
    findNew: codex.findNewRollout,
    applyLines: codex.applyLines,
    title: (state) => codex.threadNames().get(state.sessionId),
  },
  gemini: {
    find: gemini.findSessionFile,
    findNew: gemini.findNewSessionFile,
    applyLines: gemini.applyLines,
    title: (state) => state.title || null,
  },
  copilot: {
    find: copilot.findSessionFile,
    findNew: copilot.findNewSessionFile,
    applyLines: copilot.applyLines,
    title: (_state, file) => copilot.sessionTitle(file),
    // Sessions live in a folder named after their id.
    idFromFile: (file) => path.basename(path.dirname(file)),
  },
  // Its conversation files can't be read, only found.
  antigravity: {
    find: antigravity.findSessionFile,
    findNew: antigravity.findNewSessionFile,
    idFromFile: antigravity.idFromFile,
    opaque: true,
  },
};

// Finds the log file the session writes and reads what is appended to it,
// sending the same update Claude Code's feed does.
function watchAgentLog(id, agent, { cwd, resumeId, since }) {
  const adapter = ADAPTERS[agent];
  const session = sessions.get(id);
  let offset = 0;
  let rest = '';
  let lastTitleCheck = 0;
  let aiTitle = null;
  const state = {};
  return setInterval(() => {
    if (!session.rollout) {
      const taken = new Set([...sessions.values()].map((s) => s.rollout).filter(Boolean));
      session.rollout = resumeId ? adapter.find(resumeId) : adapter.findNew(cwd, since, taken);
      if (!session.rollout) return;
    }
    if (adapter.opaque) {
      if (state.sessionId) return;
      state.sessionId = adapter.idFromFile(session.rollout);
      send('status-update', { id, agent, sessionId: state.sessionId, status: 'idle', project: cwd });
      return;
    }
    let size;
    try {
      size = fs.statSync(session.rollout).size;
    } catch {
      return;
    }
    if (size <= offset) return;
    const fd = fs.openSync(session.rollout, 'r');
    let chunk;
    try {
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      chunk = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    offset = size;
    const lines = (rest + chunk).split('\n');
    rest = lines.pop(); // incomplete last line
    adapter.applyLines(state, lines);
    if (!state.sessionId && adapter.idFromFile) state.sessionId = adapter.idFromFile(session.rollout);

    if (state.sessionId && Date.now() - lastTitleCheck > TITLE_CHECK_MS) {
      lastTitleCheck = Date.now();
      aiTitle = adapter.title(state, session.rollout) || aiTitle;
    }
    send('status-update', {
      id,
      agent,
      aiTitle,
      sessionId: state.sessionId || resumeId || null,
      status: state.status || 'idle',
      contextTokens: state.contextTokens ?? null,
      contextPct: state.contextPct ?? null,
      model: state.model || null,
      fiveHour: state.fiveHour || null,
      weekly: state.weekly || null,
      project: cwd,
    });
  }, 1000);
}

function createSession({ agent = 'claude', flags, resumeId, cwd, prompt, tag }, reuseId) {
  const id = reuseId || nextId++;
  const statusFile = path.join(app.getPath('userData'), `status-${process.pid}-${id}.json`);
  try {
    fs.unlinkSync(statusFile);
  } catch {}

  const home = os.homedir();
  const dir = cwd && fs.existsSync(cwd) ? cwd : home;
  const shell = terminalShell();
  const p = pty.spawn(shell.file, shell.args, {
    name: 'xterm-256color',
    cols: 100,
    rows: 30,
    cwd: dir,
    env: cleanEnv({ CLAUDETERM_STATUS_FILE: statusFile }),
  });

  const session = { pty: p, statusFile, agent };
  // Coalesce pty output into one IPC message per ~frame instead of one per
  // chunk; heavy redraws from Claude Code otherwise flood the renderer.
  let buffer = '';
  session.dataSub = p.onData((data) => {
    buffer += data;
    if (session.flushTimer) return;
    session.flushTimer = setTimeout(() => {
      session.flushTimer = null;
      const out = buffer;
      buffer = '';
      send('pty-data', { id, data: out });
    }, 8);
  });
  session.exitSub = p.onExit(() => {
    if (sessions.has(id)) {
      closeSession(id);
      send('session-exit', { id });
    }
  });
  sessions.set(id, session);
  session.statusInterval =
    agent === 'claude'
      ? watchStatusFile(id, statusFile)
      : watchAgentLog(id, agent, { cwd: dir, resumeId, since: Date.now() });

  const command =
    agent === 'claude'
      ? buildClaudeLaunchCommand({
          settingsFile: /--advisor\b/.test(flags || '') ? settingsFile : settingsFileNoAdvisor,
          resumeId,
          flags,
          prompt,
          tag,
        })
      : buildAgentLaunchCommand({ agent, resumeId, flags, prompt, tag });
  setTimeout(() => {
    if (sessions.has(id)) p.write(command + '\r');
  }, 400);

  return { id, cwd: dir, home };
}

// node-pty's native thread can still call back into JS while Electron tears
// down the Node environment, which aborts the process (SIGABRT in
// Napi::ThreadSafeFunction::CallJS). Detach and kill before that happens.
// Resolves once the pty has actually exited, so quitting can wait for the
// native exit callback instead of racing it.
function closeSession(id) {
  const s = sessions.get(id);
  if (!s) return Promise.resolve();
  sessions.delete(id);
  clearInterval(s.statusInterval);
  clearTimeout(s.flushTimer);
  s.dataSub.dispose();
  s.exitSub.dispose();
  try {
    fs.unlinkSync(s.statusFile);
  } catch {}
  return new Promise((resolve) => {
    // Windows pseudoconsole does not accept POSIX signal names.
    let timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') s.pty.kill();
        else s.pty.kill('SIGKILL');
      } catch {}
      timer = setTimeout(resolve, 1000);
    }, 1500);
    const sub = s.pty.onExit(() => {
      clearTimeout(timer);
      sub.dispose();
      resolve();
    });
    try {
      s.pty.kill();
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function closeAll() {
  return Promise.all([...sessions.keys()].map(closeSession));
}

// Hold the window close / app quit until every pty is gone, then retry.
let shuttingDown = false;
function holdUntilClosed(e, then) {
  if (!sessions.size) return;
  e.preventDefault();
  if (shuttingDown) return;
  shuttingDown = true;
  closeAll().then(() => {
    shuttingDown = false;
    then();
  });
}

// --- Past sessions from ~/.claude/projects --------------------------------

const HEAD_BYTES = 64 * 1024;

function readHead(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

const TAIL_BYTES = 256 * 1024;

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

// Claude Code writes its own short session title into the transcript
// ("ai-title", or "custom-title" after /rename). Reusing it costs no tokens.
// The latest one wins; it usually sits near the end, so check the tail first.
function findAiTitle(text) {
  let found = null;
  for (const line of text.split('\n')) {
    if (!line.includes('-title"')) continue;
    try {
      const o = JSON.parse(line);
      if (o.type === 'custom-title' && o.customTitle) found = o.customTitle;
      else if (o.type === 'ai-title' && o.aiTitle) found = o.aiTitle;
    } catch {}
  }
  return found;
}

function transcriptTitle(file, head) {
  try {
    return findAiTitle(readTail(file)) || findAiTitle(head ?? readHead(file));
  } catch {
    return null;
  }
}

function promptText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const t = content.find((c) => c && c.type === 'text');
    return t ? t.text : '';
  }
  return '';
}

function parseSessionHead(text) {
  let cwd = null;
  let title = null;
  let summary = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // last line may be cut off by HEAD_BYTES
    }
    if (obj.type === 'summary' && obj.summary && !summary) summary = obj.summary;
    if (!cwd && obj.cwd) cwd = obj.cwd;
    if (!title && obj.type === 'user' && !obj.isMeta) {
      const p = promptText(obj.message?.content).trim();
      // skip slash-command wrappers and other injected markup
      if (p && !p.startsWith('<')) title = p.replace(/\s+/g, ' ');
    }
    if (cwd && title && summary) break;
  }
  return { cwd, title: summary || title };
}

function listHistory(limit = 40) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const files = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  for (const d of dirs) {
    const dirPath = path.join(root, d.name);
    let names = [];
    try {
      names = fs.readdirSync(dirPath).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of names) {
      const full = path.join(dirPath, f);
      try {
        files.push({ full, id: f.slice(0, -6), mtime: fs.statSync(full).mtimeMs });
      } catch {}
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);

  const out = [];
  for (const f of files) {
    if (out.length >= limit) break;
    let head;
    try {
      head = readHead(f.full);
    } catch {
      continue;
    }
    const { cwd, title } = parseSessionHead(head);
    if (!title) continue; // nothing was ever asked in this session
    out.push({ id: f.id, cwd, title: transcriptTitle(f.full, head) || title, mtime: f.mtime, agent: 'claude' });
  }
  return out;
}

// --- Window ----------------------------------------------------------------

// Status files are removed when a session closes; a crash leaves them behind.
// Drop those of app instances that are no longer running.
function removeStaleStatusFiles() {
  const dir = app.getPath('userData');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = /^status-(\d+)-\d+\.json$/.exec(name);
    if (!m || Number(m[1]) === process.pid) continue;
    try {
      process.kill(Number(m[1]), 0);
      continue; // still running
    } catch (e) {
      if (e.code === 'EPERM') continue;
    }
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch {}
  }
}

function createWindow() {
  settingsFile = writeSettingsFile(false);
  settingsFileNoAdvisor = writeSettingsFile(true);
  removeStaleStatusFiles();

  win = new BrowserWindow({
    width: Number(process.env.CLAUDETERM_WIDTH) || 1200,
    height: Number(process.env.CLAUDETERM_HEIGHT) || 720,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111312' : '#FAFAF9',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      // Screenshot runs capture a window that may sit behind others.
      backgroundThrottling: !process.env.CLAUDETERM_SHOT,
    },
  });

  win.loadFile('index.html');
  // Screenshot run: CLAUDETERM_SHOT=<dir> saves one PNG per scene and quits.
  // CLAUDETERM_SCENES picks the scenes (comma-separated); the renderer sets each up.
  if (process.env.CLAUDETERM_SHOT) {
    const dir = process.env.CLAUDETERM_SHOT;
    const scenes = (process.env.CLAUDETERM_SCENES || 'main').split(',');
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    win.webContents.once('did-finish-load', async () => {
      fs.mkdirSync(dir, { recursive: true });
      await wait(5000);
      for (const scene of scenes) {
        send('demo-scene', scene);
        await wait(1500);
        win.webContents.invalidate();
        await wait(300);
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(dir, `${scene}.png`), img.toPNG());
      }
      app.quit();
    });
  }
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error') console.error('[renderer]', e.message);
  });

  win.on('close', (e) => holdUntilClosed(e, () => win && win.close()));
  win.on('closed', () => {
    win = null;
  });
}

function installAppMenu() {
  const mac = process.platform === 'darwin';
  const quit = { role: 'quit', accelerator: mac ? 'Command+Q' : 'Ctrl+Q' };
  // Cmd/Ctrl+W asks the renderer to close the active session (it confirms first).
  const closeSession = {
    label: 'Close Session',
    accelerator: 'CmdOrCtrl+W',
    click: () => send('menu-close-session'),
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    // macOS app menu carries Hide (Cmd+H), Hide Others and Quit.
    ...(mac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: mac ? [closeSession] : [closeSession, { type: 'separator' }, quit] },
    { role: 'editMenu' },
  ]));
}

ipcMain.handle('confirm-close', async (_e, text) => {
  if (!win) return false;
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: [text.close, text.cancel],
    defaultId: 0,
    cancelId: 1,
    message: text.message,
    detail: text.detail,
  });
  return response === 0;
});

ipcMain.handle('session-create', (_e, opts) => (demo ? demo.createSession(send) : createSession(opts)));
// Swap the agent inside an open tab: the new one starts in the same terminal and
// is told to read the old conversation first. The tab keeps its id.
ipcMain.handle('session-switch-agent', async (_e, { id, agent, from, cwd, tag }) => {
  if (demo || !sessions.has(id)) return false;
  const file = prepareHandoff(from, path.join(app.getPath('userData'), 'handoffs'));
  if (!file) return false;
  await closeSession(id);
  createSession({ agent, prompt: handoffPrompt(file, from.agent), tag, cwd }, id);
  return true;
});
ipcMain.handle('demo-mode', () => (demo ? { count: demo.count } : null));
// Which agent CLIs the user's login shell can find, checked once: the app's own
// PATH lacks what shell profiles add (Homebrew, npm globals).
let installedAgents = null;
function agentsInstalled() {
  if (installedAgents) return installedAgents;
  const names = ['claude', 'codex', 'gemini', 'copilot', 'agy'];
  if (process.platform === 'win32') return (installedAgents = [...names.slice(0, -1), 'antigravity']);
  const shell = terminalShell();
  const r = spawnSync(shell.file, [...shell.args, '-c', names.map((n) => `command -v ${n} >/dev/null && echo ${n}`).join('; ')], {
    encoding: 'utf8',
    timeout: 5000,
  });
  const found = (r.stdout || '')
    .split('\n')
    .filter((n) => names.includes(n))
    .map((n) => (n === 'agy' ? 'antigravity' : n));
  // If the check itself failed, offer everything rather than nothing.
  installedAgents = found.length ? found : [...names.slice(0, -1), 'antigravity'];
  return installedAgents;
}

ipcMain.handle('agents-installed', () => agentsInstalled());
// The first message for an agent taking over `from` (a past session), or null.
ipcMain.handle('handoff-prepare', (_e, from) => {
  const file = prepareHandoff(from, path.join(app.getPath('userData'), 'handoffs'));
  return file ? handoffPrompt(file, from.agent) : null;
});
ipcMain.handle('history-list', () => {
  if (demo) return demo.history();
  const items = [
    ...listHistory(),
    ...codex.listCodexHistory(),
    ...gemini.listGeminiHistory(),
    ...copilot.listCopilotHistory(),
    ...antigravity.listAntigravityHistory(),
  ]
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 40);
  return { home: os.homedir(), items };
});
// Login items register the running executable, so under `npm start` this would
// start a bare Electron at login. Only the built app offers it.
ipcMain.handle('login-item-get', () => ({
  available: app.isPackaged,
  enabled: app.isPackaged && app.getLoginItemSettings().openAtLogin,
}));
ipcMain.handle('login-item-set', (_e, enabled) => {
  if (!app.isPackaged) return false;
  app.setLoginItemSettings({ openAtLogin: !!enabled });
  return app.getLoginItemSettings().openAtLogin;
});
// ~/Developer when there is one; Windows then tries Documents. See renderer.js.
ipcMain.handle('folder-default', () => {
  const home = os.homedir();
  return { home, folder: defaultWorkspace(home, fs.existsSync) };
});
ipcMain.handle('folder-pick', async (_e, current) => {
  const res = await dialog.showOpenDialog(win, {
    defaultPath: current || os.homedir(),
    properties: ['openDirectory', 'createDirectory'],
  });
  return res.canceled ? null : res.filePaths[0];
});
ipcMain.handle('sessions-live', () => (demo ? demo.live() : listLive()));
ipcMain.handle('session-detail', (_e, id) => (demo ? demo.detail(id) : readDetail(id)));
ipcMain.on('session-close', (_e, id) => closeSession(id));
ipcMain.on('pty-input', (_e, { id, data }) => {
  const s = sessions.get(id);
  if (s) s.pty.write(data);
});
ipcMain.on('pty-resize', (_e, { id, cols, rows }) => {
  const s = sessions.get(id);
  if (!s) return;
  try {
    s.pty.resize(cols, rows);
  } catch {}
});

// A separate profile (screenshots, demos) leaves the real sessions alone.
if (process.env.CLAUDETERM_DATA) app.setPath('userData', process.env.CLAUDETERM_DATA);

app.whenReady().then(() => {
  // The packaged app gets its icon from the bundle; `npm start` would show Electron's.
  if (!app.isPackaged && process.platform === 'darwin') {
    app.dock.setIcon(path.join(__dirname, 'assets', 'icon.png'));
  }
  installAppMenu();
  createWindow();
});

app.on('before-quit', (e) => holdUntilClosed(e, () => app.quit()));

app.on('window-all-closed', () => {
  app.quit();
});
