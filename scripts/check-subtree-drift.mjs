#!/usr/bin/env node
/*
 * check-subtree-drift.mjs — fails when an imported tree is behind the repository
 * it was pulled from.
 *
 * apps/imports/asterisk-console and apps/imports/scif are `git subtree --squash`
 * snapshots. A snapshot does not notice that upstream moved: the copy keeps
 * working, looks current, and quietly describes an older program. That is exactly
 * what happened to the console — three commits of password-reset work sat in its
 * repository while this copy still carried the argv version.
 *
 * The commit that last pulled a prefix records upstream's head in its
 * `git-subtree-split:` trailer, so the check is a comparison, not a guess: read
 * that trailer, ask upstream for its current head, and fail when they differ.
 * Every tree is checked and reported, so one being behind does not hide the
 * state of the other.
 *
 * Exit status is the interface: 0 when every tree is level with upstream, 1 when
 * any tree is behind, has no trailer to compare, or upstream cannot be read. The
 * last one fails on purpose: a check that cannot reach upstream knows nothing
 * about the copy, and "unknown" must not be reported as "current".
 *
 *   node scripts/check-subtree-drift.mjs
 *   node scripts/check-subtree-drift.mjs --prefix apps/imports/scif
 */
import { execFileSync } from 'node:child_process';

/** The imported trees this repository keeps, and where each came from. */
const IMPORTS = [
  {
    prefix: 'apps/imports/asterisk-console',
    remote: 'https://github.com/innotelinc/asterisk-console.git',
    branch: 'main'
  },
  {
    prefix: 'apps/imports/scif',
    remote: 'https://github.com/innotelinc/scif.git',
    branch: 'main'
  }
];

function flag(name) {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return null;
  const value = process.argv[at + 1];
  return value === undefined || value.startsWith('--') ? null : value;
}

const only = flag('prefix');
const remoteOverride = flag('remote');
const branchOverride = flag('branch');
const short = (sha) => `${sha.slice(0, 12)}…`;

function git(args, { timeout } = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout }).trim();
}

/** The upstream commit the last pull of this prefix recorded. */
function recordedSplit(prefix) {
  // The merge commit a `subtree pull` makes carries no trailer of its own; the
  // squash commit it merges does, and it is the newest message naming this
  // directory. Newest first, one only, so a re-pull supersedes the last one.
  const message = git(['log', '-1', '--format=%B', `--grep=^git-subtree-dir: ${prefix}$`]);
  const found = /^git-subtree-split: ([0-9a-f]{40})$/m.exec(message);
  return found ? found[1] : null;
}

/** Upstream's current head, or null when it cannot be read. */
function upstreamHead(remote, branch) {
  try {
    const out = git(['ls-remote', remote, `refs/heads/${branch}`], { timeout: 60_000 });
    const sha = out.split(/\s+/)[0];
    return /^[0-9a-f]{40}$/.test(sha || '') ? sha : null;
  } catch {
    return null;
  }
}

const selected = only ? IMPORTS.filter((item) => item.prefix === only) : IMPORTS;
if (selected.length === 0) {
  console.error(`::error::Unknown --prefix '${only}'. Known imports:`);
  for (const item of IMPORTS) console.error(`  ${item.prefix}  (${item.remote} ${item.branch})`);
  process.exit(1);
}

let failed = 0;

for (const item of selected) {
  const remote = remoteOverride || item.remote;
  const branch = branchOverride || item.branch;
  const pullCommand = `git subtree pull --squash --prefix ${item.prefix} ${remote} ${branch}`;

  const recorded = recordedSplit(item.prefix);
  if (recorded === null) {
    console.error(`::error::${item.prefix} has no git-subtree-split trailer to compare, so drift cannot be ruled out.`);
    console.error(`A real subtree pull records it: ${pullCommand}`);
    failed += 1;
    continue;
  }

  const upstream = upstreamHead(remote, branch);
  if (upstream === null) {
    console.error(`::error::Could not read ${branch} from ${remote}.`);
    console.error(`${item.prefix} records ${short(recorded)}; whether it is current is unknown until that answers.`);
    failed += 1;
    continue;
  }

  if (recorded !== upstream) {
    console.error(`::error::${item.prefix} is not level with ${remote} ${branch}.`);
    console.error(`  the copy records: ${recorded}`);
    console.error(`  upstream tip:     ${upstream}`);
    console.error('Bring it in and commit the result:');
    console.error(`  ${pullCommand}`);
    failed += 1;
    continue;
  }

  console.log(`${item.prefix} is level with ${remote} ${branch} (${short(upstream)}).`);
}

if (failed !== 0) {
  console.error(`${failed} of ${selected.length} imported tree(s) not level with upstream.`);
  process.exit(1);
}

console.log(`${selected.length} imported tree(s) level with upstream.`);
