import { config } from '../config.js';
import { getSecret } from './vault.js';

/**
 * Stalwart, the mail server behind the customer mailboxes.
 *
 * One mailbox per account, named after the number the customer holds:
 *
 *   4132951200@telno.tel
 *
 * Every other number on the account is an alias of that mailbox, so a customer
 * with three DIDs still reads one inbox. The server is managed through its JMAP
 * endpoint (`POST /jmap/`, capability `urn:stalwart:jmap`), the same API its own
 * WebUI and CLI use, authenticated with an administrator's Basic credentials.
 *
 * Credentials live in the vault first, because they are service credentials and
 * an operator rotates them from Settings; the environment is the fallback.
 */

const clean = (value) => String(value ?? '').trim().replace(/\/+$/, '');

const settings = () => ({
  url: clean(getSecret('STALWART_URL') || process.env.STALWART_URL || config.mail.url),
  user: getSecret('STALWART_ADMIN_USER') || process.env.STALWART_ADMIN_USER || config.mail.adminUser,
  password: getSecret('STALWART_ADMIN_PASSWORD') || process.env.STALWART_ADMIN_PASSWORD || config.mail.adminPassword,
  domain: String(getSecret('MAILBOX_DOMAIN') || config.mail.domain || '').toLowerCase(),
});

export const configured = () => {
  const current = settings();
  return !!(current.url && current.user && current.password);
};

/** What Settings may show: never the password, not even a hint. */
export function settingsView() {
  const current = settings();
  return {
    url: current.url,
    admin: current.user,
    domain: current.domain,
    host: config.mail.host,
    webmailUrl: config.mail.webmailUrl,
    configured: configured(),
  };
}

