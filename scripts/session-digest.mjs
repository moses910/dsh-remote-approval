/**
 * Read the DSH session logs for this workspace and print one JSON line per
 * session: header, duration, message/tool counts, and quoted first/last user
 * prompts. Read-only; operates on the zstd JSONL logs under ~/.dsh/sessions.
 *
 * Usage: node scripts/session-digest.mjs [sessionsRoot]
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';

/**
 * DSH encodes a workspace path into one sessions directory name: strip the drive
 * colon, turn separators into '-', encode spaces as '~0020', wrap in '--…--'.
 * @param {string} cwd
 * @returns {string}
 */
export function sessionRootFor(cwd) {
  const encoded = cwd.replace(/[:\\/]/g, (ch) => (ch === ':' ? '' : '-')).replace(/ /g, '~0020');
  return join(homedir(), '.dsh', 'sessions', `--${encoded}--`);
}

const root = process.argv[2] ?? sessionRootFor(process.cwd());
if (!existsSync(root)) {
  console.error(`No DSH session store at ${root}. Pass the sessions directory as an argument.`);
  process.exit(1);
}

/** @param {unknown} value */
function text(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const block = /** @type {{ text?: unknown, content?: unknown }} */ (value);
  if (typeof block.text === 'string') return block.text;
  if (Array.isArray(block.content)) return block.content.map(text).join(' ');
  return '';
}

/** @param {string} value */
function squash(value) {
  return value.replace(/\s+/g, ' ').trim();
}

const rows = [];
for (const dir of readdirSync(root)) {
  const dirPath = join(root, dir);
  let files = [];
  try {
    files = readdirSync(dirPath).filter((file) => file.endsWith('.zstd'));
  } catch {
    continue;
  }
  for (const file of files) {
    const raw = zstdDecompressSync(readFileSync(join(dirPath, file))).toString('utf8');
    const events = raw.split(/\r?\n/).filter(Boolean).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    }).filter(Boolean);
    if (events.length === 0) continue;
    const header = events[0];
    const types = {};
    for (const event of events) types[event.type] = (types[event.type] ?? 0) + 1;

    const users = events.filter((event) => event.type === 'user/message');
    const assistants = events.filter((event) => event.type === 'assistant/message');
    const tools = events.filter((event) => event.type === 'tool/call');
    const toolNames = {};
    for (const tool of tools) {
      const name = tool.data?.name ?? '?';
      toolNames[name] = (toolNames[name] ?? 0) + 1;
    }
    const firstUser = users[0]?.data?.content?.map(text).join(' ') ?? '';
    const lastUser = users.at(-1)?.data?.content?.map(text).join(' ') ?? '';
    const lastAssistant = assistants.at(-1)?.data?.content?.map(text).join(' ') ?? '';
    const timeOf = (event) => event.time ?? event.data?.time ?? 0;
    const start = header.createdAt ?? 0;
    const end = events.length > 0 ? Math.max(...events.map(timeOf)) : start;

    rows.push({
      dir,
      file,
      id: header.id,
      createdAt: new Date(start).toISOString(),
      endedAt: new Date(end).toISOString(),
      minutes: Math.round((end - start) / 60000),
      cwd: header.cwd,
      parentSession: header.parentSession ?? null,
      origin: header.origin ?? null,
      delegationDepth: header.delegationDepth ?? 0,
      preset: header.agentPreset ?? null,
      events: events.length,
      types,
      users: users.length,
      assistants: assistants.length,
      toolCalls: tools.length,
      tools: toolNames,
      firstUser: squash(firstUser).slice(0, 400),
      lastUser: squash(lastUser).slice(0, 400),
      lastAssistant: squash(lastAssistant).slice(0, 400),
    });
  }
}

rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
for (const row of rows) console.log(JSON.stringify(row));
