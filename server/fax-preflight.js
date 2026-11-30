/**
 * Fax preflight: what has to be true before a real fax will land.
 *
 * The checks are split by what can honestly be known. Module state and the
 * dialplan are asked of the switch over AMI. File mode and the token file are
 * read from the config directory when this process can see it, which it can when
 * the console shares the volume; otherwise the check reports "unknown" and says
 * so rather than claiming success. The console URL check proves the address
 * answers, not that the switch can route to it.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getSetting } from './db.js';
import { amiCommand, amiConfigured, amiOriginate } from './asterisk.js';

/** Probes in flight: the switch posts its answers back to /api/fax/probe. */
const pending = new Map();

/** Called by the probe route with the facts the switch gathered. */
export function resolveFaxProbe(facts) {
  const waiter = pending.get(facts?.requestId);
  if (!waiter) return false;
  pending.delete(facts.requestId);
  waiter(facts);
  return true;
}

const DEFAULT_CONSOLE = 'http://127.0.0.1:8080';

/** The text of a Command action, which AMI wraps in Output/--END COMMAND--. */
function commandOutput(raw) {
  if (!raw) return '';
  const match = /(?:Output|Response: Follows):\s*([\s\S]*?)(?:--END COMMAND--|$)/.exec(raw);
  return (match ? match[1] : String(raw)).trim();
}

const status = (ok, detail) => ({ status: ok === null ? 'unknown' : ok ? 'ok' : 'fail', detail });

/** The URL the generated script will post to, as the switch will read it. */
export function faxConsoleUrl() {
  return String(getSetting('fax_console_url', '') || DEFAULT_CONSOLE).replace(/\/+$/, '');
}

