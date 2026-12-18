import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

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

// ---- Claude Code jobs --------------------------------------------------------
let claudeSessionId = null; // keeps one running conversation with Claude Code
let jobCounter = 0;
const jobs = new Map();
let running = false;
const queue = [];

function runClaude(task) {
  return new Promise((resolve) => {
    const args = ['-p', task, '--output-format', 'json', ...CLAUDE_ARGS];
    if (claudeSessionId) args.push('--resume', claudeSessionId);
    const child = spawn(CLAUDE_BIN, args, { cwd: CLAUDE_CWD, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), JOB_TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, text: `Couldn't start Claude Code: ${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        const data = JSON.parse(out);
        if (data.session_id) claudeSessionId = data.session_id;
        resolve({ ok: !data.is_error, text: String(data.result ?? '').trim() || '(no output)' });
      } catch {
        resolve({ ok: false, text: (err || out || `Claude Code exited with code ${code}`).trim().slice(-1500) });
      }
    });
  });
}

// Jobs run one at a time so they never edit the same files concurrently.
function submitJob(task, onDone) {
  const id = ++jobCounter;
  const job = { id, task, status: 'queued', startedAt: Date.now() };
  jobs.set(id, job);
  queue.push({ job, onDone });
  pump();
  return job;
}

async function pump() {
  if (running) return;
  const next = queue.shift();
  if (!next) return;
  running = true;
  next.job.status = 'running';
  const result = await runClaude(next.job.task);
  next.job.status = result.ok ? 'done' : 'failed';
  next.job.result = result.text;
  running = false;
  try {
    next.onDone(next.job);
  } catch {}
  pump();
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
        description: 'Check on Claude Code tasks that were started earlier. Returns each recent task with its status.',
        parameters: { type: 'OBJECT', properties: {} },
      },
    ],
  },
];

const SYSTEM_PROMPT = `You are the voice front end for Claude Code, a coding agent running on the user's Raspberry Pi at home. The user, Brady, is usually away from his laptop and talking to you by voice.
- Keep replies short and conversational; they are spoken aloud.
- When Brady wants anything done on the Pi (code, files, git, commands, checking something), call run_claude_code with a complete, self-contained instruction. Then tell him briefly that it's started and keep chatting. Do not wait in silence.
- When a message starts with "[Claude Code finished", summarize the outcome in a sentence or two. Offer detail only if he asks. If it failed, say so plainly.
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
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});

function setupMessage(withInputTranscription) {
  const generationConfig = { responseModalities: ['AUDIO'] };
  if (GEMINI_VOICE) generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_VOICE } } };
  const setup = {
    model: `models/${GEMINI_MODEL}`,
    generationConfig,
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    tools: TOOLS,
    outputAudioTranscription: {},
  };
  if (withInputTranscription) setup.inputAudioTranscription = {};
  return { setup };
}

// Open connections, newest last. A task's result goes to the connection that started it,
// or to the newest open one if that dropped (phone changed networks, page reloaded).
// With nobody connected, results wait here for the next connection.
const conns = new Set();
const undelivered = [];
function deliverResult(origin, j) {
  const target = conns.has(origin) ? origin : [...conns].at(-1);
  if (target) target.result(j);
  else undelivered.push(j);
}

wss.on('connection', (browser) => {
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
        const job = submitJob(task, (j) => {
          deliverResult(conn, j);
        });
        send({ type: 'job', id: job.id, status: job.status, task });
        return { id: call.id, name: call.name, response: { result: { started: true, task_id: job.id } } };
      }
      if (call.name === 'job_status') {
        const list = [...jobs.values()].slice(-5).map((j) => ({
          id: j.id,
          task: j.task.slice(0, 120),
          status: j.status,
          result: j.result ? clip(j.result, 500) : undefined,
        }));
        return { id: call.id, name: call.name, response: { result: { jobs: list } } };
      }
      return { id: call.id, name: call.name, response: { result: { error: 'Unknown tool' } } };
    });
    geminiSend({ toolResponse: { functionResponses: responses } });
  }

  function connect() {
    ready = false;
    gemini = new WebSocket(`${GEMINI_URL}?key=${encodeURIComponent(GEMINI_API_KEY)}`);
    gemini.on('open', () => gemini.send(JSON.stringify(setupMessage(inputTranscription))));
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
  };
  conns.add(conn);
  while (undelivered.length) conn.result(undelivered.shift());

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
    } catch {}
  });
  browser.on('close', () => {
    closed = true;
    conns.delete(conn);
    gemini?.close();
  });
});

server.listen(PORT, BIND, () => {
  console.log(`Voice bridge listening on http://${BIND}:${PORT}`);
  console.log(`Claude Code working directory: ${CLAUDE_CWD}`);
  if (!GEMINI_API_KEY) console.log('WARNING: GEMINI_API_KEY is not set.');
  console.log(`Access token: ${TOKEN}`);
});
