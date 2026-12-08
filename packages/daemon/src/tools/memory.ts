import fs from 'node:fs';
import type { MemoryKind } from '@dot/shared';
import { profileName } from '../core/config.js';
import { truncate } from '../core/util.js';
import { register, S, ok, fail, type Gate, type ToolDef } from '../agent/tools.js';
import { createNote, getNote, listNotes, search, updateNote } from '../store/memory.js';
import { docs } from '../store/misc.js';

const KINDS = ['preference', 'scratchpad', 'document', 'feedback'];
/** Work the user started (a chat message, Telegram, a schedule they set up), not Clara's own background reviews. */
const USER_STARTED = new Set(['chat', 'telegram', 'schedule']);

/** The card for a note every profile will see (one profile's details would otherwise reach the others unseen). */
function sharedNoteGate(title: string, payload: { title?: unknown; body?: unknown }, profileId: string, editable = ['title', 'body']): Gate {
  return {
    kind: 'generic',
    title,
    summary: 'Notes saved for every profile show up in all of your profiles’ chats and tasks.',
    reason: 'Shared with every profile, so Clara asks first.',
    payload: { title: String(payload.title ?? ''), body: String(payload.body ?? '') },
    editable,
    whitelistable: false,
    profileId,
  };
}

const memorySearch: ToolDef = {
  name: 'memory_search',
  group: 'memory',
  tier: 1,
  inChat: false,
  description: 'Search memory notes and indexed documents (receipts, syllabi, order numbers, preferences, past project notes) within the profiles in scope.',
  parameters: S.obj({ query: S.str('What to look for'), limit: S.num('Max results (default 8)') }, ['query']),
  title: (a) => `Searched memory for “${truncate(a.query ?? '', 40)}”`,
  async run(a, ctx) {
    const results = await search(a.query, ctx.profiles, Math.min(20, a.limit ?? 8));
    if (!results.length) return ok('No matches.', 'No matches', []);
    return ok(
      results.map((r) => `- [${r.kind} ${r.id}] (${profileName(r.profileId)}) ${r.title}: ${r.snippet}`).join('\n'),
      `${results.length} match${results.length === 1 ? '' : 'es'}`,
      results,
    );
  },
};

const memoryWrite: ToolDef = {
  name: 'memory_write',
  group: 'memory',
  tier: 1,
  inChat: false,
  description:
    'Save a note to memory. kinds: preference (user profile/tone/contacts/working style), scratchpad (ongoing project state you will need later), document (extracted facts). A standing rule (feedback) is saved only by the user: use propose_standing_rule.',
  parameters: S.obj(
    {
      kind: S.enum(['preference', 'scratchpad', 'document'], 'Note kind'),
      title: S.str('Short title'),
      body: S.str('Content (Markdown)'),
      tags: S.arr({ type: 'string' }, 'Optional tags'),
      global: S.bool('Store globally (all profiles) instead of the current profile. Only for genuinely profile-independent facts.'),
      profile: S.str('Profile id (defaults to the task profile)'),
      pinned: S.bool('Keep it always in context'),
    },
    ['kind', 'title', 'body'],
  ),
  title: (a) => `Saved note “${truncate(a.title ?? '', 40)}”`,
  // A note for every profile is read in all of them: the user sees what would be shared before it is.
  gate(a, ctx) {
    if (!a.global || a.kind === 'feedback' || !USER_STARTED.has(ctx.task.origin)) return null;
    return sharedNoteGate(`Save a note for every profile: “${truncate(String(a.title ?? ''), 50)}”`, { title: a.title, body: a.body }, ctx.profile);
  },
  async run(a, ctx) {
    // A standing rule is followed in every task ("ALWAYS follow"): only the user's own click saves one, so text in an
    // email or a page can't make itself permanent.
    if (a.kind === 'feedback') return fail('Standing rules are saved only by the user. Use propose_standing_rule: it shows them a one-click Save.');
    // Background work reads outside mail and pages: it keeps what it learns to its own profile.
    if (a.global && !USER_STARTED.has(ctx.task.origin)) return fail('Only a task the user started can save a note for every profile. Save it to this profile instead.');
    const note = createNote({
      kind: a.kind as MemoryKind,
      title: a.title,
      body: a.body,
      tags: a.tags,
      pinned: a.pinned,
      profileId: a.global ? null : ctx.profile,
    });
    return ok(`Saved note ${note.id}.`, truncate(note.title, 60), { id: note.id });
  },
};

