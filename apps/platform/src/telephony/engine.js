/**
 * The switch's power switch.
 *
 * The platform owns the database, writes the switch's configuration and speaks
 * AMI to the running Asterisk, but it does not run Asterisk in its own process:
 * the engine is a separate container so restarting the console never drops a
 * call. That container is therefore moved through the Docker Engine API — one
 * narrow set of calls, by name: inspect, start, stop, restart. Nothing here can
 * create, remove or rebuild a container.
 *
 * This replaced the standalone system console, which was the only thing on the
 * host with a Docker socket. Keeping the controls beside the switch's state
 * means one console reports and powers the engine instead of two disagreeing.
 *
 * A container without the socket is not an error to hide: every answer says
 * which endpoint was tried and what could not be done.
 */
import http from 'node:http';
import { existsSync } from 'node:fs';
import { config } from '../config.js';
import { ami } from './ami.js';

export const ENGINE_ACTIONS = ['start', 'stop', 'restart'];

/**
 * Whether an action should reach Docker at all.
 *
 * The three refusals — no endpoint, no container, already in the requested
 * state — are decided before a call is made, so a button never reports success
 * it cannot see and never turns a no-op into an error. Exported so the API and
 * the tests agree on what "start" means when there is nothing to start.
 */
export function powerDecision(action, { docker = true, endpoint = '', container = null } = {}) {
  if (!ENGINE_ACTIONS.includes(action)) {
    return { ok: false, error: `Unknown engine action "${action}". Use start, stop or restart.` };
  }
  if (!docker) {
    return {
      ok: false,
      needsDocker: true,
      error: `No Docker endpoint at ${endpoint || 'the configured socket'}, so the platform cannot ${action} the engine.`,
    };
  }
  if (!container || container.exists === false) {
    return {
      ok: false,
      missing: true,
      error:
        action === 'stop'
          ? `No ${container?.name || 'engine'} container exists, so there is nothing to stop.`
          : action === 'restart'
            ? `No ${container?.name || 'engine'} container exists, so there is nothing to restart. Start it first.`
            : `No ${container?.name || 'engine'} container exists. Run docker compose up -d for it first.`,
    };
  }
  if (action === 'start' && container.running) return { ok: true, alreadyRunning: true };
  if (action === 'restart' && !container.running) {
    return { ok: false, error: 'The engine is not running, so there is nothing to restart. Start it instead.' };
  }
  if (action === 'stop' && !container.running) return { ok: true, alreadyStopped: true };
  return { ok: true };
}

/**
 * Where the Docker Engine API is, as something http.request accepts.
 *
 * A mounted socket is the direct case; a host that cannot bind-mount its socket
 * (a remote engine, a socket proxy) names tcp://host:port instead.
 */
function dockerTarget() {
  const host = String(config.engine.dockerHost || '');
  const match = /^tcp:\/\/([^:/]+):(\d+)$/.exec(host);
  if (match) return { host: match[1], port: Number(match[2]) };
  return { socketPath: config.engine.dockerSocket };
}

/** A short label for the endpoint, for messages and for the Switch card. */
export function dockerEndpoint() {
  const target = dockerTarget();
  return target.socketPath || `tcp://${target.host}:${target.port}`;
}

export function dockerAvailable() {
  if (dockerTarget().host) return true; // a TCP endpoint is only proven by a call
  try {
    return existsSync(config.engine.dockerSocket);
  } catch {
    return false;
  }
}

/** One Docker Engine API call. */
function dockerCall(method, path, { timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...dockerTarget(), path, method, timeout }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        if (res.statusCode >= 400) {
          return reject(new Error(json?.message || text.slice(0, 300) || `Docker answered ${res.statusCode}`));
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Docker did not answer in time')));
    req.on('error', reject);
    req.end();
  });
}

function containerView(name, json) {
  const state = json?.State || {};
  return {
    name,
    exists: true,
    running: state.Running === true,
    status: state.Status || (state.Running ? 'running' : 'stopped'),
    image: json?.Config?.Image || '',
    startedAt: state.StartedAt || '',
    exitCode: state.ExitCode ?? null,
  };
}

/**
 * What the engine is doing, in one answer: the container's own state and the
 * AMI link the console actually uses. "Running" and "answering" are different
 * facts, and the Switch card shows both rather than inferring one from the
 * other.
 */
export async function engineStatus() {
  const name = config.engine.container;
  const docker = dockerAvailable();
  let container = null;
  let error = '';

  if (docker) {
    try {
      const { json } = await dockerCall('GET', `/containers/${encodeURIComponent(name)}/json`);
      container = containerView(name, json);
    } catch (err) {
      if (/no such container/i.test(err.message)) {
        container = { name, exists: false, running: false, status: 'missing', image: '', startedAt: '', exitCode: null };
      } else {
        error = err.message;
        container = { name, exists: false, running: false, status: 'unknown', image: '', startedAt: '', exitCode: null };
      }
    }
  }

  let link = null;
  try {
    link = await ami().status();
  } catch (err) {
    link = { connected: false, host: config.telephony.amiHost, port: config.telephony.amiPort, error: err.message };
  }

  return {
    name,
    docker: { available: docker, endpoint: dockerEndpoint() },
    control: docker && !error,
    container,
    ami: link,
    ...(error ? { error } : {}),
  };
}

/**
 * Start, stop or restart the engine container.
 *
 * The answer is the container's state right after the call, not a promise that
 * Asterisk is already answering: the route returns quickly and the console
 * polls, because a restart takes as long as Asterisk takes to boot.
 */
export async function engineAction(action) {
  const before = await engineStatus();
  const decision = powerDecision(action, {
    docker: before.docker.available,
    endpoint: before.docker.endpoint,
    container: before.container,
  });

  if (!decision.ok) return { ...decision, action, state: before };
  if (decision.alreadyRunning || decision.alreadyStopped) return { ok: true, action, ...decision, state: before };

  const query = action === 'start' ? '' : `?t=${config.engine.stopGraceSeconds}`;
  await dockerCall('POST', `/containers/${encodeURIComponent(before.name)}/${action}${query}`);

  return { ok: true, action, state: await engineStatus() };
}
