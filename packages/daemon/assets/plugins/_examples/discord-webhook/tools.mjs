// Post to a Discord channel through a webhook. The webhook URL is a secret: anyone with it can post there.

async function webhookUrl(bearo) {
  const url = await bearo.secret('WEBHOOK_URL');
  if (!url) throw new Error('Add the Discord webhook URL in Bearo → Plugins first.');
  if (!/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(url.trim())) {
    throw new Error("That doesn't look like a Discord webhook URL. It should start with https://discord.com/api/webhooks/.");
  }
  return url.trim();
}

export async function post_message(args, bearo) {
  const message = String(args.message ?? '').trim();
  if (!message) throw new Error('The message is empty.');
  if (message.length > 2000) throw new Error(`Discord allows 2000 characters; this message has ${message.length}. Shorten it.`);
  const res = await fetch(await webhookUrl(bearo), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // allowed_mentions: never ping @everyone or roles by accident.
    body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } }),
    signal: bearo.signal,
  });
  if (res.status === 404 || res.status === 401) throw new Error('Discord says the webhook no longer exists. Make a new one and update it in Bearo → Plugins.');
  if (res.status === 429) throw new Error('Discord is rate-limiting this webhook. Try again in a minute.');
  if (!res.ok) throw new Error(`Discord answered ${res.status}.`);
  return { text: 'Posted to Discord.', summary: 'Posted' };
}

/** Test button: reads the webhook's name without posting anything. */
export async function check(args, bearo) {
  const res = await fetch(await webhookUrl(bearo), { signal: bearo.signal });
  if (!res.ok) throw new Error(`Discord answered ${res.status}. Check the webhook URL.`);
  const hook = await res.json();
  return `Connected to the webhook "${hook.name}".`;
}
