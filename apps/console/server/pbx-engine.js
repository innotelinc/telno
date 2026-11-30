/**
 * Asterisk engine installation.
 *
 * The console is a control plane: it can drive a PBX that already exists, or it
 * can install one for you. This module owns the second half. It talks to the
 * Docker socket the console was given (DOCKER_SOCKET, default
 * /var/run/docker.sock) and starts a single Asterisk container of the chosen
 * version, with:
 *
 *   - the console's own data directory mounted at /etc/asterisk, so "apply to
 *     disk" writes the files the running Asterisk actually reads;
 *   - an AMI user generated here, restricted to private address ranges, so the
 *     console can read events and reload modules without exposing AMI publicly;
 *   - the console's Docker network plus the alias `asterisk`, so AMI needs no
 *     published port and no host IP.
 *
 * Without a Docker socket nothing is installed and nothing fails silently: the
 * caller gets the exact `docker run` command and compose file for the chosen
 * version instead, with the same AMI secret, so the operator can run it on the
 * host and the console will connect on the next attempt.
 */
import http from 'node:http';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getSetting, setSetting } from './db.js';
import { classifyEngine } from './engine-state.js';
import { testAmiConnection, restartAmi } from './asterisk.js';
import { powerDecision } from './engine-power.js';

const DATA_DIR = process.env.DATA_DIR || '/data';

/** The container this module owns. A fixed name keeps reinstalls idempotent. */
export const ENGINE_CONTAINER = 'asterisk-console-pbx';
const ENGINE_LABEL = 'com.asterisk-console.engine';

/**
 * The Asterisk long-term-support lines the console can install: 22 (current
 * LTS) and 24 (LTS, released 5 November 2026). `image` is the maintained
 * rolling build from andrius/asterisk and `release` the upstream
 * tarball that line is on; the two drift, because the rolling tag is rebuilt on
 * the publisher's schedule. When a locally built
 * `asterisk-console/asterisk:<release>` image exists the installer prefers it,
 * so an operator can compile the current release from asterisk/Dockerfile.
 * The support date is the upstream end-of-security-support date, so the picker
 * says what you are committing to.
 */
export const ENGINE_VERSIONS = [
  { id: '22', label: 'Asterisk 22 LTS', image: 'andrius/asterisk:22', release: '22.12.0', support: '2029-10', recommended: true },
  { id: '24', label: 'Asterisk 24 LTS', image: 'andrius/asterisk:24-rc', release: '24.0.0', support: '2031-10' }
];

export function engineVersion(id) {
  return ENGINE_VERSIONS.find((v) => v.id === String(id)) || null;
}

/**
 * The Asterisk version a container was started from, read off its image
 * reference: `andrius/asterisk:23` → 23, `andrius/asterisk:24-rc` → 24,
 * `asterisk-console/asterisk:22.12.0` → 22.12.0. Containers started from the
 * printed `docker run` carry no label, so this is the only version they have;
 * an image with a symbolic tag (`stable`, `latest`) or a bare image id yields
 * an empty string rather than a guess.
 */
export function versionFromImage(ref) {
  const image = String(ref || '').split('@')[0];
  const tag = image.includes(':') ? image.slice(image.lastIndexOf(':') + 1) : '';
  const match = /^(\d+(?:\.\d+)*)/.exec(tag);
  return match ? match[1] : '';
}

/** The tag a source build of this line produces. */
export function engineSourceImage(chosen) {
  return `asterisk-console/asterisk:${chosen.release}`;
}

/**
 * The image a source build of this line produced, when the host has one. It is
 * the current release even while the rolling registry tag is an older one.
 */
async function builtImage(chosen) {
  const image = engineSourceImage(chosen);
  try {
    await docker('GET', `/images/${encodeURIComponent(image)}/json`);
    return image;
  } catch {
    return null;
  }
}

/** Where the console keeps the Asterisk configuration it writes. */
export function engineDir() {
  return join(DATA_DIR, 'pbx');
}

function socketPath() {
  const raw = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
  return raw.startsWith('unix://') ? raw.slice('unix://'.length) : raw;
}

/**
 * Where the Docker Engine API is, as something http.request accepts.
 *
 * A mounted socket is the direct case. `DOCKER_HOST=tcp://host:port` covers a
 * host that cannot bind-mount its socket into this container (Coolify's API
 * refuses bind mounts, for one) and runs a socket proxy instead.
 */
function dockerTarget() {
  // PBX_DOCKER_HOST first: a platform that exports DOCKER_HOST for its own
  // builder will otherwise point the build at the proxy and fail the build.
  const host = String(process.env.PBX_DOCKER_HOST || process.env.DOCKER_HOST || '');
  const match = /^tcp:\/\/([^:/]+):(\d+)$/.exec(host);
  if (match) return { host: match[1], port: Number(match[2]) };
  return { socketPath: socketPath() };
}

/** A short label for the endpoint, for messages and status. */
export function dockerEndpointLabel() {
  const target = dockerTarget();
  return target.socketPath ? target.socketPath : `tcp://${target.host}:${target.port}`;
}

export function dockerAvailable() {
  if (dockerTarget().host) return true; // a TCP endpoint is only proven by a call
  try {
    return existsSync(socketPath());
  } catch {
    return false;
  }
}

