#!/usr/bin/env node
/**
 * What is wrong with this Grandstream unit, and what does it need?
 *
 * Two jobs, because they are the two halves of the same recovery:
 *
 *   node scripts/grandstream-recover.mjs probe 192.168.1.45 [--password …]
 *
 *     Reads three responses and says which state the unit is in. A working unit
 *     answers a login with a session; a unit whose web application is not running
 *     ends every CGI reply after the status line. The difference matters because
 *     only one of them can be fixed by a password.
 *
 *   node scripts/grandstream-recover.mjs tftp --dir ./firmware
 *
 *     Serves that directory over TFTP and logs each request. A unit in recovery
 *     asks for a file by name, and the name is the only trustworthy statement of
 *     which model and build it expects — so the log is the point, not the transfer.
 */
import { resolve } from 'node:path';
import { readdirSync } from 'node:fs';

import { probeUnit } from './lib/grandstream-state.mjs';
import { serveTftp } from './lib/tftp.mjs';

const args = process.argv.slice(2);
const command = args[0];
const value = (flag, fallback = '') => {
  const index = args.indexOf(flag);
  return index > -1 ? (args[index + 1] ?? fallback) : fallback;
};

const usage = () => {
  console.log(`Usage:
  node scripts/grandstream-recover.mjs probe <host> [--password …] [--raw]
  node scripts/grandstream-recover.mjs tftp --dir <directory> [--port 69] [--host 0.0.0.0]`);
  process.exit(command ? 1 : 0);
};

if (!command) usage();

if (command === 'probe') {
  const host = args[1];
  if (!host) usage();
  const result = await probeUnit(host, { password: value('--password') });
  console.log(`\n${result.verdict.state.toUpperCase()}  ${resultHost(result)}`);
  console.log(`  ${result.verdict.summary}`);
  console.log('  evidence:');
  for (const line of result.verdict.evidence) console.log(`    ${line}`);
  console.log(`  next: ${result.verdict.next}`);
  if (args.includes('--raw')) {
    for (const [name, response] of Object.entries({ root: result.root, login: result.login, dologin: result.dologin })) {
      console.log(`\n  -- ${name} --`);
      console.log(`  headers: ${JSON.stringify(response.headers)}`);
      console.log(`  body: ${JSON.stringify(response.body.slice(0, 240))}`);
    }
  }
  console.log('');
  process.exit(result.verdict.state === 'administrable' ? 0 : 2);
}

if (command === 'tftp') {
  const dir = resolve(value('--dir', '.'));
  const port = Number(value('--port', '69'));
  const host = value('--host', '0.0.0.0');
  let files = [];
  try {
    files = readdirSync(dir).filter((name) => !name.startsWith('.'));
  } catch (error) {
    console.error(`Cannot read ${dir}: ${error.message}`);
    process.exit(1);
  }
  console.log(`TFTP on ${host}:${port}, serving ${dir}`);
  console.log(files.length ? `  files: ${files.join(', ')}` : '  the directory is empty — put the firmware image in it');
  const server = await serveTftp({ dir, port, host, log: (line) => console.log(`${new Date().toISOString()}  ${line}`) });
  console.log('  power-cycle the unit now; its request appears here.');
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close().finally(() => process.exit(0));
    });
  }
  await new Promise(() => {});
}

usage();

function resultHost(result) {
  return result.host;
}
