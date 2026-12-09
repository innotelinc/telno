import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { getSecret } from './vault.js';
import { sendEmail } from './channels.js';

/**
 * Mail for the voice agent, through Oasis (the Loomix/Stalwart mail server)
 * whenever it is configured.
 *
 *   OASIS_SMTP_URL = smtp://agent@telno.services:app-password@mail.innotel.us:587
 *   (or smtps://…:465 for implicit TLS)
 *
 * The vault wins over the environment, like every other credential here, and
 * SMTP_URL is the existing fallback. Deliberately no dependency: a submission
 * client is a greeting, EHLO, optional STARTTLS, AUTH and DATA, which is less
 * code than keeping nodemailer patched.
 *
 * If Oasis is configured but refuses the message, the configured transactional
 * provider is tried so a caller's request is not lost; the result says which
 * provider delivered and why Oasis failed.
 */

const NAME_FROM = 'Telno';

const smtpUrl = () =>
  getSecret('OASIS_SMTP_URL') || process.env.OASIS_SMTP_URL || config.notify.smtpUrl || '';

export const oasisConfigured = () => !!smtpUrl();

function parseSmtpUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new Error('OASIS_SMTP_URL is not a valid URL');
  }
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') {
    throw new Error('OASIS_SMTP_URL must start with smtp:// or smtps://');
  }
  const secure = url.protocol === 'smtps:';
  const host = url.hostname;
  if (!host) throw new Error('OASIS_SMTP_URL has no host');
  return {
    host,
    port: Number(url.port) || (secure ? 465 : 587),
    secure,
    user: decodeURIComponent(url.username || ''),
    pass: decodeURIComponent(url.password || ''),
    from: url.searchParams.get('from') || '',
  };
}

class LineReader {
  constructor() {
    this.buffer = '';
    this.waiter = null;
    this.error = null;
  }

  push(chunk) {
    this.buffer += chunk;
    this.flush();
  }

  fail(error) {
    if (this.error) return;
    this.error = error;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(error);
    }
  }

  flush() {
    if (!this.waiter) return;
    const index = this.buffer.indexOf('\n');
    if (index < 0) return;
    const line = this.buffer.slice(0, index).replace(/\r$/, '');
    this.buffer = this.buffer.slice(index + 1);
    const waiter = this.waiter;
    this.waiter = null;
    waiter.resolve(line);
  }

  line() {
    if (this.error) return Promise.reject(this.error);
    const index = this.buffer.indexOf('\n');
    if (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      return Promise.resolve(line);
    }
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }
}

function attach(socket, reader, timeoutMs) {
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => reader.push(chunk));
  socket.on('error', (error) => reader.fail(error));
  socket.on('close', () => reader.fail(new Error('SMTP connection closed')));
  socket.setTimeout(timeoutMs, () => reader.fail(new Error('SMTP timed out')));
}

async function openSocket({ host, port, secure }, timeoutMs) {
  const socket = secure
    ? tls.connect({ host, port, servername: host })
    : net.connect({ host, port });
  socket.setTimeout(timeoutMs);
  await once(socket, secure ? 'secureConnect' : 'connect');
  return socket;
}

/** RFC 5322 header value: no newlines, and non-ASCII is encoded, not raw. */
const headerValue = (value) => {
  const clean = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  return /^[\x20-\x7E]*$/.test(clean)
    ? clean
    : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
};

