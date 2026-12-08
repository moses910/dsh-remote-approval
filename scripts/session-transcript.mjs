/**
 * Render one DSH session (zstd JSONL) as a readable Markdown transcript.
 * Read-only. User prompts and assistant replies are kept; tool calls are kept
 * only where they carry the story (files written, commands, subagents,
 * questions, plugin operations), and tool results only when they failed.
 *
 * Usage: node scripts/session-transcript.mjs <sessionDirOrId> [--users-only] [--out file]
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';

/** DSH encodes a workspace path into one sessions directory name. */
function sessionRootFor(cwd) {
  const encoded = cwd.replace(/[:\\/]/g, (ch) => (ch === ':' ? '' : '-')).replace(/ /g, '~0020');
  return join(homedir(), '.dsh', 'sessions', `--${encoded}--`);
}

const ROOT = process.env.DSH_SESSIONS_ROOT ?? sessionRootFor(process.cwd());
if (!existsSync(ROOT)) {
  console.error(`No DSH session store at ${ROOT}. Pass DSH_SESSIONS_ROOT to override.`);
  process.exit(1);
}
const arg = process.argv[2];
if (!arg) {
  console.error('usage: session-transcript.mjs <sessionDirOrId> [--users-only]');
  process.exit(1);
}
const usersOnly = process.argv.includes('--users-only');
const outIndex = process.argv.indexOf('--out');
const out = outIndex === -1 ? null : process.argv[outIndex + 1];

/** Resolve a directory name, a bare session id, or a prefix. */
function resolveDir(value) {
  if (existsSync(value) && statSync(value).isDirectory()) return value;
  const candidates = readdirSync(ROOT).filter((name) => name === value || name.includes(value));
  if (candidates.length !== 1) throw new Error(`cannot resolve session ${value}: ${candidates.join(', ') || 'none'}`);
  return join(ROOT, candidates[0]);
}

/** @param {unknown} block */
function blockText(block) {
  if (typeof block === 'string') return block;
  if (!block || typeof block !== 'object') return '';
  const value = /** @type {{ type?: string, text?: string }} */ (block);
  if (value.type === 'text' && typeof value.text === 'string') return value.text;
  return '';
}

/** @param {unknown[]} content */
function contentText(content) {
  return (content ?? []).map(blockText).filter(Boolean).join('\n');
}

const dir = resolveDir(arg);
const file = join(dir, readdirSync(dir).find((name) => name.endsWith('.zstd')) ?? 'session.v4.jsonl.zstd');
const events = zstdDecompressSync(readFileSync(file)).toString('utf8').split(/\r?\n/).filter(Boolean)
  .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);

const lines = [];
const clock = (time) => new Date(time).toISOString().replace('T', ' ').slice(0, 19);
const squash = (value) => String(value ?? '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();

function short(value, max = 160) {
  const flat = squash(value).replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

for (const event of events) {
  const time = clock(event.time ?? event.data?.time ?? event.createdAt);
  if (event.type === 'session') {
    lines.push(`# Session ${event.id}\n`, `- createdAt: ${clock(event.createdAt)}`);
    if (event.parentSession) lines.push(`- parent: ${event.parentSession}`);
    if (event.origin) lines.push(`- origin: ${event.origin}`);
    lines.push('');
    continue;
  }
  if (event.type === 'session/title' || event.type === 'session/title/update') {
    lines.push(`> title: ${squash(event.data?.title ?? '')}`, '');
    continue;
  }
  if (event.type === 'user/message') {
    const text = squash(contentText(event.data?.content));
    if (!text) continue;
    // Only a human prompt; runtime context, skill catalogs and subagent notices
    // are conversation plumbing, not the owner's words.
    if (event.data?.source?.kind !== 'user') continue;
    lines.push(`## user · ${time}\n\n${text}\n`);
    continue;
  }
  if (event.type === 'assistant/message') {
    if (usersOnly) continue;
    const text = squash(contentText(event.data?.message?.content ?? event.data?.content));
    if (text) lines.push(`### assistant · ${time}\n\n${text.length > 1600 ? `${text.slice(0, 1600)}…` : text}\n`);
    continue;
  }
  if (event.type === 'tool/call' && !usersOnly) {
    const name = event.data?.name ?? '?';
    const args = event.data?.arguments ?? event.data?.args ?? '';
    let summary = '';
    try {
      const parsed = typeof args === 'string' ? JSON.parse(args) : args;
      if (name === 'write' || name === 'edit') summary = parsed.file_path ?? parsed.path ?? '';
      else if (name === 'pwsh') summary = short(parsed.command ?? parsed.description ?? '', 140);
      else if (name === 'subagent' || name === 'subagent_fork') summary = short(parsed.description ?? '', 100);
      else if (name === 'ask_user_question') summary = short(JSON.stringify(parsed.questions ?? parsed), 300);
      else if (name === 'present') summary = (parsed.files ?? []).map((f) => f.path ?? f).join(', ');
      else if (name === 'plugin_manager') summary = `${parsed.action ?? ''} ${parsed.target ?? ''}`.trim();
      else if (name === 'job_kill') summary = parsed.job_id ?? '';
      else summary = '';
    } catch {
      summary = short(String(args), 100);
    }
    if (summary) lines.push(`- \`${name}\` ${summary}`);
    continue;
  }
  if (event.type === 'tool/result' && !usersOnly && event.data?.isError) {
    lines.push(`- **tool error**: ${short(contentText(event.data?.content) || event.data?.error || '', 300)}`);
    continue;
  }
  if (event.type === 'approval/request' && !usersOnly) {
    lines.push(`- approval requested: ${short(event.data?.toolName ?? '', 60)} — ${short(event.data?.reason ?? '', 160)}`);
    continue;
  }
  if (event.type === 'user-questions/request' && !usersOnly) {
    lines.push(`- question: ${short(JSON.stringify(event.data?.questions ?? ''), 300)}`);
    continue;
  }
  if (event.type === 'tool/outcome' && !usersOnly && event.data?.approval) {
    lines.push(`- approval outcome: ${event.data.approval}`);
  }
}

const rendered = `${lines.join('\n').replace(/\n{4,}/g, '\n\n\n')}\n`;
if (out) writeFileSync(out, rendered, 'utf8');
else process.stdout.write(rendered);
