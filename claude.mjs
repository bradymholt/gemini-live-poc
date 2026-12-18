// One long-running Claude Code process per call. Tasks are sent to it one at a time as
// messages in the same conversation, so it keeps context and skips start-up between tasks.
import { spawn } from 'node:child_process';
import path from 'node:path';

let jobCounter = 0; // shared by all calls so task numbers never repeat

const short = (s, n = 80) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/** A one-line, speakable description of a Claude Code tool call. */
function describe(name, input = {}) {
  const file = (p) => (p ? path.basename(String(p)) : 'a file');
  switch (name) {
    case 'Bash':
      return input.description ? short(input.description) : `Running ${short(input.command, 60)}`;
    case 'Read':
      return `Reading ${file(input.file_path)}`;
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `Editing ${file(input.file_path || input.notebook_path)}`;
    case 'Write':
      return `Writing ${file(input.file_path)}`;
    case 'Grep':
      return `Searching for ${short(input.pattern, 50)}`;
    case 'Glob':
      return `Looking for files matching ${short(input.pattern, 50)}`;
    case 'WebFetch':
      return `Reading ${short(input.url, 60)}`;
    case 'WebSearch':
      return `Searching the web for ${short(input.query, 50)}`;
    case 'Agent':
    case 'Task':
      return `Starting a helper: ${short(input.description, 60)}`;
    case 'TodoWrite':
      return 'Updating its plan';
    default:
      return `Using ${name}`;
  }
}

export class ClaudeSession {
  /**
   * @param {object} o
   * @param {(job: object, event: 'running'|'progress'|'finished') => void} o.onEvent
   * @param {(sessionId: string) => void} [o.onSessionId]
   */
  constructor({ bin, args, cwd, timeoutMs, resumeId = null, onEvent, onSessionId }) {
    Object.assign(this, { bin, args, cwd, timeoutMs, onEvent, onSessionId });
    this.sessionId = resumeId;
    this.jobs = new Map();
    this.queue = [];
    this.current = null;
    this.proc = null;
    this.ended = false;
  }

  get busy() {
    return !!this.current || this.queue.length > 0;
  }

  submit(task) {
    const job = { id: ++jobCounter, task, status: 'queued', steps: [], startedAt: null };
    this.jobs.set(job.id, job);
    this.queue.push(job);
    this.pump();
    return job;
  }

  recent(n = 5) {
    return [...this.jobs.values()].slice(-n);
  }

  pump() {
    if (this.ended || this.current || !this.queue.length) return;
    if (!this.proc) this.spawn();
    const job = (this.current = this.queue.shift());
    job.status = 'running';
    job.startedAt = Date.now();
    job.timer = setTimeout(() => {
      job.timedOut = true;
      this.proc?.kill('SIGTERM');
    }, this.timeoutMs);
    this.proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: job.task } }) + '\n');
    this.onEvent(job, 'running');
  }

  spawn() {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...this.args];
    if (this.sessionId) args.push('--resume', this.sessionId);
    const proc = spawn(this.bin, args, { cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    let buf = '';
    let stderr = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          this.handle(JSON.parse(line));
        } catch {}
      }
    });
    proc.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    proc.stdin.on('error', () => {});
    proc.on('error', (e) => (stderr += `\n${e.message}`));
    proc.on('close', (code) => {
      if (this.proc === proc) this.proc = null;
      const job = this.current;
      if (job) {
        const why = job.timedOut
          ? `Stopped after ${Math.round(this.timeoutMs / 60000)} minutes without finishing.`
          : `Claude Code stopped unexpectedly (exit ${code}). ${stderr.trim().slice(-800)}`;
        this.finish(job, false, why);
      }
    });
  }

  handle(m) {
    if (m.session_id && m.session_id !== this.sessionId) {
      this.sessionId = m.session_id;
      this.onSessionId?.(m.session_id);
    }
    const job = this.current;
    if (!job) return;
    if (m.type === 'assistant') {
      for (const c of m.message?.content || []) {
        if (c.type !== 'tool_use') continue;
        job.steps.push(describe(c.name, c.input));
        if (job.steps.length > 50) job.steps.shift();
        this.onEvent(job, 'progress');
      }
    } else if (m.type === 'result') {
      this.finish(job, m.subtype === 'success' && !m.is_error, String(m.result ?? '').trim() || '(no output)');
    }
  }

  finish(job, ok, text) {
    clearTimeout(job.timer);
    job.status = ok ? 'done' : 'failed';
    job.result = text;
    this.current = null;
    try {
      this.onEvent(job, 'finished');
    } catch {}
    this.pump();
  }

  /** Ends the process. Queued tasks are dropped; a running one is reported as failed. */
  end() {
    this.ended = true;
    this.queue.length = 0;
    const proc = this.proc;
    if (!proc) return;
    if (this.current) proc.kill('SIGTERM');
    else proc.stdin.end();
    setTimeout(() => proc.exitCode === null && proc.kill('SIGKILL'), 10000).unref();
  }
}
