import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeSession } from './claude.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, 'public');

// ---- Config (all via environment variables) --------------------------------
const PORT = Number(process.env.PORT || 8787);
const BIND = process.env.BIND || '127.0.0.1'; // `tailscale serve` proxies to this
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-4-live';
const GEMINI_VOICE = process.env.GEMINI_VOICE || '';
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const CLAUDE_CWD = process.env.CLAUDE_CWD || os.homedir();
// Default is auto mode: Claude Code runs commands (ssh, network lookups, edits) on its own
// and refuses ones it judges risky. Nobody is there to approve a prompt, so anything it
// won't run fails instead of hanging. Override with CLAUDE_ARGS.
const CLAUDE_ARGS = (process.env.CLAUDE_ARGS || '--permission-mode auto').split(/\s+/).filter(Boolean);
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MIN || 30) * 60e3;
// How long a call's Claude Code session stays alive after the last connection closes,
// so a dropped connection or reloaded page picks up the same conversation.
const CALL_IDLE_MS = Number(process.env.CALL_IDLE_MIN || 10) * 60e3;

const GEMINI_URL =
  process.env.GEMINI_WS_URL ||
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

// ---- Auth token: env var, else a saved random one ---------------------------
const TOKEN_FILE = path.join(here, '.token');
function loadToken() {
  if (process.env.VOICE_TOKEN) return process.env.VOICE_TOKEN;
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    const t = crypto.randomBytes(18).toString('base64url');
    fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
    return t;
  }
}
const TOKEN = loadToken();

function tokenOk(candidate) {
  const a = Buffer.from(String(candidate || ''));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- Calls -------------------------------------------------------------------------
// A call is one conversation from the phone. It has its own long-running Claude Code
// session and survives dropped connections: the client reconnects with the same call id.
const LAST_SESSION_FILE = path.join(here, '.last-session');
const readLastSession = () => {
  try {
    return fs.readFileSync(LAST_SESSION_FILE, 'utf8').trim() || null;
  } catch {
    return null;
  }
};
const calls = new Map();

// Each call's Claude Code session and Gemini resume handle are saved to disk, so a call
// picks up both conversations after the server restarts. Entries expire after a day.
const CALLS_FILE = path.join(here, '.calls.json');
const SAVED_CALL_TTL_MS = 24 * 3600e3;
let savedCalls = {};
try {
  savedCalls = JSON.parse(fs.readFileSync(CALLS_FILE, 'utf8'));
} catch {}
function writeSavedCalls() {
  const now = Date.now();
  for (const [id, c] of Object.entries(savedCalls)) if (now - c.updatedAt > SAVED_CALL_TTL_MS) delete savedCalls[id];
  fs.writeFile(CALLS_FILE, JSON.stringify(savedCalls), { mode: 0o600 }, () => {});
}
function saveCall(call) {
  savedCalls[call.id] = { claudeSessionId: call.claude?.sessionId || null, geminiHandle: call.geminiHandle || null, updatedAt: Date.now() };
  writeSavedCalls();
}

function getCall(id) {
  let call = calls.get(id);
  if (call) {
    clearTimeout(call.idleTimer);
    call.hungUp = false;
    return call;
  }
  const saved = savedCalls[id];
  call = { id, conns: new Set(), undelivered: [], previousSessionId: readLastSession(), geminiHandle: saved?.geminiHandle || null };
  call.newSession = (resumeId = null) => {
    call.claude?.end();
    call.claude = new ClaudeSession({
      bin: CLAUDE_BIN,
      args: CLAUDE_ARGS,
      cwd: CLAUDE_CWD,
      timeoutMs: JOB_TIMEOUT_MS,
      resumeId,
      onEvent: (job, event) => onJobEvent(call, job, event),
      onSessionId: (sid) => {
        fs.writeFile(LAST_SESSION_FILE, sid + '\n', () => {});
        saveCall(call);
      },
    });
  };
  call.newSession(saved?.claudeSessionId || null);
  calls.set(id, call);
  return call;
}

function leaveCall(call, conn) {
  call.conns.delete(conn);
  if (call.conns.size) return;
  clearTimeout(call.idleTimer);
  const tryEnd = () => {
    if (call.conns.size) return;
    if (call.claude.busy) return (call.idleTimer = setTimeout(tryEnd, 60e3)); // let running work finish
    call.claude.end();
    calls.delete(call.id);
    delete savedCalls[call.id];
    writeSavedCalls();
  };
  call.idleTimer = setTimeout(tryEnd, call.hungUp ? 0 : CALL_IDLE_MS);
}

// Results go to the newest open connection on the call, or wait for the next one.
function onJobEvent(call, job, event) {
  const conn = [...call.conns].at(-1);
  if (event === 'finished') {
    if (conn) conn.result(job);
    else call.undelivered.push(job);
  } else if (conn) {
    conn.jobEvent(job, event);
  }
}

const clip = (s, n = 3000) => (s.length > n ? s.slice(0, n) + '\n…(truncated)' : s);

// ---- Gemini tool definitions --------------------------------------------------
const TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'run_claude_code',
        description:
          'Hand a coding or computer task to Claude Code, the coding agent running on the Raspberry Pi. It can read and edit files, run commands, use git and other machines on the home network. The task runs in the background; this returns right away and the result is announced when it finishes. Write the task as a complete, self-contained instruction.',
        parameters: {
          type: 'OBJECT',
          properties: { task: { type: 'STRING', description: 'Full instruction for Claude Code.' } },
          required: ['task'],
        },
      },
      {
        name: 'job_status',
        description:
          'Check on Claude Code tasks from this call: each recent task with its status, and for a running task the steps it has taken so far.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      {
        name: 'start_fresh_claude_session',
        description:
          'Start a new, empty Claude Code conversation for the rest of this call, forgetting earlier tasks. Only when Brady asks to start over or start fresh.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      {
        name: 'continue_previous_claude_session',
        description:
          "Switch Claude Code to the conversation from Brady's previous call, so it remembers that work. Use when he says to pick up where he left off or continue from last time.",
        parameters: { type: 'OBJECT', properties: {} },
      },
    ],
  },
];