/** One Docker Engine API call over the unix socket. */
function docker(method, path, { body, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        ...dockerTarget(),
        path,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {})
        },
        timeout
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { json = null; }
          if (res.statusCode >= 400) {
            const message = json?.message || text.slice(0, 300) || `Docker answered ${res.statusCode}`;
            return reject(new Error(message));
          }
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Docker did not answer in time')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Pull an image, following Docker's progress stream to the end. */
function pullImage(image, tag, onProgress) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...dockerTarget(),
        path: `/images/create?fromImage=${encodeURIComponent(image)}&tag=${encodeURIComponent(tag)}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeout: 600000
      },
      (res) => {
        if (res.statusCode >= 400) {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            let message = Buffer.concat(chunks).toString('utf8');
            try { message = JSON.parse(message).message || message; } catch {}
            reject(new Error(message || `Docker could not pull ${image}:${tag}`));
          });
          return;
        }
        let buffer = '';
        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const event = JSON.parse(line);
              if (event.error) return reject(new Error(event.error));
              if (event.status && onProgress) onProgress(event.status, event.progress);
            } catch {}
          }
        });
        res.on('end', resolve);
      }
    );
    req.on('timeout', () => req.destroy(new Error('The image pull did not finish in ten minutes')));
    req.on('error', reject);
    req.end();
  });
}

async function findContainer() {
  const filters = encodeURIComponent(JSON.stringify({ name: [`^/${ENGINE_CONTAINER}$`] }));
  const res = await docker('GET', `/containers/json?all=1&filters=${filters}`);
  return (res.json || []).find((c) => (c.Names || []).includes(`/${ENGINE_CONTAINER}`)) || null;
}

/**
 * The network the console itself runs on, so the PBX can join it and be reached
 * as `asterisk` without publishing AMI. Null when the console is not in Docker
 * (or is on the default bridge, which containers cannot join).
 */
async function consoleNetwork() {
  try {
    const self = await docker('GET', `/containers/${os.hostname()}/json`);
    const networks = Object.keys(self.json?.NetworkSettings?.Networks || {});
    return networks.find((name) => name !== 'bridge' && name !== 'host' && name !== 'none') || null;
  } catch {
    return null;
  }
}

/**
 * How the Asterisk container should see this console's data directory.
 *
 * A bind mount needs a host path, and a named volume needs the volume plus a
 * subpath — the console's own /data/pbx is neither on its own. Ask Docker how
 * /data is mounted into this console and mirror it, so the PBX reads exactly the
 * files "apply to disk" writes. When the console is not containerized its data
 * directory already is a host path.
 */
async function dataMountBase(dir = engineDir()) {
  try {
    const self = await docker('GET', `/containers/${os.hostname()}/json`);
    const mount = (self.json?.Mounts || [])
      .filter((m) => dir === m.Destination || dir.startsWith(`${m.Destination.replace(/\/$/, '')}/`))
      .sort((a, b) => b.Destination.length - a.Destination.length)[0];
    if (mount) {
      const subpath = dir.slice(mount.Destination.replace(/\/$/, '').length).replace(/^\//, '');
      if (mount.Type === 'volume' && mount.Name) return { kind: 'volume', name: mount.Name, subpath };
      if (mount.Type === 'bind') return { kind: 'bind', base: join(mount.Source, subpath) };
    }
  } catch {
    // Not in Docker, or Docker would not say: fall through to the plain path.
  }
  return { kind: 'bind', base: dir };
}

function engineMounts(base) {
  const spec = (target, sub) => (base.kind === 'volume'
    ? { Type: 'volume', Source: base.name, Target: target, VolumeOptions: sub ? { Subpath: sub } : {} }
    : { Type: 'bind', Source: sub ? join(base.base, sub) : base.base, Target: target });
  return [
    spec('/etc/asterisk', base.subpath),
    spec('/var/lib/asterisk', base.subpath ? `${base.subpath}/lib` : 'lib'),
    spec('/var/spool/asterisk', base.subpath ? `${base.subpath}/spool` : 'spool'),
    spec('/var/log/asterisk', base.subpath ? `${base.subpath}/log` : 'log')
  ];
}

function writeIfMissing(file, content) {
  const target = join(engineDir(), file);
  if (existsSync(target)) return false;
  writeFileSync(target, content, 'utf8');
  return true;
}

/**
 * The files a fresh Asterisk needs before the console can talk to it. Files the
 * operator already edited are left alone; "apply to disk" owns the rest.
 */
function writeManager({ amiUser, amiSecret }) {
  mkdirSync(engineDir(), { recursive: true });
  // AMI is reachable only from private ranges: the console joins the container
  // network, so no public interface ever needs to answer on 5038.
  const manager = [
    '; Written by Asterisk Console — the AMI account the console signs in with.',
    '[general]',
    'enabled = yes',
    'port = 5038',
    'bindaddr = 0.0.0.0',
    'displayconnects = no',
    '',
    `[${amiUser}]`,
    `secret = ${amiSecret}`,
    'deny = 0.0.0.0/0.0.0.0',
    'permit = 127.0.0.1/255.255.255.255',
    'permit = 10.0.0.0/8',
    'permit = 172.16.0.0/12',
    'permit = 192.168.0.0/16',
    'read = system,call,log,verbose,command,agent,user,config,dtmf,reporting,cdr,dialplan,originate,message',
    'write = command',
    ''
  ].join('\n');
  writeFileSync(join(engineDir(), 'manager.conf'), manager, 'utf8');
  return 'manager.conf';
}

function writeBaseConfig({ amiUser, amiSecret, sipPort, rtpStart, rtpEnd, externalAddress }) {
  mkdirSync(engineDir(), { recursive: true });
  mkdirSync(join(engineDir(), 'lib'), { recursive: true });
  mkdirSync(join(engineDir(), 'spool'), { recursive: true });
  mkdirSync(join(engineDir(), 'log'), { recursive: true });

  const rtp = [
    '; Written by Asterisk Console — keep the range in step with the published ports.',
    '[general]',
    `rtpstart = ${rtpStart}`,
    `rtpend = ${rtpEnd}`,
    ''
  ].join('\n');

  const pjsip = [
    '; Written by Asterisk Console — replaced when you apply generated configuration.',
    '[transport-udp]',
    'type = transport',
    'protocol = udp',
    `bind = 0.0.0.0:${sipPort}`,
    ...(externalAddress ? [
      `external_media_address = ${externalAddress}`,
      `external_signaling_address = ${externalAddress}`,
      'local_net = 10.0.0.0/8',
      'local_net = 172.16.0.0/12',
      'local_net = 192.168.0.0/16'
    ] : []),
    ''
  ].join('\n');

  const extensions = [
    '; Written by Asterisk Console — apply generated configuration to replace this.',
    '[general]',
    'static = yes',
    'writeprotect = no',
    '',
    '[from-internal]',
    'exten => _X.,1,NoOp(No dialplan has been applied yet)',
    ' same => n,Hangup()',
    '',
    '[from-trunk]',
    'exten => _X.,1,Hangup()',
    ''
  ].join('\n');

  const logger = [
    '[general]',
    '',
    '[logfiles]',
    'console => notice,warning,error',
    'messages => notice,warning,error',
    ''
  ].join('\n');

  const written = [writeManager({ amiUser, amiSecret })];
  if (writeIfMissing('rtp.conf', rtp)) written.push('rtp.conf');
  if (writeIfMissing('pjsip.conf', pjsip)) written.push('pjsip.conf');
  if (writeIfMissing('extensions.conf', extensions)) written.push('extensions.conf');
  if (writeIfMissing('logger.conf', logger)) written.push('logger.conf');
  if (writeIfMissing('modules.conf', '[modules]\nautoload = yes\n')) written.push('modules.conf');
  return written;
}

/** Write manager.conf when the AMI account it holds is not the one in settings. */
function ensureManagerSecret({ amiUser, amiSecret, sipPort, rtpStart, rtpEnd, externalAddress }) {
  const target = join(engineDir(), 'manager.conf');
  const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
  if (current.includes(`secret = ${amiSecret}`) && current.includes(`[${amiUser}]`)) {
    // Keep the remaining base files present even when manager.conf is current.
    return writeBaseConfig({ amiUser, amiSecret, sipPort, rtpStart, rtpEnd, externalAddress }).filter((f) => f !== 'manager.conf');
  }
  return writeBaseConfig({ amiUser, amiSecret, sipPort, rtpStart, rtpEnd, externalAddress });
}

function settingsForEngine() {
  return {
    amiUser: getSetting('ami_user', '') || 'console',
    amiSecret: getSetting('ami_secret', '') || randomBytes(12).toString('hex'),
    sipPort: Number(getSetting('pbx_sip_port', '5060')) || 5060,
    rtpStart: Number(getSetting('pbx_rtp_start', '10000')) || 10000,
    rtpEnd: Number(getSetting('pbx_rtp_end', '10199')) || 10199,
    externalAddress: getSetting('pbx_external_address', '') || ''
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for a container's own healthcheck.
 *
 * Cantus ships `health` precisely so a supervisor can ask this, and the image's
 * compose file uses it. Polling the state alone would call a container "running"
 * a second before it exits on a bad config, which is the failure that looks like
 * success.
 */
async function waitForHealthy(name, deadlineMs = 90000) {
  const until = Date.now() + deadlineMs;
  let last = 'no state yet';
  while (Date.now() < until) {
    try {
      const res = await docker('GET', `/containers/${name}/json`);
      const state = res.json?.State || {};
      const health = state.Health?.Status;
      if (state.Status === 'exited' || state.Status === 'dead') {
        return { ok: false, reason: `it exited with code ${state.ExitCode}` };
      }
      if (health === 'healthy') return { ok: true };
      if (health === 'unhealthy') return { ok: false, reason: 'its healthcheck reported unhealthy' };
      last = health ? `health is ${health}` : `state is ${state.Status || 'unknown'}`;
    } catch (err) {
      last = err.message;
    }
    await sleep(1500);
  }
  return { ok: false, reason: last };
}

/** Wait for AMI to answer, which is the first moment the console can use it. */
async function waitForAmi({ host, port, user, secret }, deadlineMs = 90000) {
  const until = Date.now() + deadlineMs;
  let last = 'Asterisk has not answered AMI yet';
  while (Date.now() < until) {
    const result = await testAmiConnection({ host, port, user, secret });
    if (result.ok) return { ok: true };
    last = result.error || last;
    await sleep(2500);
  }
  return { ok: false, error: last };
}

// One install at a time: a second click joins the first instead of racing it.
let installState = { phase: 'idle', message: '', error: null, startedAt: null, finishedAt: null };
let installRunning = null;

export function engineInstallState() {
  return installState;
}

/**
 * Install (or reinstall) the engine for a version. Runs in the background and
 * reports progress through engineInstallState(), because a first image pull
 * easily outlives a reverse proxy's request timeout.
 */
export function startEngineInstall(version) {
  const chosen = engineVersion(version);
  if (!chosen) return { started: false, error: `Unknown Asterisk version "${version}"` };
  if (installRunning) return { started: true, alreadyRunning: true };
  if (!dockerAvailable()) {
    return {
      started: false,
      needsDocker: true,
      error: `No Docker endpoint at ${dockerEndpointLabel()}. Run the generated command on the host, or give the console a Docker socket or proxy.`
    };
  }

  const cfg = settingsForEngine();
  installState = { phase: 'pulling', message: `Pulling ${chosen.image}…`, error: null, startedAt: new Date().toISOString(), finishedAt: null };

  installRunning = (async () => {
    let usedRegistry = false;
    try {
      // A source build of the current release wins over the rolling tag: the
      // operator built it because the tag was behind.
      const built = await builtImage(chosen);
      const image = built || chosen.image;
      if (built) {
        installState = { ...installState, phase: 'configuring', message: `Using the locally built ${built}…` };
      } else {
        usedRegistry = true;
        await pullImage('andrius/asterisk', chosen.image.split(':')[1], (status) => {
          if (status && status !== 'Downloading') {
            installState = { ...installState, message: `${status} ${chosen.image}` };
          }
        });
      }

      installState = { ...installState, phase: 'configuring', message: 'Writing manager.conf and the base configuration…' };
      ensureManagerSecret(cfg);

      installState = { ...installState, phase: 'starting', message: 'Starting the Asterisk container…' };
      // One engine owns the voice plane at a time: switching here stops Cantus.
      const stoppedCantus = await stopCantusContainers();
      if (stoppedCantus.length) {
        installState = { ...installState, message: `Stopped ${stoppedCantus.join(' and ')}; starting Asterisk…` };
      }
      const existing = await findContainer();
      if (existing) {
        await docker('POST', `/containers/${existing.Id}/stop?t=10`).catch(() => {});
        await docker('DELETE', `/containers/${existing.Id}?force=1`);
      }

      const network = await consoleNetwork();
      const mountBase = await dataMountBase();
      // The container listens on the configured ports and they are published
      // one to one, so rtp.conf, pjsip.conf and the host mapping all agree.
      // Docker's API takes one entry per port; the CLI expands a range for you,
      // so do the same here instead of handing the engine a range it rejects.
      const ports = { [`${cfg.sipPort}/udp`]: [{ HostPort: String(cfg.sipPort) }] };
      const span = Math.min(cfg.rtpEnd - cfg.rtpStart, 999);
      for (let port = cfg.rtpStart; port <= cfg.rtpStart + span; port += 1) {
        ports[`${port}/udp`] = [{ HostPort: String(port) }];
      }
      if (!network) ports['5038/tcp'] = [{ HostPort: '5038' }];

      const created = await docker('POST', `/containers/create?name=${ENGINE_CONTAINER}`, {
        body: {
          Image: image,
          Env: ['PUID=1000', 'PGID=1000'],
          Labels: { [ENGINE_LABEL]: chosen.id, 'com.asterisk-console.version': chosen.id },
          ExposedPorts: Object.fromEntries(Object.keys(ports).map((p) => [p, {}])),
          HostConfig: {
            RestartPolicy: { Name: 'unless-stopped' },
            Mounts: engineMounts(mountBase),
            PortBindings: ports,
            ...(network ? { NetworkMode: network } : {})
          },
          ...(network ? { NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: ['asterisk'] } } } } : {})
        }
      });
      await docker('POST', `/containers/${created.json.Id}/start`);

      const host = network ? 'asterisk' : '127.0.0.1';
      installState = { ...installState, phase: 'waiting', message: `Waiting for AMI on ${host}:5038…` };
      const ami = await waitForAmi({ host, port: 5038, user: cfg.amiUser, secret: cfg.amiSecret });

      setSetting('ami_host', host);
      setSetting('ami_port', '5038');
      setSetting('ami_user', cfg.amiUser);
      setSetting('ami_secret', cfg.amiSecret);
      setSetting('ast_config_dir', engineDir());
      setSetting('pbx_engine', 'installed');
      setSetting('pbx_engine_version', chosen.id);
      setSetting('pbx_engine_kind', 'asterisk');

      if (!ami.ok) throw new Error(`Asterisk started but AMI did not answer: ${ami.error}`);

      // The AMI client is still holding the socket it opened for the previous
      // settings.  Without this the wizard reports a signed-in engine while the
      // console keeps talking to whatever host it was pointed at before.
      restartAmi();

      installState = {
        phase: 'done',
        message: `${chosen.label} is running; the console is signed in to AMI at ${host}:5038.`,
        error: null,
        startedAt: installState.startedAt,
        finishedAt: new Date().toISOString()
      };
    } catch (err) {
      const hint = usedRegistry
        ? ` The rolling ${chosen.image} tag can lag the ${chosen.release} release; the wizard can build that release from source instead.`
        : '';
      installState = {
        phase: 'error',
        message: installState.message,
        error: `${err.message}${hint}`,
        startedAt: installState.startedAt,
        finishedAt: new Date().toISOString()
      };
    } finally {
      installRunning = null;
    }
  })();

  return { started: true };
}

/**
 * Start the Asterisk container the console installed, without touching it.
 *
 * Install is the route that creates and recreates a container; this one only
 * powers the existing one on, so its published ports, configuration and AMI
 * secret are exactly what the last install left. Nothing to start is an answer,
 * not an error: a first-run console has no container until Install is pressed.
 */
export async function startEngineContainer() {
  const reachable = dockerAvailable();
  const container = reachable ? await findContainer().catch(() => null) : null;
  const decision = powerDecision('start', { docker: reachable, dockerLabel: dockerEndpointLabel(), container });
  if (!decision.ok) return { started: false, ...decision };
  if (decision.alreadyRunning) return { started: true, alreadyRunning: true };

  await docker('POST', `/containers/${container.Id}/start`);
  // The AMI client may still be holding the socket it opened while the engine
  // was down; reconnect so the console reports the engine, not its last attempt.
  restartAmi();
  return { started: true };
}

/**
 * Stop the Asterisk container, keeping it and its configuration.
 *
 * Stopping is reversible with startEngineContainer(); removing the container is
 * what install does, and that is the only path that rewrites the configuration.
 */
export async function stopEngineContainer() {
  const reachable = dockerAvailable();
  const container = reachable ? await findContainer().catch(() => null) : null;
  const decision = powerDecision('stop', { docker: reachable, dockerLabel: dockerEndpointLabel(), container });
  if (!decision.ok) return { stopped: false, ...decision };
  if (decision.alreadyStopped) return { stopped: true, alreadyStopped: true };

  await docker('POST', `/containers/${container.Id}/stop?t=10`);
  return { stopped: true };
}

/** What the wizard shows: the chosen engine, Docker availability, what is running. */
export async function engineStatus() {
  const running = await runningEngine({ fresh: true });
  const status = {
    kind: running.kind,
    state: running.state,
    requested: running.requested,
    // The wizard renders these; without them it says "nothing" while an engine is up.
    label: running.label,
    detail: running.detail,
    running,
    engines: ENGINES,
    docker: { available: dockerAvailable(), socket: dockerEndpointLabel(), error: null },
    versions: ENGINE_VERSIONS,
    installed: null,
    cantus: {
      image: cantusImage(),
      port: cantusPort(),
      config: cantusDir(),
      secretSet: Boolean(getSetting('cantus_secret', '')),
      containers: [],
      error: null
    },
    install: installState,
    settings: {
      ami_host: getSetting('ami_host', ''),
      ami_port: getSetting('ami_port', '5038'),
      ami_user: getSetting('ami_user', ''),
      // Handed back to the wizard so it can fill the form the installer just
      // configured, instead of posting an empty secret over the generated one.
      // This route is admin-only, as the settings route that returns it is.
      ami_secret: getSetting('ami_secret', ''),
      ast_config_dir: getSetting('ast_config_dir', '/etc/asterisk'),
      engine_version: getSetting('pbx_engine_version', '')
    }
  };
  if (!status.docker.available) {
    status.docker.error = `No Docker endpoint at ${dockerEndpointLabel()}: the wizard can print the install command, but not run it.`;
    return status;
  }
  try {
    const container = await findContainer();
    if (container) {
      // The label names the line the console installed. A container started by
      // hand has none, so fall back to its image tag and then to the version
      // recorded at install time — an operator who installed 23 before the
      // picker narrowed to 22/24 still sees 23, not a bare "Asterisk".
      const labelled = container.Labels?.[ENGINE_LABEL]
        || container.Labels?.['com.asterisk-console.version']
        || '';
      status.installed = {
        id: container.Id.slice(0, 12),
        version: labelled || versionFromImage(container.Image) || status.settings.engine_version,
        image: container.Image,
        running: container.State === 'running',
        status: container.Status || container.State || '',
        startedAt: container.Created ? new Date(container.Created * 1000).toISOString() : null
      };
    }
  } catch (err) {
    status.docker.error = err.message;
  }
  try {
    status.cantus.containers = await cantusContainers();
  } catch (err) {
    status.cantus.error = err.message;
  }
  return status;
}

/**
 * Write the AMI account and base configuration now, so a command printed for
 * the host starts an Asterisk the console can already sign in to.
 */
export function prepareEngineConfig() {
  return ensureManagerSecret(settingsForEngine());
}

/** The `docker run` an operator can paste when the console has no socket. */
export function engineCommand(version) {
  const chosen = engineVersion(version) || ENGINE_VERSIONS[0];
  const cfg = settingsForEngine();
  return [
    '# PBX_DIR is the host path of this console\'s data directory (…/pbx). It holds',
    '# the AMI account and the configuration the console writes, so keep it mounted.',
    'PBX_DIR=/data/pbx',
    'mkdir -p "$PBX_DIR"/lib "$PBX_DIR"/spool "$PBX_DIR"/log',
    `docker run -d --name ${ENGINE_CONTAINER} --restart unless-stopped \\`,
    `  -e PUID=1000 -e PGID=1000 \\`,
    `  -v "$PBX_DIR":/etc/asterisk \\`,
    `  -v "$PBX_DIR"/lib:/var/lib/asterisk \\`,
    `  -v "$PBX_DIR"/spool:/var/spool/asterisk \\`,
    `  -v "$PBX_DIR"/log:/var/log/asterisk \\`,
    `  -p ${cfg.sipPort}:${cfg.sipPort}/udp -p ${cfg.rtpStart}-${cfg.rtpEnd}:${cfg.rtpStart}-${cfg.rtpEnd}/udp \\`,
    `  -p 5038:5038 \\`,
    `  ${chosen.image}`
  ].join('\n');
}

/**
 * How to compile the release this line is on, for a host whose rolling registry
 * image still ships an older one. The image it produces is the one the
 * installer picks up on the next attempt.
 */
export function engineBuildCommand(version) {
  const chosen = engineVersion(version) || ENGINE_VERSIONS[0];
  return [
    `# Asterisk ${chosen.release}, compiled from the official release tarball.`,
    '# Takes a while (configure plus a full build); run it on the Docker host.',
    'git clone --depth 1 https://github.com/innotelinc/asterisk-console.git /tmp/asterisk-console',
    `docker build -t ${engineSourceImage(chosen)} \\`,
    `  --build-arg ASTERISK_VERSION=${chosen.release} \\`,
    '  /tmp/asterisk-console/asterisk',
    '',
    '# Then install again from this wizard: it uses the image it finds locally.'
  ].join('\n');
}

