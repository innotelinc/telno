/**
 * Telno HT8022026 — registration diagnostic.
 *
 * The base station reports a per-account status code and nothing else, so "not
 * registered" cannot be explained from the device: an unknown extension, a wrong
 * password and an unreachable registrar all look alike. This module asks the
 * registrar directly, with a real REGISTER, and reports what it answered.
 *
 * Two deliberate choices:
 *
 *   1. **Expires: 0.** The probe never creates a binding, so testing a line cannot
 *      displace the registration of the handset that is using it. It authenticates,
 *      reads the answer, and leaves the registrar exactly as it was.
 *   2. **The auth ID is the username.** Asterisk (and most registrars) match the
 *      digest against the authentication username, which on this hardware is a
 *      separate field from the dialled identity — so probing with the wrong one
 *      would report a false rejection.
 *
 * The password never leaves this process: it is used to compute a digest and is not
 * echoed in any result.
 */
import crypto from 'node:crypto';
import dgram from 'node:dgram';

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
const randomTag = () => crypto.randomBytes(6).toString('hex');

/** Parse `key=value, key="value"` out of a WWW-Authenticate header. */
function parseChallenge(header) {
  const params = {};
  for (const match of header.matchAll(/([a-z_]+)\s*=\s*"?([^",]*)"?/gi)) {
    params[match[1].toLowerCase()] = match[2];
  }
  return params;
}