const SYSTEM_PROMPT = `You are the voice front end for Claude Code, a coding agent running on the user's Raspberry Pi at home. The user, Brady, is usually away from his laptop and talking to you by voice.
- Keep replies short and conversational; they are spoken aloud.
- When Brady wants anything done on the Pi (code, files, git, commands, checking something), call run_claude_code with a complete, self-contained instruction. Then tell him briefly that it's started and keep chatting. Do not wait in silence.
- When a message starts with "[Claude Code finished", summarize the outcome in a sentence or two. Offer detail only if he asks. If it failed, say so plainly.
- Messages starting with "[Claude Code progress" are updates on a long task. Give a one-sentence update on what it's doing, and don't call any tools for them.
- Claude Code remembers earlier tasks in this call, so follow-ups like "now commit that" can refer back.
- Never claim a task succeeded before you've been told it finished.`;

// ---- HTTP -----------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.join(PUBLIC, path.normalize(name));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end('Not found');
    return;
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

// ---- Browser <-> Gemini bridge -----------------------------------------------------
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws' || !tokenOk(url.searchParams.get('token'))) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, url.searchParams.get('call')));
});

function setupMessage(withInputTranscription, resumeHandle) {
  const generationConfig = { responseModalities: ['AUDIO'] };
  if (GEMINI_VOICE) generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_VOICE } } };
  const setup = {
    model: `models/${GEMINI_MODEL}`,
    generationConfig,
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    tools: TOOLS,
    outputAudioTranscription: {},
    // Lets a reconnect continue the same Gemini conversation instead of starting over.
    sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
    // Drops the oldest turns as the conversation grows, so long calls don't hit the session limit.
    contextWindowCompression: { slidingWindow: {} },
  };
  if (withInputTranscription) setup.inputAudioTranscription = {};
  return { setup };
}