/** What this process can see of a file, or null when it cannot see it at all. */
function localFile(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

export async function faxPreflight({ dids = [] } = {}) {
  const checks = [];
  const token = String(getSetting('fax_inbound_token', '') || '').trim();
  const consoleUrl = faxConsoleUrl();
  const configDir = getSetting('ast_config_dir', '/etc/asterisk');

  checks.push({
    id: 'token-set',
    label: 'Inbound token set in the console',
    ...status(Boolean(token), token ? 'A token is stored; the generated fax-token file comes from it.' : 'Set one in Settings → Fax, then write the config again.')
  });

  /**
   * Ask the switch to run the post script in --selftest mode.
   *
   * This is the only honest way to check this file's mode, the token file and
   * switch→console reachability: AMI's Command action does not run shell, so the
   * probe goes through Originate + Application: System and posts back here.
   */
  const askSwitch = async () => {
    if (!amiConfigured()) return null;
    const requestId = randomUUID();
    const answer = new Promise((resolve) => {
      pending.set(requestId, resolve);
      setTimeout(() => {
        if (pending.delete(requestId)) resolve(null);
      }, 9000);
    });
    const originate = await amiOriginate({
      channel: 'Local/s@fax-preflight/n',
      application: 'System',
      data: `/etc/asterisk/fax-post.sh --selftest ${requestId}`
    });
    if (originate.error) {
      pending.delete(requestId);
      return { error: originate.error };
    }
    const facts = await answer;
    return facts || { error: 'The switch did not answer the probe: no fax-post.sh --selftest callback arrived. Write the config again so the [fax-preflight] context and the new script exist.' };
  };

  const probe = await askSwitch();
  const scriptPath = join(configDir, 'fax-post.sh');
  const script = localFile(scriptPath);
  const executable = Boolean(script && script.mode & 0o111);
  const switchMode = probe && !probe.error && probe.mode ? parseInt(String(probe.mode), 8) : null;
  const switchExec = switchMode === null ? null : Boolean(switchMode & 0o111);
  checks.push({
    id: 'script',
    label: 'Post script executable on the switch',
    ...status(switchExec === null ? (script === null ? null : executable) : switchExec,
      switchExec !== null
        ? switchExec ? `The switch ran it: mode ${probe.mode} as ${probe.user || 'the Asterisk user'}.` : `The switch reports mode ${probe.mode}; write the config again to set it 755.`
        : script !== null
          ? (executable ? `${scriptPath} is executable here.` : `${scriptPath} exists here but is not executable.`)
          : probe?.error
            ? `${probe.error} Locally: ${scriptPath} is not visible either.`
            : `Neither the switch probe nor ${scriptPath} could be read.`)
  });

  const tokenFile = localFile(join(configDir, 'fax-token'));
  const tokenFileOk = Boolean(tokenFile && tokenFile.size > 0);
  const switchTokenBytes = probe && !probe.error && probe.tokenBytes !== undefined ? Number(probe.tokenBytes) : null;
  const switchTokenOk = switchTokenBytes === null ? null : switchTokenBytes > 0 && Boolean(token);
  checks.push({
    id: 'token-file',
    label: 'Token file on the switch',
    ...status(switchTokenOk === null ? (tokenFile === null ? null : tokenFileOk) : switchTokenOk,
      switchTokenOk !== null
        ? switchTokenOk ? `The switch read ${switchTokenBytes} bytes from fax-token.` : 'fax-token is missing or empty on the switch: write the config again after setting the token.'
        : tokenFile !== null
          ? (tokenFileOk ? 'fax-token exists here and is not empty.' : 'fax-token is missing or empty here.')
          : probe?.error ? probe.error : `Neither the switch probe nor ${join(configDir, 'fax-token')} could be read.`)
  });

  let reachable = null;
  let reachDetail;
  try {
    const response = await fetch(`${consoleUrl}/api/health`, { signal: AbortSignal.timeout(5000) });
    reachable = response.ok;
    reachDetail = response.ok
      ? `${consoleUrl}/api/health answered ${response.status} from this console. The switch must be able to reach the same address.`
      : `${consoleUrl}/api/health answered HTTP ${response.status}.`;
  } catch (err) {
    reachable = false;
    reachDetail = `${consoleUrl}/api/health did not answer (${err.message}). Set Settings → Fax → Console URL to the address the switch should use.`;
  }
  checks.push({ id: 'console', label: `Console answers at ${consoleUrl}`, ...status(reachable, reachDetail) });

  // The probe arriving at all is the switch proving it can reach this console.
  checks.push({
    id: 'switch-reach',
    label: 'Switch reached the console',
    ...status(probe === null ? null : probe.error ? false : true,
      probe === null
        ? 'Not tested: AMI is not configured, so no probe could be sent.'
        : probe.error
          ? probe.error
          : `The switch posted its probe to ${consoleUrl}/api/fax/probe and it arrived.`)
  });

  if (!amiConfigured()) {
    checks.push({
      id: 'switch',
      label: 'Switch reachable over AMI',
      ...status(null, 'AMI is not configured in Settings → Asterisk, so the modules and dialplan cannot be checked.')
    });
    return { ok: false, consoleUrl, checks };
  }

  const uptime = await amiCommand('core show uptime');
  const switchUp = !uptime.error && /System uptime/i.test(commandOutput(uptime.raw));
  checks.push({
    id: 'switch',
    label: 'Switch reachable over AMI',
    ...status(uptime.error ? null : switchUp, switchUp ? 'Asterisk answered.' : uptime.error || commandOutput(uptime.raw) || 'No answer')
  });
  if (!switchUp) return { ok: false, consoleUrl, checks };

  // Both are required: res_fax alone has nothing to receive with.
  const modules = commandOutput((await amiCommand('module show like fax')).raw);
  const hasResFax = /res_fax\.so/.test(modules);
  const hasTech = /res_fax_(spandsp|t38|gateway)\.so/.test(modules);
  checks.push({
    id: 'res_fax',
    label: 'res_fax loaded, with a technology module',
    ...status(hasResFax && hasTech,
      hasResFax && hasTech ? 'res_fax and its technology module are running.'
        : hasResFax ? 'res_fax is loaded but no res_fax_spandsp/res_fax_t38 module is, so it cannot receive.'
        : 'res_fax is not loaded: add it (and res_fax_spandsp) to modules.conf and reload.')
  });

  for (const did of dids.slice(0, 10)) {
    const digits = String(did).replace(/\D/g, '');
    if (!digits) continue;
    const show = commandOutput((await amiCommand(`dialplan show fax-${digits}`)).raw);
    const found = new RegExp(`Context 'fax-${digits}'`).test(show);
    checks.push({
      id: `dialplan-${digits}`,
      label: `Dialplan context fax-${digits}`,
      ...status(found, found ? 'The generated fax context is loaded.' : 'Not in the dialplan: write the config and reload Asterisk.')
    });
  }

  return { ok: checks.every((c) => c.status === 'ok'), consoleUrl, checks };
}