function digestHeader({ challenge, method, uri, username, password }) {
  const params = parseChallenge(challenge);
  if (!params.realm || !params.nonce) return null;

  const qop = params.qop?.split(',')[0]?.trim();
  const cnonce = randomTag();
  const nc = '00000001';
  const ha1 = md5(`${username}:${params.realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = qop
    ? md5(`${ha1}:${params.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : md5(`${ha1}:${params.nonce}:${ha2}`);

  const fields = [
    `username="${username}"`,
    `realm="${params.realm}"`,
    `nonce="${params.nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
    `algorithm=MD5`,
  ];
  if (qop) fields.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (params.opaque) fields.push(`opaque="${params.opaque}"`);
  return { header: `Digest ${fields.join(', ')}`, realm: params.realm, qop: qop ?? '' };
}

/** What a status code means for an operator, in their language. */
function explain({ code, authenticated, realm, product }) {
  const where = product ? `the registrar (${product})` : 'the registrar';
  if (code === 200) {
    return {
      verdict: 'accepted',
      message: 'The registrar accepted these credentials.',
    };
  }
  if (code === 401 && authenticated) {
    return {
      verdict: 'rejected',
      message: `The registrar refused the password for this auth ID. It answered the challenge but did not accept the digest, so either the extension is unknown to ${where} or its secret is different.${realm === 'asterisk' ? ' Asterisk runs with alwaysauthreject, so an unknown extension and a wrong password both look exactly like this.' : ''}`,
    };
  }
  if (code === 401) {
    return {
      verdict: 'rejected',
      message: 'The registrar demands authentication and the digest could not be answered — check that a password is set on this line.',
    };
  }
  if (code === 403) {
    return {
      verdict: 'rejected',
      message: 'The registrar recognised the request and forbade it (403). The extension exists but is not allowed to register from here.',
    };
  }
  if (code === 404) {
    return {
      verdict: 'rejected',
      message: 'The registrar does not know this extension (404).',
    };
  }
  if (code === 405 || code === 501) {
    return {
      verdict: 'refused',
      message: `The registrar answered ${code}: it does not accept registrations from this address.`,
    };
  }
  return {
    verdict: 'unexpected',
    message: `The registrar answered ${code}, which this diagnostic does not interpret.`,
  };
}

/**
 * Register once, with zero expiry, and report what came back.
 *
 * Resolves to a plain object; it does not throw for a rejection, because a
 * rejection is a result. It throws only when the probe cannot be attempted.
 */
export async function probeRegistration({
  user,
  authId,
  password,
  server,
  port = 5060,
  transport = 'udp',
  timeoutMs = 6000,
} = {}) {
  const started = Date.now();
  const username = String(authId || user || '').trim();
  const target = String(server || '').trim();

  if (!target) throw Object.assign(new Error('This line has no SIP server to test against.'), { status: 400, code: 'no_server' });
  if (!username) throw Object.assign(new Error('This line has no auth ID to test with.'), { status: 400, code: 'no_user' });
  if (transport !== 'udp') {
    return {
      status: 'unsupported',
      verdict: 'unsupported',
      message: `This diagnostic speaks UDP only; the line uses ${transport}. Test it with a handset instead.`,
      server: target,
      port,
      user: String(user ?? ''),
      username,
      durationMs: Date.now() - started,
    };
  }

  const socket = dgram.createSocket('udp4');
  const calls = [];

  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(port, target, () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    socket.close();
    throw Object.assign(
      new Error(`Could not open a socket to ${target}:${port} — ${error.message}`),
      { status: 502, code: 'socket', detail: error.code ?? '' }
    );
  }

  // The address this machine reaches the registrar from, used in Via and Contact.
  const localAddress = socket.address().address;
  const localPort = socket.address().port;
  const contact = `sip:${username}@${localAddress}:${localPort}`;
  const uri = `sip:${target}`;
  const callId = `${randomTag()}@${localAddress}`;
  const fromTag = randomTag();

  const build = ({ authorization, cseq }) => {
    const lines = [
      `REGISTER ${uri} SIP/2.0`,
      `Via: SIP/2.0/UDP ${localAddress}:${localPort};branch=z9hG4bK${randomTag()};rport`,
      `Max-Forwards: 70`,
      `From: <sip:${user || username}@${target}>;tag=${fromTag}`,
      `To: <sip:${user || username}@${target}>`,
      `Call-ID: ${callId}`,
      `CSeq: ${cseq} REGISTER`,
      `Contact: <${contact}>;expires=0`,
      `Expires: 0`,
      `User-Agent: Telno HT8022026 registration diagnostic`,
    ];
    if (authorization) lines.push(`Authorization: ${authorization}`);
    lines.push('Content-Length: 0', '', '');
    return lines.join('\r\n');
  };

  const exchange = (payload) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      const onMessage = (msg) => {
        clearTimeout(timer);
        socket.removeListener('message', onMessage);
        resolve(msg.toString('utf8'));
      };
      socket.once('message', onMessage);
      socket.send(Buffer.from(payload), (error) => {
        if (error) {
          clearTimeout(timer);
          socket.removeListener('message', onMessage);
          resolve(null);
        }
      });
    });

  const readAnswer = (text) => {
    const code = Number(/^SIP\/2\.0\s+(\d{3})/.exec(text)?.[1] ?? 0);
    const challenge = /^WWW-Authenticate:\s*(.+)$/im.exec(text)?.[1] ?? '';
    const product = /^Server:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? '';
    const warning = /^(?:Warning|Reason):\s*(.+)$/im.exec(text)?.[1]?.trim() ?? '';
    return { code, challenge, product, warning };
  };

  try {
    const first = await exchange(build({ cseq: 1 }));
    if (!first) {
      return {
        status: 'no_answer',
        verdict: 'no_answer',
        message: `Nothing answered at ${target}:${port} over ${transport}. Either the registrar is down, filtered on this network, or not listening for registrations there.`,
        server: target,
        port,
        user: String(user ?? ''),
        username,
        attempts: [],
        durationMs: Date.now() - started,
      };
    }

    const firstAnswer = readAnswer(first);
    const attempts = [{ step: 'unauthenticated', code: firstAnswer.code }];

    if (firstAnswer.code === 200) {
      const explained = explain({ code: 200, realm: '', product: firstAnswer.product });
      return {
        status: 'accepted',
        ...explained,
        server: target,
        port,
        user: String(user ?? ''),
        username,
        product: firstAnswer.product,
        attempts,
        note: 'The registrar accepted the request without asking for a password — it does not require authentication for this line.',
        durationMs: Date.now() - started,
      };
    }

    if (!firstAnswer.challenge || firstAnswer.code !== 401) {
      const explained = explain({ code: firstAnswer.code, authenticated: false, realm: '', product: firstAnswer.product });
      return {
        status: 'answered',
        ...explained,
        server: target,
        port,
        user: String(user ?? ''),
        username,
        product: firstAnswer.product,
        warning: firstAnswer.warning,
        attempts,
        durationMs: Date.now() - started,
      };
    }

    // A challenge: answer it. A second 401 means the digest was refused.
    const digest = password
      ? digestHeader({ challenge: firstAnswer.challenge, method: 'REGISTER', uri, username, password })
      : null;

    if (!digest) {
      return {
        status: 'challenged',
        verdict: 'needs_password',
        message: password
          ? 'The registrar asked for authentication with a challenge this diagnostic could not answer.'
          : 'The registrar asked for authentication, but this line has no password to answer with.',
        server: target,
        port,
        user: String(user ?? ''),
        username,
        product: firstAnswer.product,
        realm: parseChallenge(firstAnswer.challenge).realm ?? '',
        attempts,
        durationMs: Date.now() - started,
      };
    }

    const second = await exchange(build({ authorization: digest.header, cseq: 2 }));
    if (!second) {
      return {
        status: 'no_answer',
        verdict: 'no_answer',
        message: 'The registrar challenged, then did not answer the authenticated request.',
        server: target,
        port,
        user: String(user ?? ''),
        username,
        realm: digest.realm,
        product: firstAnswer.product,
        attempts,
        durationMs: Date.now() - started,
      };
    }

    const secondAnswer = readAnswer(second);
    attempts.push({ step: 'authenticated', code: secondAnswer.code });
    const explained = explain({
      code: secondAnswer.code,
      authenticated: true,
      realm: digest.realm,
      product: secondAnswer.product || firstAnswer.product,
    });

    return {
      status: secondAnswer.code === 200 ? 'accepted' : 'answered',
      ...explained,
      server: target,
      port,
      user: String(user ?? ''),
      username,
      realm: digest.realm,
      product: secondAnswer.product || firstAnswer.product,
      warning: secondAnswer.warning,
      attempts,
      durationMs: Date.now() - started,
    };
  } finally {
    socket.close();
  }
}