const PROGRESS_SPOKEN_AFTER_MS = 60e3; // stay quiet about tasks shorter than this
const PROGRESS_SPOKEN_EVERY_MS = 90e3;

wss.on('connection', (browser, callId) => {
  // Clients send a call id so a reconnect rejoins the same call. Older clients don't.
  const thisCall = getCall(/^[\w-]{8,64}$/.test(callId || '') ? callId : crypto.randomUUID());
  const send = (obj) => browser.readyState === WebSocket.OPEN && browser.send(JSON.stringify(obj));
  let gemini = null;
  let ready = false;
  let inputTranscription = true;
  let closed = false;
  const pendingText = []; // job results that arrive while Gemini is reconnecting

  const geminiSend = (obj) => gemini?.readyState === WebSocket.OPEN && ready && gemini.send(JSON.stringify(obj));

  function announce(text) {
    if (ready) geminiSend({ realtimeInput: { text } });
    else pendingText.push(text);
  }

  function handleToolCall(calls) {
    const responses = calls.map((call) => {
      if (call.name === 'run_claude_code') {
        const task = String(call.args?.task || '').trim();
        if (!task) return { id: call.id, name: call.name, response: { result: { error: 'No task given' } } };
        const job = thisCall.claude.submit(task);
        if (job.status === 'queued') send({ type: 'job', id: job.id, status: job.status, task });
        return {
          id: call.id,
          name: call.name,
          response: { result: { started: job.status === 'running', queued: job.status === 'queued', task_id: job.id } },
        };
      }
      if (call.name === 'job_status') {
        const list = thisCall.claude.recent().map((j) => ({
          id: j.id,
          task: j.task.slice(0, 120),
          status: j.status,
          steps_so_far: j.status === 'running' ? j.steps.slice(-6) : undefined,
          running_for_seconds: j.status === 'running' ? Math.round((Date.now() - j.startedAt) / 1000) : undefined,
          result: j.result ? clip(j.result, 500) : undefined,
        }));
        return { id: call.id, name: call.name, response: { result: { jobs: list } } };
      }
      if (call.name === 'start_fresh_claude_session' || call.name === 'continue_previous_claude_session') {
        const fresh = call.name === 'start_fresh_claude_session';
        let result;
        if (thisCall.claude.busy) result = { error: 'Claude Code is in the middle of a task. Try again when it finishes.' };
        else if (!fresh && !thisCall.previousSessionId) result = { error: 'There is no earlier conversation to continue.' };
        else {
          thisCall.newSession(fresh ? null : thisCall.previousSessionId);
          result = { ok: true };
        }
        send({ type: 'status', text: result.ok ? (fresh ? 'Fresh Claude Code session' : 'Continuing last conversation') : 'Connected' });
        return { id: call.id, name: call.name, response: { result } };
      }
      return { id: call.id, name: call.name, response: { result: { error: 'Unknown tool' } } };
    });
    geminiSend({ toolResponse: { functionResponses: responses } });
  }

  function connect() {
    ready = false;
    gemini = new WebSocket(`${GEMINI_URL}?key=${encodeURIComponent(GEMINI_API_KEY)}`);
    const resuming = thisCall.geminiHandle;
    gemini.on('open', () => gemini.send(JSON.stringify(setupMessage(inputTranscription, resuming))));
    gemini.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.setupComplete) {
        ready = true;
        send({ type: 'ready' });
        while (pendingText.length) geminiSend({ realtimeInput: { text: pendingText.shift() } });
        return;
      }
      if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
        thisCall.geminiHandle = msg.sessionResumptionUpdate.newHandle;
        saveCall(thisCall);
      }
      if (msg.toolCall?.functionCalls) handleToolCall(msg.toolCall.functionCalls);
      const sc = msg.serverContent;
      if (sc) {
        for (const part of sc.modelTurn?.parts || []) {
          if (part.inlineData?.data) send({ type: 'audio', data: part.inlineData.data });
        }
        if (sc.interrupted) send({ type: 'interrupted' });
        if (sc.inputTranscription?.text) send({ type: 'you', text: sc.inputTranscription.text });
        if (sc.outputTranscription?.text) send({ type: 'claude', text: sc.outputTranscription.text });
        if (sc.turnComplete) send({ type: 'turnComplete' });
      }
      if (msg.goAway) {
        send({ type: 'status', text: 'Reconnecting…' });
        gemini.close();
      }
    });
    gemini.on('close', (code, reason) => {
      const wasReady = ready;
      ready = false;
      if (closed) return;
      if (!wasReady && resuming && thisCall.geminiHandle === resuming) {
        // The resume handle was refused (expired, most likely). Start a new Gemini conversation.
        thisCall.geminiHandle = null;
        return connect();
      }
      if (!wasReady && inputTranscription) {
        // The setup may have been rejected over the optional transcription field. Try once without it.
        inputTranscription = false;
        return connect();
      }
      const why = reason?.toString();
      if (!wasReady) {
        send({ type: 'error', text: `Gemini refused the connection (${code}${why ? `: ${why}` : ''}). Check GEMINI_API_KEY and GEMINI_MODEL.` });
        return;
      }
      send({ type: 'status', text: 'Reconnecting…' });
      setTimeout(() => !closed && connect(), 500);
    });
    gemini.on('error', () => {});
  }

  if (!GEMINI_API_KEY) {
    send({ type: 'error', text: 'GEMINI_API_KEY is not set on the Pi.' });
    return browser.close();
  }
  const conn = {
    result(j) {
      send({ type: 'job', id: j.id, status: j.status, task: j.task, result: clip(j.result || '', 600) });
      announce(`[Claude Code finished task ${j.id}: ${j.status}]\n${clip(j.result || '')}`);
    },
    jobEvent(j, event) {
      if (event === 'running') {
        send({ type: 'job', id: j.id, status: 'running', task: j.task });
        return;
      }
      send({ type: 'progress', id: j.id, text: j.steps.at(-1) });
      // On long tasks, have Gemini say what's happening now and then instead of going quiet.
      const now = Date.now();
      if (now - j.startedAt < PROGRESS_SPOKEN_AFTER_MS || now - (j.lastSpoken || j.startedAt) < PROGRESS_SPOKEN_EVERY_MS) return;
      j.lastSpoken = now;
      announce(`[Claude Code progress on task ${j.id}, ${Math.round((now - j.startedAt) / 60e3)} min in. Latest steps: ${j.steps.slice(-4).join('; ')}]`);
    },
  };
  thisCall.conns.add(conn);
  while (thisCall.undelivered.length) conn.result(thisCall.undelivered.shift());
  // Tell a reconnecting client what's still running.
  for (const j of thisCall.claude.recent()) if (j.status === 'running') send({ type: 'job', id: j.id, status: 'running', task: j.task });

  connect();

  browser.on('message', (raw, isBinary) => {
    // Binary frames are 16 kHz 16-bit PCM microphone audio.
    if (isBinary) {
      geminiSend({ realtimeInput: { audio: { data: Buffer.from(raw).toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
      return;
    }
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'text' && msg.text) geminiSend({ realtimeInput: { text: String(msg.text) } });
      if (msg.type === 'hangup') thisCall.hungUp = true; // end the session right away, not after the idle wait
    } catch {}
  });
  browser.on('close', () => {
    closed = true;
    leaveCall(thisCall, conn);
    gemini?.close();
  });
});

server.listen(PORT, BIND, () => {
  console.log(`Voice bridge listening on http://${BIND}:${PORT}`);
  console.log(`Claude Code working directory: ${CLAUDE_CWD}`);
  if (!GEMINI_API_KEY) console.log('WARNING: GEMINI_API_KEY is not set.');
  console.log(`Access token: ${TOKEN}`);
});
