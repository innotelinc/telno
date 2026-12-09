#!/usr/bin/env node
/**
 * Find this firmware's fax parameters on a live HT802 and write them down.
 *
 * The console refuses to invent parameter numbers, so the fax fields have to come
 * from the unit. Two sources, in order of quality:
 *
 *   1. The device's own page schemas (`/json/nav/site.navigation.js` and the
 *      `/json/contents/*.js` files it lists). These carry the *names* the firmware's
 *      own UI uses, which is the strongest statement of what a field is for.
 *   2. The live parameter space (`api.values.get` over P1…P26000). Slower, but it
 *      works even when the UI serves no schemas, and it reports what each parameter
 *      currently holds.
 *
 * Output is `ht802/fax-fields.json`, which `server/fax.mjs` applies to a line marked
 * `"uses": "fax"`. Every field is written with `verified: false`: reading a value
 * proves the number carries it, not that a fax over it works.
 *
 *   node scripts/grandstream-fax-discover.mjs 192.168.1.45 --password '…'
 */
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = resolve(ROOT, 'ht802', 'fax-fields.json');

const args = process.argv.slice(2);
const host = args[0];
const flag = (name, fallback = '') => {
  const index = args.indexOf(name);
  return index > -1 ? (args[index + 1] ?? fallback) : fallback;
};

if (!host) {
  console.error(`Usage: node scripts/grandstream-fax-discover.mjs <host> --password <admin password>`);
  process.exit(1);
}

const base = /^https?:\/\//.test(host) ? host.replace(/\/+$/, '') : `http://${host}`;
const password = flag('--password');
const INTERESTING = /fax|t\.?38|ecm|jitter|modem|vbd/i;

/** Log in with both shapes this firmware family has used, and keep the session. */
async function signIn() {
  const form = new URLSearchParams({ username: 'admin', password, P2: Buffer.from(password, 'utf8').toString('base64'), Login: 'Login' });
  const response = await fetch(`${base}/cgi-bin/dologin`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
  });
  const text = await response.text();
  const cookies = (response.headers.getSetCookie?.() ?? []).map((entry) => String(entry).split(';')[0]).join('; ');
  let sid = '';
  try {
    sid = JSON.parse(text)?.body?.sid ?? '';
  } catch {
    /* the older firmware answers with a page, not JSON */
  }
  if (!cookies && !sid) {
    console.error('The handset refused the login: no session cookie and no sid. Check the password, and check that');
    console.error('its web application is running at all (node scripts/grandstream-recover.mjs probe …).');
    process.exit(2);
  }
  return { cookie: cookies, sid };
}

const session = await signIn();
const post = (path, body) => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session.cookie },
  body: new URLSearchParams(body).toString(),
}).then((response) => response.text());

/** 1. Page schemas, when this build serves them. */
async function fromSchemas() {
  const found = [];
  let nav = '';
  try {
    const response = await fetch(`${base}/json/nav/site.navigation.js`, { headers: { cookie: session.cookie } });
    if (response.ok) nav = await response.text();
  } catch {
    return found;
  }
  if (!nav) return found;
  const pages = [...new Set([...nav.matchAll(/contents\/([a-z0-9_-]+)\.js/gi)].map((match) => match[1]))];
  for (const page of pages.slice(0, 120)) {
    try {
      const response = await fetch(`${base}/json/contents/${page}.js`, { headers: { cookie: session.cookie } });
      if (!response.ok) continue;
      const text = await response.text();
      for (const match of text.matchAll(/["']([^"']*(?:fax|t38|ecm|jitter)[^"']*)["']/gi)) {
        found.push({ page, name: match[1] });
      }
    } catch {
      /* a page this build does not serve */
    }
  }
  return found;
}

/** 2. The live parameter space, in chunks the handset accepts. */
async function fromParameters() {
  const hits = [];
  const CHUNK = 400;
  for (let start = 1; start <= 26000; start += CHUNK) {
    const names = [];
    for (let n = start; n < start + CHUNK; n += 1) names.push(`P${n}`);
    const text = await post('/cgi-bin/api.values.get', { request: names.join(':'), sid: session.sid });
    let body;
    try {
      body = JSON.parse(text)?.body ?? {};
    } catch {
      continue;
    }
    for (const [pvalue, value] of Object.entries(body)) {
      if (INTERESTING.test(String(value))) hits.push({ pvalue, value: String(value) });
    }
    process.stderr.write(`\rscanned P${start}…P${start + CHUNK - 1} (${hits.length} candidates)`);
  }
  process.stderr.write('\n');
  return hits;
}

const schemas = await fromSchemas();
const parameters = await fromParameters();

if (!schemas.length && !parameters.length) {
  console.log('Nothing fax-related was found. Two possibilities: the web application is not running, or this build');
  console.log('carries its fax settings only in pages that are not served over HTTP. Nothing was written.');
  process.exit(3);
}

const fields = parameters.map((hit) => ({
  pvalue: hit.pvalue,
  value: hit.value,
  label: schemas.find((entry) => entry.name.toLowerCase().includes(hit.value.toLowerCase()))?.name ?? hit.pvalue,
  verified: false,
  evidence: `The unit reported this value at ${hit.pvalue} during the discovery run. Not proven to drive fax behaviour.`,
}));

writeFileSync(OUTPUT, `${JSON.stringify({
  discoveredAt: new Date().toISOString(),
  host: base,
  note: 'Read from the unit, not proven. A field becomes verified only after a fax connects with it.',
  schemaFields: schemas,
  fields,
}, null, 2)}\n`, 'utf8');

console.log(`Wrote ${fields.length} candidate fax parameter${fields.length === 1 ? '' : 's'} to ht802/fax-fields.json`);
for (const field of fields.slice(0, 20)) console.log(`  ${field.pvalue.padEnd(7)} ${field.value}`);
if (fields.length > 20) console.log(`  … and ${fields.length - 20} more`);
console.log('\nReview the file, drop anything that is not a fax setting, then mark the line in lines.json with');
console.log('"uses": "fax" and apply the plan.');
