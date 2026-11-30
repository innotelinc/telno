/**
 * Put the web app inside the app.
 *
 * `cap sync ios` copies `www` into the binary, so `www` is fed from the real
 * console build instead of a page that says "set server.url". Loading a remote
 * URL is what makes an app a wrapper — App Review rejects that under 4.2 — and
 * it also means the phone needs the network to draw its first screen.
 *
 *   npm run build          (in ../web, with VITE_PLATFORM_ORIGIN set)
 *   npm run www            (here)
 *
 * The app is the softphone window, not the console: the document is pointed at
 * /softphone?window=1&scif=1 before the bundle runs, so the router renders that
 * route and no navigation to a remote page is involved.
 */
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const here = resolve(import.meta.dirname, '..');
const dist = resolve(here, '..', 'web', 'dist');
const www = join(here, 'www');

if (!existsSync(join(dist, 'index.html'))) {
  console.error('build-www: web/dist is missing — run "npm run build" in web/ first');
  process.exit(1);
}

rmSync(www, { recursive: true, force: true });
cpSync(dist, www, { recursive: true });

const index = join(www, 'index.html');
const html = readFileSync(index, 'utf8');
const route = '<script>if(location.pathname!=="/softphone")history.replaceState({},"","/softphone?window=1&scif=1");</script>';
const marker = '<div id="root"></div>';
if (!html.includes(marker)) {
  console.error('build-www: the built index.html has no root element to hook the route on');
  process.exit(1);
}
writeFileSync(index, html.replace(marker, `${marker}\n    ${route}`));

console.log(`build-www: ${www} carries the console build and opens /softphone?window=1&scif=1`);
