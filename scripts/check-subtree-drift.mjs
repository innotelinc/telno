#!/usr/bin/env node
/*
 * check-subtree-drift.mjs — fails when an imported tree is behind the repository
 * it was pulled from.
 *
 * apps/imports/asterisk-console is a `git subtree --squash` snapshot. A snapshot
 * does not notice that upstream moved: the copy keeps working, looks current, and
 * quietly describes an older console. That is exactly what happened before the
 * stdin/file password fix — three commits sat in the console's repository while
 * this copy still had the argv version.
 *
 * The commit that last pulled a prefix records upstream's head in its
 * `git-subtree-split:` trailer, so the check is a comparison, not a guess: read
 * that trailer, ask upstream for its current head, and fail when they differ.
 *
 * Exit status is the interface: 0 when the copy is level with upstream, 1 when it
 * is behind, has no trailer to compare, or upstream cannot be read. The last one
 * fails on purpose: a check that cannot reach upstream knows nothing about the
 * copy, and "unknown" must not be reported as "current".
 *
 *   node scripts/check-subtree-drift.mjs
 *   node scripts/check-subtree-drift.mjs --prefix apps/imports/scif --remote https://github.com/innotelinc/scif.git
 */
import { execFileSync } from 'node:child_process';

const PREFIX = 'apps/imports/asterisk-console';
const REMOTE = 'https://github.com/innotelinc/asterisk-console.git';
const BRANCH = 'main';

function flag(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const value = process.argv[at + 1];
  return value === undefined || value.startsWith('--') ? fallback : value;
}

const prefix = flag('prefix', PREFIX);
const remote = flag('remote', REMOTE);
const branch = flag('branch', BRANCH);
const short = (sha) => `${sha.slice(0, 12)}…`;

function git(args, { timeout } = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout }).trim();
}

/** The upstream commit the last pull of this prefix recorded. */
function recordedSplit() {
  // The merge commit a `subtree pull` makes carries no trailer of its own; the
  // squash commit it merges does, and it is the newest message naming this
  // directory. Newest first, one only, so a re-pull supersedes the last one.
  const message = git(['log', '-1', '--format=%B', `--grep=^git-subtree-dir: ${prefix}$`]);
  const found = /^git-subtree-split: ([0-9a-f]{40})$/m.exec(message);
  return found ? found[1] : null;
}

/** Upstream's current head, or null when it cannot be read. */
function upstreamHead() {
  try {
    const out = git(['ls-remote', remote, `refs/heads/${branch}`], { timeout: 60_000 });
    const sha = out.split(/\s+/)[0];
    return /^[0-9a-f]{40}$/.test(sha || '') ? sha : null;
  } catch {
    return null;
  }
}

const pullCommand = `git subtree pull --squash --prefix ${prefix} ${remote} ${branch}`;

if (recordedSplit() === null) {
  console.error(`::error::${prefix} has no git-subtree-split trailer to compare, so drift cannot be ruled out.`);
  console.error(`A real subtree pull records it: ${pullCommand}`);
  process.exit(1);
}

const recorded = recordedSplit();
const upstream = upstreamHead();

if (upstream === null) {
  console.error(`::error::Could not read ${branch} from ${remote}.`);
  console.error(`${prefix} records ${short(recorded)}; whether it is current is unknown until that answers.`);
  process.exit(1);
}

if (recorded !== upstream) {
  console.error(`::error::${prefix} is not level with ${remote} ${branch}.`);
  console.error(`  the copy records: ${recorded}`);
  console.error(`  upstream tip:     ${upstream}`);
  console.error('Bring it in and commit the result:');
  console.error(`  ${pullCommand}`);
  process.exit(1);
}

console.log(`${prefix} is level with ${remote} ${branch} (${short(upstream)}).`);
