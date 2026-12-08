import { register, S, ok, type ToolContext, type ToolDef } from '../agent/tools.js';
import { findAccountByName, profileName } from '../core/config.js';
import { truncate } from '../core/util.js';
import { kindLabel, type DriveAccount } from '../connectors/drive.js';
import { connectors } from '../connectors/registry.js';
import { mdToHtml } from '../docs/markdown.js';

export function pickDrive(account: string | undefined, ctx: ToolContext): DriveAccount {
  const list = connectors.driveFor(ctx.profiles);
  if (account) {
    const a = findAccountByName(list, account);
    if (!a) throw new Error(`No Google Drive account "${account}" in scope. Available: ${list.map((x) => x.cfg.id).join(', ') || 'none'}`);
    return a;
  }
  const a = list.find((x) => x.cfg.profileId === ctx.profile) ?? list[0];
  if (!a) throw new Error(`No Google Drive connected for ${ctx.profiles.map(profileName).join(', ')}.`);
  return a;
}

const accountArg = S.str('Drive account id (optional; defaults to the task profile’s Drive)');
const PAGE = 40_000;

const driveSearch: ToolDef = {
  name: 'drive_search',
  group: 'drive',
  tier: 1,
  inChat: true,
  description: 'Search Google Drive by name and content (or list recent files when no query). Returns ids for drive_read.',
  parameters: S.obj({
    account: accountArg,
    query: S.str('Words to find in file names or contents'),
    type: S.enum(['doc', 'sheet', 'slides', 'pdf', 'folder'], 'Only this kind of file'),
    folder_id: S.str('Only inside this folder'),
    limit: S.num('Max results, 1–50 (default 20)'),
  }),
  available: (p) => connectors.driveFor(p).length > 0,
  title: (a) => (a.query ? `Searched Drive for “${truncate(a.query, 30)}”` : 'Checked Drive'),
  async run(a, ctx) {
    const d = pickDrive(a.account, ctx);
    try {
      const files = await d.search({ query: a.query, type: a.type, folderId: a.folder_id, limit: a.limit });
      connectors.markSynced(d.cfg.id);
      return ok(
        files.map((f) => `- id=${f.id} · ${f.name} · ${kindLabel(f.mimeType)} · modified ${f.modifiedTime.slice(0, 10)}${f.owner ? ` · ${f.owner}` : ''}${f.webViewLink ? ` · ${f.webViewLink}` : ''}`).join('\n') ||
          'No matching files.',
        `${files.length} file${files.length === 1 ? '' : 's'}`,
        files.map((f) => ({ id: f.id, name: f.name, link: f.webViewLink })),
      );
    } catch (e) {
      connectors.markError(d.cfg.id, e);
      throw e;
    }
  },
};

const driveRead: ToolDef = {
  name: 'drive_read',
  group: 'drive',
  tier: 1,
  inChat: 'foreground',
  description: 'Read a Drive file as text (Google Docs/Slides as text, Sheets as CSV of the first tab — use sheets_read for other tabs, cell addresses or formulas —, PDFs, Word, Excel and PowerPoint files parsed; folders list their contents).',
  parameters: S.obj({ account: accountArg, id: S.str('File id from drive_search'), offset: S.num('Character offset for long files') }, ['id']),
  available: (p) => connectors.driveFor(p).length > 0,
  title: () => 'Read a Drive file',
  async run(a, ctx) {
    const d = pickDrive(a.account, ctx);
    const { file, text } = await d.readText(a.id);
    const off = Number.isFinite(a.offset) ? Math.max(0, Math.floor(a.offset)) : 0;
    const body = text.slice(off);
    // Pages abut exactly (slice, not truncate, which drops a character for its "…").
    const page =
      off > 0 && off >= text.length
        ? `[Offset ${off} is past the end — the file has ${text.length} characters.]`
        : `${body.slice(0, PAGE)}${body.length > PAGE ? `\n\n[…${body.length - PAGE} more characters — call again with offset ${off + PAGE}]` : ''}`;
    return ok(
      `# ${file.name} (${kindLabel(file.mimeType)}, modified ${file.modifiedTime.slice(0, 10)})\n${file.webViewLink ?? ''}\n\n${page}`,
      truncate(file.name, 60),
      { id: file.id, name: file.name, link: file.webViewLink },
    );
  },
};

const driveCreateDoc: ToolDef = {
  name: 'drive_create_doc',
  group: 'drive',
  tier: 1,
  inChat: true,
  description:
    'Save a NEW Google Doc in the "Clara drafts" folder of the user’s Drive (private; never shared, never overwrites anything). Content is Markdown. Use for drafts the user should review.',
  parameters: S.obj({ account: accountArg, title: S.str('Document title'), markdown: S.str('Content (Markdown: headings, lists, bold, links, tables)') }, ['title', 'markdown']),
  available: (p) => connectors.driveFor(p).length > 0,
  title: (a) => `Saved “${truncate(a.title ?? '', 40)}” to Drive`,
  async run(a, ctx) {
    const d = pickDrive(a.account, ctx);
    const f = await d.createDoc(a.title, mdToHtml(a.markdown, a.title));
    return ok(`Created Google Doc “${f.name}” in Clara drafts: ${f.webViewLink ?? f.id}`, 'Saved to Drive', { id: f.id, link: f.webViewLink });
  },
};

register(driveSearch, driveRead, driveCreateDoc);
