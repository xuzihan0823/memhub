'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const core = require('../../core/src');

const MAX_SEEN = 200;
const MAX_TOOL_INJECTIONS_PER_TURN = 3;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const NO_OUTPUT = '{}';
const CODEX_TOOLS = {
  load: 'mcp__memhub__memory_load',
  search: 'mcp__memhub__memory_search',
  propose: 'mcp__memhub__memory_propose',
  forget: 'mcp__memhub__memory_forget',
};
const CODEX_CODE_MODE_BOOT_NOTE = 'Codex 调用提示：若当前工具列表仅见 exec（code_mode），在 exec JS 中调用 tools.mcp__memhub__memory_load(...) / tools.mcp__memhub__memory_search(...) / tools.mcp__memhub__memory_propose(...) / tools.mcp__memhub__memory_forget(...)；普通模式下直接调用 mcp__memhub__memory_*。';
const CODEX_CODE_MODE_SHORT_NOTE = '（Codex code_mode 仅见 exec 时，在 exec 中调用 tools.mcp__memhub__memory_propose / tools.mcp__memhub__memory_forget）';

function isCodexHost(host, payload = {}) {
  if (host === 'codex') return true;
  const tp = String(payload.transcript_path || '');
  return tp.includes(`${path.sep}.codex${path.sep}`);
}

function cacheFileFor({ cacheDir, cwd, sessionId }) {
  if (!sessionId) return null;
  const key = crypto.createHash('sha1').update(`${cwd}\0${sessionId}`).digest('hex');
  return path.join(cacheDir, `${key}.json`);
}

function readState(file) {
  const empty = {
    ids: [],
    dirs: [],
    turn: 0,
    turnsSinceSelfCheck: 0,
    compactPending: false,
    toolInjections: 0,
    wrote: false,
    handoffTouched: false,
    turnTranscriptOffset: 0,
    turnStartedAt: 0,
    workspaceSig: null,
  };
  if (!file || !fs.existsSync(file)) return empty;
  try {
    return { ...empty, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return empty;
  }
}

function writeState(file, state) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...state, ids: state.ids.slice(-MAX_SEEN), dirs: state.dirs.slice(-MAX_SEEN), updatedAt: Date.now() }));
    fs.renameSync(tmp, file);
  } catch {
    // non-fatal
  }
}

function lastAssistantText(transcriptPath, maxBytes = 64 * 1024) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  try {
    const st = fs.statSync(transcriptPath);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const len = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      const lines = buf.toString('utf8').split('\n').reverse();
      for (const line of lines) {
        if (!line.includes('"assistant"')) continue;
        try {
          const rec = JSON.parse(line);
          const message = rec?.message || (rec?.type === 'response_item' ? rec.payload : null);
          const content = message?.content;
          const text = typeof content === 'string'
            ? content
            : Array.isArray(content) ? content.filter(p => p?.type === 'text' || p?.type === 'output_text').map(p => p.text).join('\n') : '';
          if (message?.role === 'assistant' && text.trim()) return text.trim();
        } catch {
          // partial line
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // unreadable transcript
  }
  return '';
}

function toolFilePaths(toolInput, cwd) {
  const patch = typeof toolInput?.command === 'string' && toolInput.command.includes('*** Begin Patch') ? toolInput.command : '';
  const raws = patch
    ? [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)].map(m => (m[1] || m[2]).trim())
    : [toolInput?.file_path || toolInput?.notebook_path || toolInput?.path];
  return raws.filter(raw => typeof raw === 'string' && raw).map(raw => path.resolve(cwd, raw));
}

