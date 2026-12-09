import { config } from '../config.js';
import { ami } from './ami.js';

/**
 * The switch console: Asterisk's own CLI, through the AMI link the platform
 * already holds.
 *
 * The old `asterisk-console` app had this page, and the merge into the platform
 * left only the power controls. An operator looking at "State: connected" and
 * "Version: …" still needs the thing that answers "why is that channel stuck",
 * and that answer is `core show channels`, not a health tile.
 *
 * This runs Asterisk CLI commands. It does not run shell commands: `!cmd` and
 * `shell` are Asterisk's escapes to a shell, and one of them through a console
 * page would be a root shell on the switch for anyone who can sign in.
 */

/** Long enough for `dialplan show`, short enough that a paste is not a payload. */
export const COMMAND_LIMIT = 200;

/**
 * Why a command is not acceptable, or null.
 *
 * Kept a pure function so the rule can be tested without an AMI session: the
 * escaping rule is the part that matters and it should not need a live switch
 * to prove itself.
 */
export function commandProblem(command) {
  const text = String(command ?? '').trim();
  if (!text) return 'Type an Asterisk command, for example: core show version';
  if (text.length > COMMAND_LIMIT) return `Commands are capped at ${COMMAND_LIMIT} characters.`;
  if (/[\r\n]/.test(text)) return 'One command at a time.';
  if (text.startsWith('!')) return 'Shell escapes are off: this console speaks to Asterisk, not to the host.';
  if (/^shell(\s|$)/i.test(text)) return 'Shell escapes are off: this console speaks to Asterisk, not to the host.';
  return null;
}

/** The link, the release and what the switch itself says about its uptime. */
export async function consoleStatus() {
  const base = {
    transport: 'AMI',
    host: config.telephony.amiHost,
    port: config.telephony.amiPort,
    simulate: !!config.telephony.simulate,
  };
  const client = ami();
  if (!client.connected) {
    return { ...base, connected: false, error: client.lastError || 'not_connected', version: '', core: null };
  }
  const core = await client.send('CoreStatus', {});
  const version = await client.send('Command', { Command: 'core show version' });
  return {
    ...base,
    connected: true,
    version: String(version?.Output || '').split('\n')[0]?.trim() || '',
    core: core
      ? {
          startupDate: core.CoreStartupDate || '',
          startupTime: core.CoreStartupTime || '',
          reloadDate: core.CoreReloadDate || '',
          reloadTime: core.CoreReloadTime || '',
          // Asterisk answers with an empty string when it has nothing to say:
          // `??` would keep it and render a blank where a number belongs.
          currentCalls: core.CoreCurrentCalls ? Number(core.CoreCurrentCalls) : 0,
          maxCalls: core.CoreMaxCalls ? Number(core.CoreMaxCalls) : null,
        }
      : null,
  };
}

/**
 * Run one CLI command and return the switch's text.
 *
 * The AMI client resolves null when it has waited 5 seconds, which is a real
 * answer — "the switch did not reply" — and must not be shown as empty output.
 */
export async function runCommand(rawCommand) {
  const command = String(rawCommand ?? '').trim();
  const problem = commandProblem(command);
  if (problem) return { ok: false, error: problem };

  const client = ami();
  if (!client.connected) {
    return { ok: false, error: `The switch is not connected over AMI${client.lastError ? ` (${client.lastError})` : ''}.` };
  }

  const started = Date.now();
  const message = await client.send('Command', { Command: command });
  const ms = Date.now() - started;
  if (!message) {
    return { ok: false, command, ms, error: `The switch did not answer "${command}" within ${ms} ms.` };
  }
  return {
    ok: true,
    command,
    ms,
    response: message.Response || '',
    message: message.Message || '',
    output: String(message.Output ?? '').replace(/\r/g, '').trimEnd(),
  };
}