/** The same install as a compose service, for a host that runs compose. */
export function engineCompose(version) {
  const chosen = engineVersion(version) || ENGINE_VERSIONS[0];
  const cfg = settingsForEngine();
  return [
    '# Asterisk installed by Asterisk Console — pick the version you want, then:',
    '#   PBX_DIR=<host path of this console\'s pbx directory> docker compose -f asterisk-compose.yml up -d',
    'services:',
    '  asterisk:',
    `    image: ${chosen.image}`,
    `    container_name: ${ENGINE_CONTAINER}`,
    '    restart: unless-stopped',
    '    environment:',
    '      PUID: 1000',
    '      PGID: 1000',
    '    ports:',
    `      - "${cfg.sipPort}:${cfg.sipPort}/udp"`,
    `      - "${cfg.rtpStart}-${cfg.rtpEnd}:${cfg.rtpStart}-${cfg.rtpEnd}/udp"`,
    '      - "5038:5038"',
    '    volumes:',
    `      - \${PBX_DIR:-/data/pbx}:/etc/asterisk`,
    `      - \${PBX_DIR:-/data/pbx}/lib:/var/lib/asterisk`,
    `      - \${PBX_DIR:-/data/pbx}/spool:/var/spool/asterisk`,
    `      - \${PBX_DIR:-/data/pbx}/log:/var/log/asterisk`,
    ''
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Engine choice: the switch runs Asterisk or Cantus, one at a time.
//
// This console can only drive Asterisk — it generates dialplan, reloads modules
// and reads events over AMI. Cantus keeps its routes on its own side, so the
// console's job for it is narrower and honest: start the relay and one node,
// publish the single endpoint port, record the choice, and show what is running.
// Choosing Cantus stops the Asterisk container first, because two engines
// answering for the same extensions is a worse failure than either one alone.
// ---------------------------------------------------------------------------

export const ENGINES = [
  {
    id: 'asterisk',
    label: 'Asterisk',
    blurb: 'PJSIP, dialplan and AMI. The console writes this engine\'s configuration and reloads it.'
  },
  {
    id: 'cantus',
    label: 'Cantus',
    blurb: 'One endpoint port (7443). Routes stay in Cantus; the console starts it and reports it.'
  }
];

/** Which engine this switch is set to run. Asterisk is the default. */
export function engineKind() {
  return getSetting('pbx_engine_kind', 'asterisk') === 'cantus' ? 'cantus' : 'asterisk';
}

/**
 * Which engine is running, asked of Docker rather than of settings.
 *
 * A stored preference is what someone chose; it stays true after the container
 * dies, and reporting it as the running engine turns a dead switch into a
 * confident lie. So the answer here is read from container state, and "nothing"
 * is a real answer: neither engine up is reported as nothing running, and both
 * up is reported as neither, because a split voice plane is a fault rather than
 * a choice.
 */
let engineProbe = { at: 0, value: null };
const PROBE_TTL_MS = 5000;

/** The last probe result, for callers that cannot await (the SSE broadcast). */
export function engineSnapshot() {
  if (engineProbe.value) return engineProbe.value;
  // Nothing probed yet: say nothing is confirmed, rather than guess from settings.
  return {
    state: 'unknown',
    kind: null,
    requested: engineKind(),
    label: 'Engine unknown',
    detail: 'The console has not read container state yet.',
    asterisk: null,
    cantus: [],
    error: null
  };
}

async function probeEngine() {
  const requested = engineKind();
  if (!dockerAvailable()) {
    return classifyEngine({ requested, docker: false, dockerLabel: dockerEndpointLabel() });
  }
  try {
    const container = await findContainer();
    const asterisk = container
      ? { running: container.State === 'running', status: container.Status || container.State || '', image: container.Image }
      : null;
    const cantus = await cantusContainers();
    return classifyEngine({ requested, asterisk, cantus });
  } catch (err) {
    return classifyEngine({ requested, error: `Docker did not answer on ${dockerEndpointLabel()}: ${err.message}` });
  }
}

/** The running engine, cached briefly so one page load is one Docker question. */
export async function runningEngine({ fresh = false } = {}) {
  if (!fresh && engineProbe.value && Date.now() - engineProbe.at < PROBE_TTL_MS) {
    return engineProbe.value;
  }
  const value = await probeEngine();
  engineProbe = { at: Date.now(), value };
  return value;
}

const CANTUS_CONTAINERS = {
  relay: 'asterisk-console-cantus-relay',
  node: 'asterisk-console-cantus-node'
};
/** The name the node dials: the relay's alias on the console's network. */
const CANTUS_ALIAS = 'cantus';
const CANTUS_IMAGE_DEFAULT = 'ghcr.io/innotelinc/cantus:main';

export function cantusImage() {
  return process.env.CANTUS_IMAGE || CANTUS_IMAGE_DEFAULT;
}

export function cantusPort() {
  return Number(getSetting('cantus_port', '7443')) || 7443;
}

/** The shared secret, generated once and kept: both containers must agree. */
export function cantusSecret() {
  const existing = getSetting('cantus_secret', '');
  if (existing) return existing;
  const secret = randomBytes(24).toString('hex');
  setSetting('cantus_secret', secret);
  return secret;
}

/** Where the relay and node configuration files live. */
export function cantusDir() {
  return join(DATA_DIR, 'cantus');
}

/**
 * Write the two configuration files Cantus reads.
 *
 * The relay owns the published port; the node dials it over the console's
 * network. `relayHost` is that dial address, which differs only when the
 * console is not containerised and the relay is reached over loopback.
 */
export function writeCantusConfig({ relayHost = CANTUS_ALIAS } = {}) {
  mkdirSync(cantusDir(), { recursive: true });
  const port = cantusPort();
  const relay = { bind: `0.0.0.0:${port}`, stats: 60 };
  const node = {
    // An id, not a display name: keep it to what a registry key can hold.
    id: (getSetting('pbx_name', '') || 'switch').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'switch',
    bind: `0.0.0.0:${port}`,
    relay: `${relayHost}:${port}`,
    stats: 60
  };
  writeFileSync(join(cantusDir(), 'relay.json'), `${JSON.stringify(relay, null, 2)}\n`, 'utf8');
  writeFileSync(join(cantusDir(), 'node.json'), `${JSON.stringify(node, null, 2)}\n`, 'utf8');
  return ['relay.json', 'node.json'];
}

async function findNamedContainer(name) {
  const filters = encodeURIComponent(JSON.stringify({ name: [`^/${name}$`] }));
  const res = await docker('GET', `/containers/json?all=1&filters=${filters}`);
  return (res.json || []).find((c) => (c.Names || []).includes(`/${name}`)) || null;
}

async function removeContainer(name) {
  const existing = await findNamedContainer(name);
  if (!existing) return false;
  await docker('POST', `/containers/${existing.Id}/stop?t=10`).catch(() => {});
  await docker('DELETE', `/containers/${existing.Id}?force=1`).catch(() => {});
  return true;
}

/** Stop and remove both Cantus containers. Returns the names that were there. */
async function stopCantusContainers() {
  const stopped = [];
  for (const name of Object.values(CANTUS_CONTAINERS)) {
    if (await removeContainer(name).catch(() => false)) stopped.push(name);
  }
  return stopped;
}

/** The state of each Cantus container, or `missing` when it was never made. */
async function cantusContainers() {
  const out = [];
  for (const [role, name] of Object.entries(CANTUS_CONTAINERS)) {
    const found = await findNamedContainer(name);
    out.push({
      role,
      name,
      running: found?.State === 'running',
      status: found?.Status || found?.State || 'missing',
      image: found?.Image || ''
    });
  }
  return out;
}

function cantusMount(base) {
  return base.kind === 'volume'
    ? { Type: 'volume', Source: base.name, Target: '/config', VolumeOptions: base.subpath ? { Subpath: base.subpath } : {} }
    : { Type: 'bind', Source: base.base, Target: '/config' };
}

/**
 * Start Cantus: relay first, then the node that dials it.
 *
 * The relay answers on 7443 over both UDP and TCP, which is the port a profile
 * names as its Cantus endpoint. Only after it is up does the node start, so the
 * node's first dial does not decide whether the switch works.
 */
export function startCantusInstall() {
  if (installRunning) return { started: true, alreadyRunning: true };
  if (!dockerAvailable()) {
    // Write what can be written so the printed command has files to mount, but
    // never fail the request over a data directory this console cannot reach.
    // The secret is generated here too: the command needs one to paste, and the
    // settings page would otherwise show it unset until the first start.
    try {
      writeCantusConfig();
      cantusSecret();
    } catch {}
    return {
      started: false,
      needsDocker: true,
      error: `No Docker endpoint at ${dockerEndpointLabel()}. Run the generated command on the host, or give the console a Docker socket or proxy.`,
      command: cantusCommand(),
      compose: cantusCompose()
    };
  }

  const image = cantusImage();
  installState = { phase: 'pulling', message: `Pulling ${image}…`, error: null, startedAt: new Date().toISOString(), finishedAt: null };

  installRunning = (async () => {
    // Tracked so a failure can say what it left behind instead of leaving the
    // operator to discover that Asterisk was stopped and nothing replaced it.
    let asteriskStopped = false;
    try {
      const split = image.lastIndexOf(':');
      const repo = split > image.lastIndexOf('/') ? image.slice(0, split) : image;
      const tag = split > image.lastIndexOf('/') ? image.slice(split + 1) : 'latest';
      await pullImage(repo, tag, (status) => {
        if (status && status !== 'Downloading') {
          installState = { ...installState, message: `${status} ${image}` };
        }
      });

      installState = { ...installState, phase: 'configuring', message: 'Writing relay.json and node.json…' };
      const network = await consoleNetwork();
      const written = writeCantusConfig({ relayHost: network ? CANTUS_ALIAS : '127.0.0.1' });
      const secret = cantusSecret();
      const port = cantusPort();

      installState = { ...installState, phase: 'starting', message: 'Stopping the other engine and starting Cantus…' };
      await stopCantusContainers();
      // Only one engine at a time: Asterisk would otherwise keep answering SIP.
      const pbx = await findContainer().catch(() => null);
      if (pbx) {
        await docker('POST', `/containers/${pbx.Id}/stop?t=10`).catch(() => {});
        asteriskStopped = true;
      }

      const base = await dataMountBase(cantusDir());
      const mounts = [cantusMount(base)];
      const labels = { 'com.asterisk-console.engine': 'cantus' };
      const make = (name, cmd, ports, alias, configPath) => ({
        Image: image,
        Cmd: cmd,
        Env: [`CANTUS_SECRET=${secret}`],
        Labels: labels,
        // The image ships `health`; use it rather than assuming a live process is
        // a working engine.
        Healthcheck: {
          Test: ['CMD', 'perl', '-Ilib', 'bin/cantus', 'health', '--config', configPath, '--json'],
          Interval: 15000000000,
          Timeout: 10000000000,
          StartPeriod: 5000000000,
          Retries: 3
        },
        ExposedPorts: Object.fromEntries(Object.keys(ports).map((p) => [p, {}])),
        HostConfig: {
          RestartPolicy: { Name: 'unless-stopped' },
          Mounts: mounts,
          PortBindings: ports,
          ...(network ? { NetworkMode: network } : {})
        },
        ...(network
          ? { NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: alias ? [alias] : [] } } } }
          : {})
      });

      // The endpoint port is what a device dials from the LAN, so the relay always
      // publishes it. The node reaches the relay by name and must not publish it
      // again — two containers on one host port is a start failure, not a route.
      const published = { [`${port}/udp`]: [{ HostPort: String(port) }], [`${port}/tcp`]: [{ HostPort: String(port) }] };

      const relay = await docker('POST', `/containers/create?name=${CANTUS_CONTAINERS.relay}`, {
        body: make(
          CANTUS_CONTAINERS.relay,
          ['relay', '--config', '/config/relay.json'],
          published,
          CANTUS_ALIAS,
          '/config/relay.json'
        )
      });
      await docker('POST', `/containers/${relay.json.Id}/start`);
      const relayUp = await waitForHealthy(CANTUS_CONTAINERS.relay);
      if (!relayUp.ok) throw new Error(`The Cantus relay did not come up: ${relayUp.reason}.`);

      // A node needs the relay's network to dial it; without one it would dial
      // loopback and find nothing, so it is only started when there is a network.
      if (network) {
        const node = await docker('POST', `/containers/create?name=${CANTUS_CONTAINERS.node}`, {
          body: make(
            CANTUS_CONTAINERS.node,
            ['node', '--config', '/config/node.json'],
            {},
            null,
            '/config/node.json'
          )
        });
        await docker('POST', `/containers/${node.json.Id}/start`);
        const nodeUp = await waitForHealthy(CANTUS_CONTAINERS.node);
        if (!nodeUp.ok) throw new Error(`The Cantus node did not come up: ${nodeUp.reason}.`);
      }

      const states = await cantusContainers();
      const down = states.filter((c) => !c.running && c.status !== 'missing');
      setSetting('pbx_engine_kind', 'cantus');
      setSetting('pbx_engine', 'cantus');
      if (down.length) {
        throw new Error(`Cantus started but ${down.map((c) => `${c.role} is ${c.status}`).join(', ')}.`);
      }

      installState = {
        phase: 'done',
        message: `Cantus is running: ${network ? 'relay and node' : 'relay'} on ${port}/udp+tcp. Wrote ${written.join(' and ')}. Asterisk has been stopped.${network ? '' : ' No container network is shared with this console, so no node was started.'}`,
        error: null,
        startedAt: installState.startedAt,
        finishedAt: new Date().toISOString()
      };
    } catch (err) {
      installState = {
        phase: 'error',
        message: installState.message,
        error: `${err.message}${asteriskStopped
          ? ' Asterisk was stopped before this attempt, so no engine is running now: fix the cause, then start one from this page.'
          : ''}`,
        startedAt: installState.startedAt,
        finishedAt: new Date().toISOString()
      };
    } finally {
      installRunning = null;
    }
  })();

  return { started: true };
}

