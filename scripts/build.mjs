// Build extension vào dist/: bundle JS bằng esbuild, chép HTML/CSS/icon, sinh manifest có "key".
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const out = `${root}dist`;

if (!existsSync(`${root}keys/extension-id.json`)) {
  console.error('Thiếu keys/extension-id.json. Chạy: npm run keygen');
  process.exit(1);
}
const { id, publicKey } = JSON.parse(readFileSync(`${root}keys/extension-id.json`, 'utf8'));

rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/icons`, { recursive: true });

const manifest = JSON.parse(readFileSync(`${root}src/manifest.json`, 'utf8'));
manifest.key = publicKey;
writeFileSync(`${out}/manifest.json`, JSON.stringify(manifest, null, 2));
cpSync(`${root}src/sidepanel/sidepanel.html`, `${out}/sidepanel.html`);
cpSync(`${root}src/sidepanel/sidepanel.css`, `${out}/sidepanel.css`);
cpSync(`${root}src/icons`, `${out}/icons`, { recursive: true });
cpSync(`${root}node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs`, `${out}/pdf.worker.min.mjs`);

const common = { bundle: true, target: 'chrome116', legalComments: 'none', logLevel: 'info', minify: !watch, sourcemap: watch ? 'inline' : false };
const builds = [
  { entryPoints: [`${root}src/background.js`], outfile: `${out}/background.js`, format: 'esm' },
  { entryPoints: [`${root}src/sidepanel/sidepanel.js`], outfile: `${out}/sidepanel.js`, format: 'esm' },
  { entryPoints: [`${root}src/content/content.js`], outfile: `${out}/content.js`, format: 'iife' },
  { entryPoints: [`${root}src/page/page-bridge.js`], outfile: `${out}/page-bridge.js`, format: 'iife' },
];

if (watch) {
  for (const b of builds) await (await esbuild.context({ ...common, ...b })).watch();
  console.log('Đang theo dõi thay đổi... Extension ID:', id);
} else {
  await Promise.all(builds.map((b) => esbuild.build({ ...common, ...b })));
  console.log('Build xong vào dist/. Extension ID:', id);
}
