// An action that needed the user's say-so tells the agent how it was cleared (approved on a card, where, with what
// edits and note; or by a rule, the chat's Auto-approve or an approved plan), so the agent never tells the user an
// approved action skipped the card. A stubbed model drives the real runner.
// Usage: node test/suites/cleared.test.mjs <daemon dist dir>   (run with a throwaway DOT_DATA_DIR)
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
await imp('tools/control.js');
const { register } = await imp('agent/tools.js');
const { runner } = await imp('agent/runner.js');
const { createTask, getTask } = await imp('store/tasks.js');
const { pendingApprovals } = await imp('store/approvals.js');
const { chats } = await imp('store/chats.js');
const { rules } = await imp('store/misc.js');
const { llm } = await imp('llm/router.js');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};

const sent = [];
register({
  name: 'zz_send',
  group: 'test',
  tier: 3,
  description: 'Send a message',
  parameters: { type: 'object', properties: { to: { type: 'string' }, body: { type: 'string' } }, required: ['to', 'body'] },
  title: (a) => `Send a message to ${a.to}`,
  gate: async (a, ctx) => ({ kind: 'generic', title: `Send a message to ${a.to}`, summary: String(a.body), reason: 'It sends a message.', payload: { to: a.to, body: a.body }, editable: ['body'], whitelistable: true, profileId: ctx.profile }),
  run: async (a) => {
    sent.push(a);
    return { content: `Sent to ${a.to}: “${a.body}”` };
  },
});

const reply = (text, toolCalls = []) => ({ text, toolCalls, stopReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { input: 0, output: 0 }, provider: 'openai', model: 'stub' });
let n = 0;
llm.configured = () => true;
llm.chat = async (p) => {
  if (!p.tools?.length) return reply('ok');
  const tool = [...p.messages].reverse().find((m) => m.role === 'tool');
  if (!tool) return reply('Sending it now.', [{ id: `call_${++n}`, name: 'zz_send', args: { to: 'Sam', body: 'See you at 6' } }]);
  return reply('Done.');
};

async function turn(mode, setup) {
  const chat = chats.create('approved test', mode);
  const t = createTask({ title: 'tell Sam', goal: 'tell Sam see you at 6', profileIds: ['personal'], origin: 'chat', foreground: true, replyChannel: 'app', chatId: chat.id, state: { messages: [{ role: 'user', content: 'tell Sam see you at 6' }] } });
  await runner.run(t.id);
  await setup?.(t);
  const done = getTask(t.id);
  return { task: done, result: done.state.messages.find((m) => m.role === 'tool' && m.name === 'zz_send')?.content ?? '' };
}

{
  // Approved on Telegram after editing the message, with a note.
  const r = await turn('normal', async (t) => {
    ok(getTask(t.id).status === 'waiting_approval', 'the send waits for approval', getTask(t.id).status);
    const a = pendingApprovals().find((x) => x.taskId === t.id);
    runner.decideApproval(a.id, 'approve', 'telegram', { body: 'See you at 7' }, 'running late');
    await runner.run(t.id);
  });
  ok(sent.at(-1)?.body === 'See you at 7', 'it ran with the edited message', JSON.stringify(sent.at(-1)));
  ok(r.result.startsWith('(You asked, and the user approved this on Telegram, after changing body (it ran with their version). Their note: “running late”.)\n\nSent to Sam: “See you at 7”'), 'the result says it was approved on Telegram, edited, with the note', r.result.replace(/\n/g, ' | '));
}
{
  // Approved in the app as it was.
  const r = await turn('normal', async (t) => {
    const a = pendingApprovals().find((x) => x.taskId === t.id);
    runner.decideApproval(a.id, 'approve', 'app', { to: 'Sam', body: 'See you at 6' });
    await runner.run(t.id);
  });
  ok(r.result.startsWith('(You asked, and the user approved this in the app.)\n\nSent to Sam'), 'an unedited approval in the app says so', r.result.replace(/\n/g, ' | '));
}
{
  // A chat set to Auto-approve: no card, and the result says why.
  const r = await turn('auto');
  ok(r.task.status === 'done' && r.result.startsWith('(Auto-approved without a card: the user set this chat to Auto-approve.)'), 'an Auto-approve chat says no card was shown', r.result.replace(/\n/g, ' | '));
}
{
  // A rule that covers it.
  const rule = rules.create({ name: 'Messages to Sam', description: 'x', enabled: true, tools: ['zz_send'], conditions: [{ field: 'to', op: 'equals', value: 'Sam' }], profileId: null });
  const r = await turn('normal');
  ok(r.result.startsWith('(Pre-approved by the user\'s rule “Messages to Sam”, so no approval card was shown.)'), 'a rule says which rule cleared it', r.result.replace(/\n/g, ' | '));
  rules.remove?.(rule.id) ?? rules.delete?.(rule.id);
}
{
  // An ordinary action that needs no approval gets no line.
  register({ name: 'zz_read', group: 'test', tier: 1, description: 'Read', parameters: { type: 'object', properties: {} }, title: () => 'read', run: async () => ({ content: 'Read it.' }) });
  const chat = chats.create('plain', 'normal');
  llm.chat = async (p) => ([...p.messages].some((m) => m.role === 'tool') ? reply('Done.') : reply('', [{ id: `call_${++n}`, name: 'zz_read', args: {} }]));
  const t = createTask({ title: 'read', goal: 'read', profileIds: ['personal'], origin: 'chat', foreground: true, replyChannel: 'app', chatId: chat.id, state: { messages: [{ role: 'user', content: 'read' }] } });
  await runner.run(t.id);
  const res = getTask(t.id).state.messages.find((m) => m.role === 'tool')?.content;
  ok(res === 'Read it.', 'a tool that needs no approval gets no line', res);
}

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