async function jmap(methodCalls) {
  const current = settings();
  if (!current.url || !current.user || !current.password) {
    throw new Error('The Stalwart admin credentials are not set yet (Settings → Mailboxes, or the vault)');
  }
  const response = await fetch(`${current.url}/jmap/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from(`${current.user}:${current.password}`, 'utf8').toString('base64')}`,
    },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
      methodCalls: methodCalls.map(([name, args], index) => [name, args, `c${index}`]),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Stalwart rejected ${current.user} — check the admin credentials and that the account is an administrator`);
  }
  if (!response.ok) {
    throw new Error(`Stalwart answered ${response.status}: ${(await response.text().catch(() => '')).slice(0, 200)}`);
  }
  const body = await response.json();
  const results = Array.isArray(body.methodResponses) ? body.methodResponses : [];
  for (const [name, args] of results) {
    if (args?.type === 'error') {
      throw new Error(`${name} failed: ${args.description || args.error || 'unknown error'}`);
    }
    const failure = args?.notCreated || args?.notUpdated || args?.notDestroyed;
    if (failure) {
      const first = Object.values(failure)[0];
      throw new Error(first?.description || first?.type || `${name} was refused`);
    }
  }
  return results.map(([, args]) => args);
}

/** Account and domain rows, with ids that stay strings. */
async function all(kind) {
  const [result] = await jmap([[`x:${kind}/get`, { ids: null }]]);
  return (result?.list || []).map((row) => ({ ...row, id: String(row.id) }));
}

export async function testConnection() {
  const current = settings();
  const [domains] = await jmap([['x:Domain/get', { ids: null }]]);
  return {
    ok: true,
    url: current.url,
    admin: current.user,
    domains: (domains?.list || []).map((row) => row.name),
  };
}

/** The mail domain row, created once if the server does not have it. */
export async function ensureDomain(name = settings().domain) {
  const wanted = String(name || '').toLowerCase();
  if (!wanted) throw new Error('No mailbox domain is configured');
  const domains = await all('Domain');
  const found = domains.find((row) => String(row.name).toLowerCase() === wanted);
  if (found) return { id: found.id, name: found.name, created: false };
  const [result] = await jmap([
    [
      'x:Domain/set',
      {
        create: {
          new: {
            name: wanted,
            aliases: {},
            // DNS and certificates are managed where the domain's zone is, not
            // by this server; saying so keeps Stalwart from trying.
            certificateManagement: { '@type': 'Manual' },
            dnsManagement: { '@type': 'Manual' },
            subAddressing: { '@type': 'Enabled' },
          },
        },
      },
    ],
  ]);
  const created = Object.values(result?.created || {})[0];
  return { id: created ? String(created.id) : '', name: wanted, created: true };
}

export async function listAccounts() {
  return all('Account');
}

const aliasMap = (aliases) =>
  Object.fromEntries(aliases.map((alias, index) => [String(index), { name: alias.localPart, domainId: alias.domainId }]));

/**
 * A server that authenticates through an external directory (this estate's
 * Stalwart signs everyone in through Authentik) refuses to store a password for
 * an account, because the password is not its to keep. The mailbox itself can
 * still be created; only the credential is refused.
 */
const externalDirectory = (error) => /external directory|sso enabled/i.test(String(error?.message || ''));

/** An account with no credentials authenticates somewhere else. */
const credentialless = (row) => !row?.credentials || Object.keys(row.credentials || {}).length === 0;

/**
 * The mailbox for one address, with every extra number as an alias.
 *
 * Creating is idempotent: a mailbox that already exists is updated, so calling
 * this after a number was added does not make a second account.
 */
export async function ensureMailbox({ localPart, password, displayName = '', aliases = [], domainName }) {
  const domain = await ensureDomain(domainName || settings().domain);
  if (!domain.id) throw new Error(`The mail domain ${domain.name} could not be created`);
  const accounts = await listAccounts();
  const existing = accounts.find(
    (row) => String(row.name) === String(localPart) && String(row.domainId) === String(domain.id)
  );
  const aliasPayload = aliasMap(aliases.map((alias) => ({ ...alias, domainId: domain.id })));
  if (existing) {
    await jmap([['x:Account/set', { update: { [existing.id]: { aliases: aliasPayload, description: displayName || existing.description || '' } } }]]);
    return {
      id: existing.id,
      address: `${localPart}@${domain.name}`,
      created: false,
      domainId: domain.id,
      externalDirectory: credentialless(existing),
    };
  }

  const record = (withPassword) => ({
    '@type': 'User',
    name: String(localPart),
    domainId: domain.id,
    description: String(displayName || localPart).slice(0, 120),
    ...(withPassword ? { credentials: { '0': { '@type': 'Password', secret: password } } } : {}),
    aliases: aliasPayload,
    roles: { '@type': 'User' },
    permissions: { '@type': 'Inherit' },
    quotas: {},
    encryptionAtRest: { '@type': 'Disabled' },
  });

  // Try with the mailbox's own password first. When the server authenticates
  // through an external directory it refuses that, and the account is created
  // without one: the mailbox still receives mail and the identity provider is
  // what signs the customer in.
  let created;
  let sso = false;
  try {
    const [result] = await jmap([['x:Account/set', { create: { new: record(true) } }]]);
    created = Object.values(result?.created || {})[0];
  } catch (error) {
    if (!externalDirectory(error)) throw error;
    const [result] = await jmap([['x:Account/set', { create: { new: record(false) } }]]);
    created = Object.values(result?.created || {})[0];
    sso = true;
  }
  if (!created?.id) throw new Error('Stalwart did not return the new mailbox');
  return {
    id: String(created.id),
    address: `${localPart}@${domain.name}`,
    created: true,
    domainId: domain.id,
    externalDirectory: sso,
  };
}

/** Replace a mailbox's aliases. Used when a customer gains or loses a number. */
export async function setAliases(accountId, aliases, domainName = settings().domain) {
  const domain = await ensureDomain(domainName);
  await jmap([
    [
      'x:Account/set',
      {
        update: {
          [accountId]: {
            aliases: aliasMap(aliases.map((alias) => ({ ...alias, domainId: domain.id }))),
          },
        },
      },
    ],
  ]);
}

export async function removeMailbox(accountId) {
  await jmap([['x:Account/set', { destroy: [String(accountId)] }]]);
}

/**
 * What a mail client needs to know. The app password is the credential; these
 * are the settings that go beside it.
 */
export const mailClientSettings = () => ({
  host: config.mail.host,
  imapPort: 993,
  smtpPort: 587,
  webmailUrl: config.mail.webmailUrl,
});

/**
 * An app password for one device or mail app.
 *
 * The server generates the secret and returns it only here: it keeps a hash, so
 * a secret that was not recorded at creation cannot be recovered. This works on
 * an account from an external directory too, because the server checks app
 * passwords itself rather than asking the provider.
 */
export async function createAppPassword(accountId, description) {
  const [result] = await jmap([
    [
      'x:AppPassword/set',
      {
        accountId: String(accountId),
        create: {
          new: {
            '@type': 'AppPassword',
            description: String(description || 'Mail app').slice(0, 120),
            allowedIps: {},
            permissions: { '@type': 'Inherit' },
          },
        },
      },
    ],
  ]);
  const created = Object.values(result?.created || {})[0];
  if (!created?.secret) throw new Error('Stalwart did not return the app password');
  return { id: String(created.id), secret: String(created.secret) };
}

/** The app passwords on a mailbox, without their secrets: the server has none to show. */
export async function listAppPasswords(accountId) {
  const [result] = await jmap([
    ['x:AppPassword/get', { accountId: String(accountId), ids: null }],
  ]);
  return (result?.list || []).map((row) => ({
    id: String(row.id),
    description: String(row.description || ''),
    createdAt: row.createdAt || '',
    expiresAt: row.expiresAt || null,
  }));
}

/** Revoke one device's credential without touching the others. */
export async function removeAppPassword(accountId, credentialId) {
  await jmap([
    [
      'x:AppPassword/set',
      { accountId: String(accountId), destroy: [String(credentialId)] },
    ],
  ]);
}

export async function changePassword(accountId, password) {
  try {
    await jmap([
      ['x:Account/set', { update: { [accountId]: { credentials: { '0': { '@type': 'Password', secret: password } } } } }],
    ]);
  } catch (error) {
    if (externalDirectory(error)) {
      throw new Error('This mail server signs mailboxes in through the identity provider, so it keeps no local password to change');
    }
    throw error;
  }
}