function messageBody({ from, to, subject, text, replyTo }) {
  const host = from.split('@')[1] || 'telno.services';
  const encoded = Buffer.from(String(text), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: ${NAME_FROM} <${from}>`,
    `To: ${to}`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${headerValue(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@${host}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    encoded.trimEnd(),
  ].join('\r\n');
}

/**
 * One message over SMTP submission. Throws with the server's own reply text,
 * so an operator sees "authentication failed" rather than a bare timeout.
 */
async function sendViaOasis({ from, to, subject, text, replyTo }, options = {}) {
  const connection = parseSmtpUrl(options.url || smtpUrl());
  const timeoutMs = options.timeoutMs || 15_000;
  let socket = await openSocket(connection, timeoutMs);
  const reader = new LineReader();
  attach(socket, reader, timeoutMs);

  const reply = async () => {
    const first = await reader.line();
    const lines = [first];
    const code = Number(first.slice(0, 3));
    if (/^\d{3}-/.test(first)) {
      for (;;) {
        const line = await reader.line();
        lines.push(line);
        if (/^\d{3} /.test(line)) break;
      }
    }
    return { code, text: lines.join('\n') };
  };

  const expect = async (codes, step) => {
    const response = await reply();
    if (!codes.includes(response.code)) {
      throw new Error(`Oasis SMTP ${step} failed: ${response.text}`);
    }
    return response;
  };

  const command = async (line, codes, step) => {
    socket.write(`${line}\r\n`);
    return expect(codes, step);
  };

  const ehlo = async () => {
    const response = await command('EHLO telno.services', [250], 'EHLO');
    return response.text;
  };

  try {
    await expect([220], 'greeting');
    let capabilities = await ehlo();

    if (!connection.secure && /STARTTLS/i.test(capabilities)) {
      await command('STARTTLS', [220], 'STARTTLS');
      socket.removeAllListeners();
      const secureSocket = tls.connect({ socket, servername: connection.host });
      secureSocket.setTimeout(timeoutMs);
      await once(secureSocket, 'secureConnect');
      socket = secureSocket;
      attach(socket, reader, timeoutMs);
      capabilities = await ehlo();
    }

    if (connection.user) {
      if (/AUTH[^\n]*PLAIN/i.test(capabilities)) {
        const token = Buffer.from(`\0${connection.user}\0${connection.pass}`, 'utf8').toString('base64');
        await command(`AUTH PLAIN ${token}`, [235], 'AUTH');
      } else {
        await command('AUTH LOGIN', [334], 'AUTH LOGIN');
        await command(Buffer.from(connection.user, 'utf8').toString('base64'), [334], 'username');
        await command(Buffer.from(connection.pass, 'utf8').toString('base64'), [235], 'password');
      }
    }

    const envelopeFrom = from || connection.from || connection.user;
    if (!envelopeFrom) throw new Error('Oasis SMTP has no From address');

    await command(`MAIL FROM:<${envelopeFrom}>`, [250], 'MAIL FROM');
    await command(`RCPT TO:<${String(to).replace(/[\r\n<>]/g, '')}>`, [250, 251], 'RCPT TO');
    await command('DATA', [354], 'DATA');
    socket.write(`${messageBody({ from: envelopeFrom, to, subject, text, replyTo })}\r\n.\r\n`);
    await expect([250], 'message body');
    socket.write('QUIT\r\n');
    await reader.line().catch(() => null);
    return { delivered: true, provider: 'oasis' };
  } finally {
    socket.destroy();
  }
}

/**
 * Send one message for the voice agent. Oasis first; the configured
 * transactional provider is the fallback so a request still reaches a person.
 */
export async function sendAgentMail({ to, subject, text, replyTo, from }) {
  const url = smtpUrl();
  if (url) {
    try {
      const result = await sendViaOasis({
        from: from || getSecret('AGENT_MAIL_FROM') || process.env.AGENT_MAIL_FROM || '',
        to,
        subject,
        text,
        replyTo,
      });
      return result;
    } catch (error) {
      const fallback = await sendEmail({ to, subject, text });
      if (fallback.delivered) {
        return { ...fallback, oasisError: error.message };
      }
      return {
        delivered: false,
        provider: 'oasis',
        error: error.message,
        fallbackError: fallback.error || '',
      };
    }
  }

  const result = await sendEmail({ to, subject, text });
  return { ...result, provider: result.delivered ? result.provider : 'none' };
}