function relativeToProject(absPath, stores) {
  const base = stores.projectRoot || stores.cwd;
  if (!absPath || !base) return null;
  const rel = path.relative(base, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function isMemoryRelPath(relPath) {
  const norm = String(relPath || '').replace(/^"|"$/g, '').split(' -> ').pop().trim();
  return norm === '.memory' || norm.startsWith('.memory/') || norm.includes('/.memory/');
}

function listWorktrees(repoDir) {
  try {
    const raw = execFileSync('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const paths = raw.split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9).trim()).filter(Boolean);
    return { raw, paths };
  } catch {
    return { raw: '', paths: [] };
  }
}

function worktreeModifiedSince(wtDir, sinceMs) {
  if (!wtDir || !sinceMs || !fs.existsSync(wtDir)) return false;
  try {
    const statusRaw = execFileSync('git', ['-C', wtDir, 'status', '--porcelain', '--untracked-files=normal'], {
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of statusRaw.split('\n')) {
      if (!line) continue;
      const rel = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop().trim();
      if (!rel || isMemoryRelPath(rel)) continue;
      const abs = path.join(wtDir, rel);
      try {
        if (fs.statSync(abs).mtimeMs >= sinceMs - 1000) return true;
      } catch {
        // deleted file inside touched worktree
        if (line.slice(0, 2).includes('D')) return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

function workspaceSignature(repoDir) {
  if (!repoDir || !fs.existsSync(repoDir)) return null;
  try {
    const top = execFileSync('git', ['-C', repoDir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!top) return null;
    const headSha = execFileSync('git', ['-C', top, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const { raw: wtRaw } = listWorktrees(top);
    const statusRaw = execFileSync('git', ['-C', top, 'status', '--porcelain', '--untracked-files=normal'], {
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const hash = crypto.createHash('sha1');
    hash.update(headSha + '\n' + wtRaw + '\n');
    const trackedPaths = [];
    for (const line of statusRaw.split('\n')) {
      if (!line) continue;
      const code = line.slice(0, 2);
      const rel = line.slice(3);
      if (isMemoryRelPath(rel)) continue;
      hash.update(line + '\n');
      if (code === '??') {
        try {
          const st = fs.statSync(path.join(top, rel.replace(/^"|"$/g, '')));
          hash.update(`u:${st.size}:${st.mtimeMs}\n`);
        } catch {
          // ignore
        }
      } else {
        const cleanRel = rel.replace(/^"|"$/g, '').split(' -> ').pop().trim();
        trackedPaths.push(cleanRel);
      }
    }
    if (trackedPaths.length) {
      const diffRaw = execFileSync('git', ['-C', top, 'diff', '--no-ext-diff', '--', ...trackedPaths.slice(0, 200)], {
        encoding: 'utf8',
        timeout: 1500,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      hash.update(diffRaw);
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

function transcriptSize(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return 0;
  try {
    return fs.statSync(transcriptPath).size;
  } catch {
    return 0;
  }
}

function hasRecentFileInDir(dirPath, sinceMs) {
  if (!dirPath || !sinceMs || !fs.existsSync(dirPath)) return false;
  try {
    for (const name of fs.readdirSync(dirPath)) {
      if (!name.endsWith('.md')) continue;
      const st = fs.statSync(path.join(dirPath, name));
      if (st.mtimeMs >= sinceMs - 1000) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function inspectCodexTurnActivity({ transcriptPath, offset = 0, stores, turnStartedAt = 0 }) {
  let memoryWritten = false;
  let handoffTouched = false;
  let wroteFromTranscript = false;
  const callArgs = [];
  const endOffset = transcriptSize(transcriptPath);

  if (transcriptPath && typeof transcriptPath === 'string' && endOffset > offset) {
    try {
      const len = Math.min(endOffset - offset, 2 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(transcriptPath, 'r');
      try {
        fs.readSync(fd, buf, 0, len, endOffset - len);
      } finally {
        fs.closeSync(fd);
      }
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec?.type !== 'response_item' || !rec.payload) continue;
        const p = rec.payload;
        if (!['function_call', 'custom_tool_call', 'mcp_tool_call'].includes(p.type)) continue;
        const name = String(p.name || '');
        const rawArgs = String(p.arguments || p.input || '');
        if (rawArgs) callArgs.push(rawArgs);
        if (/memory_propose$|memory_forget$|_propose$|_forget$/.test(name)) {
          memoryWritten = true;
          if (rawArgs.includes('handoff')) handoffTouched = true;
        } else if (name === 'exec' || name === 'js') {
          if (/mcp__memhub__memory_(propose|forget)\b|\bmemory_(propose|forget)\s*\(/.test(rawArgs)) {
            memoryWritten = true;
            if (rawArgs.includes('handoff')) handoffTouched = true;
          }
          if (rawArgs.includes('*** Begin Patch')) wroteFromTranscript = true;
        } else if (EDIT_TOOLS.has(name)) {
          wroteFromTranscript = true;
        }
      }
    } catch {
      // non-fatal
    }
  }

  if (turnStartedAt > 0) {
    const projectHandoffs = stores.projectDir ? path.join(stores.projectDir, 'handoffs') : null;
    const globalHandoffs = path.join(stores.globalDir, 'handoffs');
    if (hasRecentFileInDir(projectHandoffs, turnStartedAt) || hasRecentFileInDir(globalHandoffs, turnStartedAt)) {
      memoryWritten = true;
      handoffTouched = true;
    }
  }

  return { memoryWritten, handoffTouched, wroteFromTranscript, touchedText: callArgs.join('\n'), endOffset };
}

function codexMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && ['text', 'input_text', 'output_text'].includes(part.type))
    .map(part => String(part.text || ''))
    .filter(Boolean)
    .join('\n');
}

const CODEX_INJECTED_PREFIXES = ['# AGENTS.md instructions for ', '<environment_context>', '<user_instructions>', '<app-context>', '<multi_agent', '<memory-'];

function codexTranscriptMessages(transcriptPath) {
  let raw;
  try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch { return []; }
  const messages = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record.type !== 'response_item' || !record.payload) continue;
    const payload = record.payload;
    const timestamp = record.timestamp;
    if (payload.type === 'message') {
      if (payload.role !== 'user' && payload.role !== 'assistant') continue;
      const text = codexMessageText(payload.content);
      if (!text.trim()) continue;
      if (payload.role === 'user' && CODEX_INJECTED_PREFIXES.some(prefix => text.trimStart().startsWith(prefix))) continue;
      messages.push({ message_key: String(payload.id || `${record.ordinal}:message`), role: payload.role, content: payload.content, timestamp });
      continue;
    }
    if (payload.type === 'custom_tool_call' || payload.type === 'function_call') {
      const input = payload.input ?? payload.arguments;
      if (!payload.name && input === undefined) continue;
      const text = input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input);
      messages.push({
        message_key: String(payload.id || payload.call_id),
        role: 'tool', type: 'tool_call',
        text: `[调用 ${payload.name || 'unknown'}]${text ? ` ${text}` : ''}`,
        timestamp,
      });
      continue;
    }
    if (payload.type === 'custom_tool_call_output' || payload.type === 'function_call_output') {
      const text = codexMessageText(payload.output);
      if (!text.trim()) continue;
      messages.push({
        message_key: String(payload.id || payload.call_id),
        role: 'tool', type: 'tool_result',
        text, is_error: payload.status === 'failed',
        timestamp,
      });
    }
  }
  return messages;
}

async function captureCodexSession(stores, payload) {
  const transcriptPath = payload.transcript_path;
  const sessionId = String(payload.session_id || payload.sessionId || '');
  if (!transcriptPath || !sessionId || !core.sessionConfig(stores).enabled) return;
  const messages = codexTranscriptMessages(transcriptPath);
  if (!messages.length) return;
  await core.captureSession(stores, { origin_agent: 'codex', source_session_id: sessionId, messages });
}

function contextOutput(eventName, text) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: text } });
}

function claudeTranscriptMessages(transcriptPath) {
  let raw;
  try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch { return []; }
  const messages = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record.isMeta || record.isSidechain || !record.uuid) continue;
    const message = record.message;
    if (!message || !['user', 'assistant'].includes(message.role)) continue;
    const content = message.content;
    if (typeof content === 'string' ? !content.trim() : !Array.isArray(content) || !content.length) continue;
    const text = typeof content === 'string'
      ? content
      : content.filter(part => part?.type === 'text').map(part => part.text || '').join('\n');
    if (text.trim() === '[Request interrupted by user]') continue;
    messages.push({ message_key: record.uuid, role: message.role, content, timestamp: record.timestamp });
  }
  return messages;
}

async function captureClaudeSession(stores, payload) {
  const transcriptPath = payload.transcript_path;
  const sessionId = String(payload.session_id || payload.sessionId || '');
  if (!transcriptPath || !sessionId || !core.sessionConfig(stores).enabled) return;
  const messages = claudeTranscriptMessages(transcriptPath);
  if (!messages.length) return;
  await core.captureSession(stores, { origin_agent: 'claude-code', source_session_id: sessionId, messages });
}

async function runHook({ event, payload = {}, flags = {}, host = '', homeDir, globalDir, cacheDir, fetchImpl } = {}) {
  const cwd = payload.cwd || flags.cwd || process.cwd();
  const stores = core.resolveStores({ cwd, homeDir, globalDir });
  const codex = isCodexHost(host || flags.host, payload);
  const tools = codex ? CODEX_TOOLS : undefined;
  const sessionId = String(payload.session_id || payload.sessionId || '');
  const file = cacheFileFor({ cacheDir: cacheDir || path.join(homeDir || os.homedir(), '.cache', 'memhub', 'sessions'), cwd, sessionId });
  const state = readState(file);

  if (codex) {
    if (event === 'UserPromptSubmit' || event === 'Stop') {
      try { await captureCodexSession(stores, payload); } catch { /* session capture is best-effort */ }
    }
  } else if (event === 'UserPromptSubmit' || event === 'Stop' || event === 'SessionEnd') {
    try { await captureClaudeSession(stores, payload); } catch { /* session capture is best-effort */ }
  }

  if (event === 'PreCompact') {
    state.compactPending = true;
    writeState(file, state);
    return NO_OUTPUT;
  }

  if (event === 'SessionStart') {
    const source = String(payload.source || 'startup');
    const fresh = {
      ids: [],
      dirs: [],
      turn: 0,
      turnsSinceSelfCheck: 0,
      compactPending: source === 'compact',
      toolInjections: 0,
      wrote: false,
      handoffTouched: false,
      turnTranscriptOffset: transcriptSize(payload.transcript_path),
      turnStartedAt: Date.now(),
      workspaceSig: codex ? workspaceSignature(cwd) : null,
    };
    await core.scaffoldGlobalStore(stores.globalDir);
    const boot = await core.bootContext(stores, { tools });
    if (codex) boot.protocol = `${boot.protocol}\n${CODEX_CODE_MODE_BOOT_NOTE}`;
    writeState(file, source === 'resume' ? { ...state, toolInjections: 0 } : fresh);
    return contextOutput('SessionStart', core.renderBootBlock(boot));
  }

  if (event === 'UserPromptSubmit') {
    if (codex && state.turnStartedAt > 0) {
      const prev = inspectCodexTurnActivity({
        transcriptPath: payload.transcript_path,
        offset: state.turnTranscriptOffset,
        stores,
        turnStartedAt: state.turnStartedAt,
      });
      if (prev.memoryWritten) {
        state.turnsSinceSelfCheck = 0;
        state.compactPending = false;
      }
    }

    const prompt = String(payload.prompt || payload.user_prompt || '').trim();
    state.turn += 1;
    state.turnsSinceSelfCheck += 1;
    state.toolInjections = 0;
    state.wrote = false;
    state.handoffTouched = false;
    state.turnTranscriptOffset = transcriptSize(payload.transcript_path);
    state.turnStartedAt = Date.now();
    if (codex) state.workspaceSig = workspaceSignature(cwd);

    const cfg = core.selfCheckConfig(stores);
    const nudgeDue = cfg.enabled && (state.compactPending || state.turnsSinceSelfCheck >= cfg.everyTurns);
    let nudge = nudgeDue
      ? core.renderMemoryNudge({
          ...(codex ? { propose: CODEX_TOOLS.propose, forget: CODEX_TOOLS.forget } : {}),
          reason: state.compactPending ? 'compact' : 'interval',
        })
      : null;
    if (nudge && codex) {
      nudge = nudge.replace('</memory-nudge>', `${CODEX_CODE_MODE_SHORT_NOTE}\n</memory-nudge>`);
    }
    if (nudgeDue) {
      state.turnsSinceSelfCheck = 0;
      state.compactPending = false;
    }
    if (prompt.length < 2) {
      writeState(file, state);
      return nudge ? contextOutput('UserPromptSubmit', nudge) : NO_OUTPUT;
    }
    const result = await core.retrieveContext(stores, {
      query: prompt,
      previousContext: lastAssistantText(payload.transcript_path),
      exclude: state.ids,
      fetchImpl,
    });
    state.ids.push(...result.ids);
    writeState(file, state);
    const extra = [result.block, nudge].filter(Boolean).join('\n\n');
    return extra ? contextOutput('UserPromptSubmit', extra) : NO_OUTPUT;
  }

  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    const toolName = String(payload.tool_name || '');
    const toolInput = payload.tool_input || {};
    const failed = event === 'PostToolUseFailure';
    if (/memory_propose$|_propose$|memory_forget$|_forget$/.test(toolName) && !failed) {
      state.turnsSinceSelfCheck = 0;
      state.compactPending = false;
      if (JSON.stringify(toolInput).includes('handoff')) state.handoffTouched = true;
    }
    if (EDIT_TOOLS.has(toolName) && !failed) state.wrote = true;

    const relFiles = toolFilePaths(toolInput, cwd).map(abs => relativeToProject(abs, stores)).filter(Boolean);
    const newDirs = [...new Set(relFiles.map(rel => path.posix.dirname(rel)))].filter(dir => !state.dirs.includes(dir));
    state.dirs.push(...newDirs);
    const newDir = newDirs.length > 0;

    if ((!failed && !newDir) || state.toolInjections >= MAX_TOOL_INJECTIONS_PER_TURN) {
      writeState(file, state);
      return NO_OUTPUT;
    }
    const query = failed
      ? `${toolName} ${typeof toolInput.command === 'string' ? toolInput.command.slice(0, 300) : ''} ${String(payload.error || '').slice(0, 800)}`
      : '';
    const result = await core.retrieveContext(stores, {
      query,
      paths: relFiles,
      exclude: state.ids,
      limit: 3,
      fetchImpl,
    });
    if (result.block) {
      state.ids.push(...result.ids);
      state.toolInjections += 1;
    }
    writeState(file, state);
    return result.block ? contextOutput(event, result.block) : NO_OUTPUT;
  }

  if (event === 'Stop') {
    const notes = [];
    const pending = await core.listInboxBatches(stores);
    if (pending.length) notes.push(`MemHub 提示：当前有 ${pending.length} 条待审批记忆提案，可运行 memhub ui 处理。`);

    let currentSig = null;
    if (codex) {
      const activity = inspectCodexTurnActivity({
        transcriptPath: payload.transcript_path,
        offset: state.turnTranscriptOffset,
        stores,
        turnStartedAt: state.turnStartedAt,
      });
      if (activity.memoryWritten) {
        state.turnsSinceSelfCheck = 0;
        state.compactPending = false;
      }
      if (activity.handoffTouched) state.handoffTouched = true;
      if (activity.wroteFromTranscript) state.wrote = true;
      currentSig = workspaceSignature(cwd);
      if (state.workspaceSig && currentSig && currentSig !== state.workspaceSig) {
        state.wrote = true;
      }
      if (!state.wrote && activity.touchedText && state.turnStartedAt > 0) {
        const { paths: wtPaths } = listWorktrees(cwd);
        for (const wt of wtPaths) {
          if (activity.touchedText.includes(wt) && worktreeModifiedSince(wt, state.turnStartedAt)) {
            state.wrote = true;
            break;
          }
        }
      }
      state.turnTranscriptOffset = activity.endOffset;
      state.turnStartedAt = Date.now();
    }

    const handoffHint = state.wrote && !state.handoffTouched;
    const cfg = core.selfCheckConfig(stores);
    const due = !payload.stop_hook_active && cfg.enabled && handoffHint;
    writeState(file, {
      ...state,
      wrote: false,
      ...(codex ? { workspaceSig: currentSig } : {}),
      // Codex: don't block (causes visible user-role re-run); instead mark compactPending
      // so the next UserPromptSubmit injects a silent <memory-nudge>.
      ...(due && codex ? { compactPending: true, turnsSinceSelfCheck: 0 } : {}),
      ...(due && !codex ? { turnsSinceSelfCheck: 0, compactPending: false } : {}),
    });
    if (due && !codex) {
      const prompt = core.selfCheckPrompt();
      return JSON.stringify({
        decision: 'block',
        reason: `${prompt}\n本轮修改了文件但还没有更新任务交接单；任务未完成时请先提交 scope="handoff" 交接单。`,
        ...(notes.length ? { systemMessage: notes.join('\n') } : {}),
      });
    }
    return notes.length ? JSON.stringify({ systemMessage: notes.join('\n') }) : NO_OUTPUT;
  }

  return NO_OUTPUT;
}

module.exports = { runHook, lastAssistantText, workspaceSignature };
