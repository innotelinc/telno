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
 * The app opens the full console: the bundled build lands on the console's
 * sign-in screen and the same console screens as the browser.
 */
import { cpSync, existsSync, rmSync } from 'node:fs';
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

console.log(`build-www: ${www} carries the console build and opens the console`);
