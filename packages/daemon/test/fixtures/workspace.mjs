// A made-up workspace with two profiles, for suites about how Clara tells profiles apart (tags on Telegram messages,
// routing a message to a profile, "#business" in a request). Call it before importing anything from the build: the
// config is read when it is first imported.
import fs from 'node:fs';
import path from 'node:path';

export function twoProfiles() {
  const dir = process.env.DOT_DATA_DIR;
  if (!dir) throw new Error('DOT_DATA_DIR is not set: run the suite through npm test.');
  fs.mkdirSync(dir, { recursive: true });
  const profile = (id, name, color, description) => ({ id, name, accounts: [], secrets: {}, color, description });
  const workspace = {
    version: 1,
    defaultProfile: 'personal',
    profiles: [profile('personal', 'Personal', '#10A37F', 'School, personal life'), profile('business', 'Business', '#A855F7', 'Small business: customers, orders, vendors')],
    mcpServers: [],
  };
  fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace, null, 2));
}