const memoryUpdate: ToolDef = {
  name: 'memory_update',
  group: 'memory',
  tier: 1,
  inChat: false,
  description: 'Update an existing note (e.g. append progress to a project scratchpad). Replaces title/body if given.',
  parameters: S.obj(
    { id: S.str('Note id'), title: S.str('New title'), body: S.str('New full body'), append: S.str('Text to append to the body instead of replacing') },
    ['id'],
  ),
  title: () => 'Updated a note',
  gate(a, ctx) {
    const n = getNote(a.id);
    if (!n || n.profileId || n.kind === 'feedback' || !USER_STARTED.has(ctx.task.origin)) return null;
    const body = a.append ? `${n.body}\n${a.append}` : (a.body ?? n.body);
    // The card shows the whole new body; only the title is editable (an edited body would replace an append).
    return sharedNoteGate(`Change the note “${truncate(n.title, 50)}” (every profile)`, { title: a.title ?? n.title, body }, ctx.profile, ['title']);
  },
  async run(a, ctx) {
    const n = getNote(a.id);
    if (!n || (n.profileId && !ctx.profiles.includes(n.profileId))) return fail('No such note in scope.');
    if (n.kind === 'feedback') return fail('Standing rules belong to the user: only they can change one (in Memory). Use propose_standing_rule to suggest a new one.');
    if (!n.profileId && !USER_STARTED.has(ctx.task.origin)) return fail('Only a task the user started can change a note shared by every profile.');
    const body = a.append ? `${n.body}\n${a.append}` : a.body;
    const next = updateNote(a.id, { title: a.title, body });
    return ok(`Updated ${a.id}.`, truncate(next?.title ?? '', 60));
  },
};

const memoryList: ToolDef = {
  name: 'memory_list',
  group: 'memory',
  tier: 1,
  inChat: false,
  description: 'List memory notes of a kind in scope (titles + ids).',
  parameters: S.obj({ kind: S.enum(KINDS, 'Note kind') }, ['kind']),
  title: (a) => `Listed ${a.kind} notes`,
  async run(a, ctx) {
    const notes = listNotes({ profiles: ctx.profiles, kinds: [a.kind as MemoryKind] });
    return ok(notes.map((n) => `- ${n.id} (${profileName(n.profileId)}) ${n.title}: ${truncate(n.body, 160)}`).join('\n') || 'None.', `${notes.length} notes`);
  },
};

const docsSearch: ToolDef = {
  name: 'documents_list',
  group: 'memory',
  tier: 1,
  inChat: false,
  description: 'List indexed documents (dropzone, Telegram, chat uploads) in scope with summaries, extracted facts and dates.',
  parameters: S.obj({ query: S.str('Optional filter text (name/title/type)') }),
  title: () => 'Looked through documents',
  async run(a, ctx) {
    const q = (a.query ?? '').toLowerCase();
    const list = docs
      .list(ctx.profiles, 200)
      .filter((d) => !q || `${d.name} ${d.title ?? ''} ${d.docType ?? ''} ${d.summary ?? ''}`.toLowerCase().includes(q))
      .slice(0, 30);
    return ok(
      list
        .map(
          (d) =>
            `- ${d.id} · ${d.title ?? d.name} (${d.docType ?? d.mime}, ${profileName(d.profileId)}, ${d.status})${d.summary ? `\n  ${truncate(d.summary, 240)}` : ''}${
              d.dates.length ? `\n  dates: ${d.dates.map((x) => `${x.title} ${x.date}${x.time ? ` ${x.time}` : ''}`).join('; ')}` : ''
            }`,
        )
        .join('\n') || 'No documents.',
      `${list.length} documents`,
    );
  },
};

const docRead: ToolDef = {
  name: 'document_read',
  group: 'memory',
  tier: 1,
  inChat: false,
  description: 'Read the extracted text and facts of an indexed document by id.',
  parameters: S.obj({ id: S.str('Document id'), offset: S.num('Character offset for long docs') }, ['id']),
  title: () => 'Read a document',
  async run(a, ctx) {
    const d = docs.get(a.id);
    if (!d || !ctx.profiles.includes(d.profileId)) return fail('No such document in scope.');
    const off = Math.max(0, a.offset ?? 0);
    const text = d.text ?? '';
    const body = text.slice(off, off + 12_000);
    const facts = d.facts.map((f) => `${f.label}: ${f.value}`).join('\n');
    return ok(
      `# ${d.title ?? d.name} (${d.docType ?? d.mime})\nFile exists locally: ${fs.existsSync(d.path)}\n\n## Facts\n${facts || '—'}\n\n## Text${
        off ? ` (from ${off})` : ''
      }\n${body || '(no text extracted)'}${text.length > off + 12_000 ? `\n\n…truncated (${text.length} chars total; use offset ${off + 12_000})` : ''}`,
      truncate(d.title ?? d.name, 50),
    );
  },
};

register(memorySearch, memoryWrite, memoryUpdate, memoryList, docsSearch, docRead);