/** The `docker run` pair an operator can paste when the console has no socket. */
export function cantusCommand() {
  const port = cantusPort();
  return [
    '# Cantus as this switch runs it: a relay that owns the endpoint port and one',
    '# node that dials it. Both containers need the same CANTUS_SECRET.',
    'CANTUS_DIR=/data/cantus',
    'CANTUS_SECRET=<the secret in Settings → Engine>',
    `docker run -d --name ${CANTUS_CONTAINERS.relay} --restart unless-stopped \\`,
    '  -e CANTUS_SECRET="$CANTUS_SECRET" \\',
    '  -v "$CANTUS_DIR":/config \\',
    `  -p ${port}:${port}/udp -p ${port}:${port}/tcp \\`,
    `  ${cantusImage()} relay --config /config/relay.json`,
    `docker run -d --name ${CANTUS_CONTAINERS.node} --restart unless-stopped \\`,
    '  -e CANTUS_SECRET="$CANTUS_SECRET" \\',
    '  -v "$CANTUS_DIR":/config \\',
    `  ${cantusImage()} node --config /config/node.json`
  ].join('\n');
}

/** The same two containers as a compose file. */
export function cantusCompose() {
  const port = cantusPort();
  return [
    '# Cantus installed by Asterisk Console.',
    'services:',
    '  relay:',
    `    image: ${cantusImage()}`,
    `    container_name: ${CANTUS_CONTAINERS.relay}`,
    '    restart: unless-stopped',
    '    command: ["relay", "--config", "/config/relay.json"]',
    '    environment:',
    '      CANTUS_SECRET: ${CANTUS_SECRET:?set it in Settings → Engine}',
    '    ports:',
    `      - "${port}:${port}/udp"`,
    `      - "${port}:${port}/tcp"`,
    '    volumes:',
    '      - ${CANTUS_DIR:-/data/cantus}:/config',
    '  node:',
    `    image: ${cantusImage()}`,
    `    container_name: ${CANTUS_CONTAINERS.node}`,
    '    restart: unless-stopped',
    '    command: ["node", "--config", "/config/node.json"]',
    '    environment:',
    '      CANTUS_SECRET: ${CANTUS_SECRET:?set it in Settings → Engine}',
    '    volumes:',
    '      - ${CANTUS_DIR:-/data/cantus}:/config',
    ''
  ].join('\n');
}

/** Make sure the AMI account in manager.conf matches what the console stores. */
export function syncEngineAmiAccount() {
  const cfg = settingsForEngine();
  const files = ensureManagerSecret(cfg);
  setSetting('ami_user', cfg.amiUser);
  if (!getSetting('ami_secret', '')) setSetting('ami_secret', cfg.amiSecret);
  return files;
}
