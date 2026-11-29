// Blocks `npm pack` / `npm publish` when a local-only file would end up in the tarball.
// npm ALWAYS ships root files named readme*/license*/licence*/copying* (npm-packlist rule),
// ignoring "files" and .npmignore. So a private note named e.g. README.local.md gets published.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const alwaysShipped = /^(readme|license|licence|copying)(\..*)?$/i;
const leaked = fs.readdirSync(root).filter((f) => alwaysShipped.test(f) && /\.local(\.|$)/i.test(f));

if (leaked.length > 0) {
  console.error(`[prepack] npm always publishes ${leaked.join(', ')} (readme*/license* files ignore "files" and .npmignore).`);
  console.error('[prepack] Rename it so it does not start with README/LICENSE, e.g.: mv README.local.md PUBLISHING.local.md');
  process.exit(1);
}
