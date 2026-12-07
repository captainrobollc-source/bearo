// Telegram approval cards for sample approvals (fake token, no network): each shows the account, the action and its
// payload, fits in one Telegram message, leaves out screenshots, and escapes what a page or an email put in it.
// Usage: node test/suites/telegram-cards.test.mjs <dist>
import path from 'node:path';
import { pathToFileURL } from 'node:url';
process.env.TELEGRAM_BOT_TOKEN = '000:fake';
process.env.TELEGRAM_ALLOWED_CHAT_ID = '1';
globalThis.fetch = async () => new Response('{"ok":true,"result":{}}');
const { telegram } = await import(pathToFileURL(path.join(process.argv[2], 'telegram/bot.js')).href);

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const TELEGRAM_MAX = 4096;

const base = { id: 'apr_1', taskId: 't1', profileId: 'personal', status: 'pending', editable: [], createdAt: Date.now() };
const quiz = { ...base, kind: 'browser_action', tool: 'browser_click', title: 'Click “Take the Quiz” on canvas.school.example.edu', reason: 'Submits a form or sends something on your behalf.', payload: { url: 'https://canvas.school.example.edu/courses/123/quizzes/456', action: 'click', target: 'button “Take the Quiz”', reason: 'Submits a form or sends something on your behalf.', screenshot: 'x'.repeat(5000) } };
const email = { ...base, kind: 'email', tool: 'email_send', title: 'Send “Re: invoice”', reason: 'Sends an email.', payload: { from: 'me@example.com', to: ['a@b.com'], subject: 'Re: invoice', body: 'Hello,\n\n' + 'This is a long paragraph about the invoice. '.repeat(60) } };
const huge = { ...email, id: 'apr_2', title: 'Send “Q3 <numbers> & notes”', payload: { ...email.payload, subject: 'Q3 <numbers> & notes', body: 'Start of the email.\n\n' + 'Line of the quarterly report with <b>markup</b> & figures. '.repeat(400) } };

// What is sent: the whole card when it fits, else a preview that is approved in the app (Telegram offers only Reject).
const sent = (card) => telegram.approvalText(card, !telegram.appOnly(card));
for (const [name, card] of [['quiz click', quiz], ['email', email], ['very long email', huge]]) {
  const t = sent(card);
  ok(t.length <= TELEGRAM_MAX, `${name}: fits in one Telegram message`, `${t.length} chars`);
  ok(/Approval needed/.test(t) && /Personal/.test(t), `${name}: says it needs approval, and for which profile`, t.slice(0, 80));
  ok(!/x{50}/.test(t), `${name}: no screenshot data in the text`);
}
const q = sent(quiz);
ok(/Take the Quiz/.test(q) && /quizzes\/456/.test(q) && /click/.test(q), 'the click card names the button, the page and the action', q.replace(/\n/g, ' / ').slice(0, 300));
ok(!telegram.appOnly(quiz) && !telegram.appOnly(email), 'cards that fit are shown whole, with Approve');
const e = sent(email);
ok(/a@b\.com/.test(e) && /Re: invoice/.test(e) && /long paragraph/.test(e), 'the email card shows who it goes to, the subject and the body');
const h = sent(huge);
ok(telegram.appOnly(huge) && /Open the app to review and approve/.test(h), 'a card too long for Telegram is approved in the app, and says so', h.slice(-120).replace(/\n/g, ' / '));
ok(/Start of the email/.test(h), 'a very long email still shows how it starts', h.slice(0, 200).replace(/\n/g, ' / '));
ok(!/<numbers>|<b>markup<\/b>/.test(h) && /&lt;numbers&gt;/.test(h) && /&amp;/.test(h), 'text from the email is escaped, not read as Telegram markup', (h.match(/Q3[^\n]*/) ?? [''])[0]);

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
