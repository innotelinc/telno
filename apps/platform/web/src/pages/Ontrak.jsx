import { useEffect, useState } from 'react';
import { api } from '../api.js';
import {
  Badge,
  Button,
  Card,
  Empty,
  Icon,
  Input,
  Loading,
  PageHeader,
  Select,
  Stat,
  Tabs,
  Textarea,
  useToast,
} from '../ui.jsx';

/**
 * OnTrak, inside this console.
 *
 * The portal at ontrak.technology stays the front door and the place a person
 * is created. What an operator needed next to the switch was the rest of it: is
 * the portal answering, who holds which role, and what has been written down.
 * This page reads all three and — for the administrator named in the
 * call-history policy — makes the same role and active change the portal's
 * people page makes, recording it in the evidence ledger as well as the audit
 * trail.
 */

const TABS = [
  { value: 'portal', label: 'Portal', icon: 'globe' },
  { value: 'access', label: 'Access', icon: 'users' },
  { value: 'evidence', label: 'Evidence', icon: 'shield' },
];

const KINDS = ['evidence', 'identity', 'incident', 'change', 'note'];
const ROLE_TONE = { ADMIN: 'success', SYSADMIN: 'info', TECHNICIAN: 'info', ANALYST: 'info', INSTRUCTOR: 'neutral', STUDENT: 'neutral' };
const STATE_TONE = { up: 'success', 'sign-in': 'warning', down: 'danger' };
const STATE_LABEL = { up: 'Answering', 'sign-in': 'Sign-in gate', down: 'Unreachable' };
const STATE_DOT = { up: 'live', 'sign-in': 'warn', down: 'down' };
const BLANK = { kind: 'evidence', subject: '', summary: '' };

const when = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};

export default function Ontrak() {
  const toast = useToast();
  const [tab, setTab] = useState('portal');
  const [status, setStatus] = useState(null);
  const [accounts, setAccounts] = useState({ items: [], reason: '' });
  const [hosts, setHosts] = useState({ items: [], reason: '' });
  const [evidence, setEvidence] = useState({ items: [], chain: null, reason: '' });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState(BLANK);
  const [inventory, setInventory] = useState(null);

  const load = async () => {
    const [overview, access, network, ledger] = await Promise.all([
      api.get('/ontrak').catch((err) => ({ error: err.message })),
      api.get('/ontrak/accounts').catch((err) => ({ items: [], reason: err.message })),
      api.get('/ontrak/hosts').catch((err) => ({ items: [], reason: err.message })),
      api.get('/ontrak/evidence').catch((err) => ({ items: [], chain: null, reason: err.message })),
    ]);
    setStatus(overview);
    setAccounts(access);
    setHosts(network);
    setEvidence(ledger);
    setLoading(false);
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const canWrite = !!status?.canWrite;
  const portal = status?.portal?.data;
  const sync = status?.sync?.data;
  const continuum = status?.continuum?.data;
  const chain = continuum?.chain || evidence.chain;
  const admins = accounts.items.filter((account) => account.role === 'ADMIN' && account.active).length;
  // OnTrak's local accounts have no display name of their own, so the row would
  // read "admin / admin". Show the second line only when it adds something.
  const subtitleOf = (account) =>
    account.displayName && account.displayName !== account.username ? account.displayName : account.username;
  // A column of dashes is worse than no column: Sync does not report a status
  // for every deployment, so the column is drawn only when it has content.
  const anyHostStatus = hosts.items.some((host) => host.status);

  const changeRole = async (account, role) => {
    if (role === account.role) return;
    if (!window.confirm(`Change ${account.username} from ${account.role} to ${role} in OnTrak?`)) return;
    setBusy(`role:${account.id}`);
    try {
      const data = await api.put(`/ontrak/accounts/${account.id}`, { role });
      setAccounts((current) => ({
        ...current,
        items: current.items.map((item) => (item.id === account.id ? data.account : item)),
      }));
      toast.success(
        'Role changed',
        data.evidenced
          ? `${data.account.username} is ${data.account.role}; the change is in the evidence ledger.`
          : `${data.account.username} is ${data.account.role}. The ledger was not written: ${data.evidenceNote}`
      );
    } catch (err) {
      toast.error('OnTrak refused the change', err.message);
    } finally {
      setBusy('');
    }
  };

  const setActive = async (account, active) => {
    const verb = active ? 'Enable' : 'Disable';
    if (!window.confirm(`${verb} ${account.username} in OnTrak?`)) return;
    setBusy(`active:${account.id}`);
    try {
      const data = await api.put(`/ontrak/accounts/${account.id}`, { active });
      setAccounts((current) => ({
        ...current,
        items: current.items.map((item) => (item.id === account.id ? data.account : item)),
      }));
      toast.success(
        `${verb}d`,
        data.evidenced
          ? `${data.account.username} is ${data.account.active ? 'active' : 'inactive'}; recorded in the ledger.`
          : `${data.account.username} is ${data.account.active ? 'active' : 'inactive'}. The ledger was not written: ${data.evidenceNote}`
      );
    } catch (err) {
      toast.error(`OnTrak refused the ${active ? 'enable' : 'disable'}`, err.message);
    } finally {
      setBusy('');
    }
  };

  const readInventory = async () => {
    setBusy('inventory-read');
    try {
      const snapshot = await api.get('/ontrak/inventory');
      setInventory(snapshot);
      toast.success(
        'Inventory read',
        `${snapshot.counts.hosts} hosts, ${snapshot.counts.targets} targets, ${snapshot.counts.findings} findings.`
      );
    } catch (err) {
      toast.error('Could not read the inventory', err.message);
    } finally {
      setBusy('');
    }
  };

  const recordInventory = async () => {
    if (
      !window.confirm(
        'Read the OnTrak estate through Sync and append the summary to the evidence ledger? Nothing on the .21 instance is written.'
      )
    )
      return;
    setBusy('inventory');
    try {
      const data = await api.post('/ontrak/inventory', {});
      setInventory(data.snapshot);
      toast.success(
        'Inventory recorded',
        data.evidenced ? 'The snapshot is in the evidence ledger.' : `Not in the ledger: ${data.evidenceNote}`
      );
      const ledger = await api.get('/ontrak/evidence').catch(() => null);
      if (ledger) setEvidence(ledger);
    } catch (err) {
      toast.error('Could not record the inventory', err.message);
    } finally {
      setBusy('');
    }
  };

  const append = async () => {
    setBusy('evidence');
    try {
      const data = await api.post('/ontrak/evidence', form);
      setEvidence((current) => ({
        chain: data.chain || current.chain,
        reason: '',
        items: [data.entry, ...(current.items || [])].filter(Boolean).slice(0, 50),
      }));
      setForm(BLANK);
      toast.success('Evidence recorded', 'The entry commits to the hash of the one before it.');
    } catch (err) {
      toast.error('Could not write the evidence', err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <PageHeader
        title="OnTrak"
        subtitle="The portal, its account table and the evidence ledger — read here, written here when the administrator is named"
        actions={
          // Wraps because the strip plus two buttons is wider than a phone: the
          // header's action area is already narrow, and a nowrap row inside it
          // would still set the page's width.
          <div className="row wrap" style={{ gap: 8 }}>
            <Tabs tabs={TABS} value={tab} onChange={setTab} label="OnTrak view" />
            <Button icon="refresh" onClick={load} aria-label="Reload OnTrak">
              Reload
            </Button>
            {status?.portalUrl ? (
              <Button
                variant="primary"
                icon="external"
                onClick={() => window.open(status.portalUrl, '_blank', 'noopener')}
              >
                Open portal
              </Button>
            ) : null}
          </div>
        }
      />

      <div className="grid stats">
        <Stat
          label="Portal"
          value={portal ? STATE_LABEL[portal.state] || 'Unknown' : '—'}
          foot={portal?.statusCode ? `HTTP ${portal.statusCode} · ${portal.latencyMs} ms` : status?.portal?.reason || 'Not checked'}
          tone={portal?.state === 'down' ? 'var(--danger)' : portal?.state === 'sign-in' ? 'var(--warning)' : undefined}
        />
        <Stat
          label="OnTrak Sync"
          value={sync ? sync.status : '—'}
          foot={sync ? `${sync.hostsConfigured} host${sync.hostsConfigured === 1 ? '' : 's'} · scheduler ${sync.scheduler ? 'on' : 'off'}` : status?.sync?.reason || 'Not checked'}
        />
        <Stat
          label="Accounts"
          value={status?.tokenSet ? accounts.items.length : '—'}
          foot={status?.tokenSet ? `${admins} active admin${admins === 1 ? '' : 's'}` : 'No service token'}
          tone={status?.tokenSet && !admins ? 'var(--danger)' : undefined}
        />
        <Stat
          label="Evidence"
          value={continuum ? continuum.entries : evidence.items.length || '—'}
          foot={chain ? (chain.valid ? 'Chain verified' : `Broken at ${chain.brokenAt}`) : 'No ledger staged'}
          tone={chain && !chain.valid ? 'var(--danger)' : undefined}
        />
      </div>

      {loading ? <Card><Loading rows={4} /></Card> : null}

      {!loading && tab === 'portal' ? (
        <>
          <Card
            title="The portal"
            subtitle="ontrak.technology is the family's front door; this console reads it without becoming a second one"
          >
            <div className="stack">
              <div className="row wrap" style={{ gap: 10 }}>
                {portal ? (
                  <Badge tone={STATE_TONE[portal.state] || 'neutral'} dot={STATE_DOT[portal.state]}>
                    {STATE_LABEL[portal.state] || 'Unknown'}
                  </Badge>
                ) : null}
                <span className="tiny mono dim">{status?.portalUrl}</span>
                {portal?.redirect ? <span className="tiny dim">→ {portal.redirect}</span> : null}
              </div>
              <p className="tiny dim" style={{ margin: 0 }}>
                The status check asks the portal&apos;s public /health route, so the sign-in gate does not
                block it. The account table and the Network&apos;s hosts come from OnTrak Sync, the same
                authority the portal itself uses, with a token held on this server and never sent to a
                browser.
              </p>
              {status?.sync?.reason ? (
                <p className="tiny" style={{ margin: 0, color: 'var(--warning)' }}>
                  {status.sync.reason}
                </p>
              ) : null}
            </div>
          </Card>

          <Card
            title="Network hosts"
            subtitle="What OnTrak Sync reports for the hosts it scans"
            bodyClass="tight"
          >
            {hosts.items.length ? (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Host</th>
                      <th>Address</th>
                      <th>Platform</th>
                      {anyHostStatus ? <th>Status</th> : null}
                      <th>Last seen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {hosts.items.map((host) => (
                      <tr key={host.name}>
                        <td className="tiny mono">{host.name || '—'}</td>
                        <td className="tiny mono dim">{host.address || '—'}</td>
                        <td className="tiny dim">{host.os || '—'}</td>
                        {anyHostStatus ? (
                          <td>{host.status ? <Badge tone="neutral">{host.status}</Badge> : <span className="tiny dim">—</span>}</td>
                        ) : null}
                        <td className="tiny dim nowrap">{when(host.lastSeen)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div style={{ padding: 16 }}>
                <Empty icon="server" title={hosts.reason ? 'Hosts are not readable yet' : 'No hosts reported'}>
                  {hosts.reason || 'OnTrak Sync answered with an empty host list.'}
                </Empty>
              </div>
            )}
          </Card>
        </>
      ) : null}

      {!loading && tab === 'access' ? (
        <Card
          title="Accounts"
          subtitle="One role vocabulary across the family; the portal decides where a person lands, each product decides what they may do"
          bodyClass="tight"
          actions={
            <Badge tone={canWrite ? 'success' : 'neutral'} dot={canWrite ? 'live' : undefined}>
              {canWrite ? 'You may change these' : 'Read only'}
            </Badge>
          }
        >
          {!status?.tokenSet ? (
            <div style={{ padding: 16 }}>
              <Empty icon="key" title="No OnTrak service token on this deployment">
                Save the portal's deployment token as <span className="mono">ONTRAK_SYNC_API_TOKEN</span> in Settings —
                the vault takes effect on the next request, with no restart — or set it in the container's environment.
                Until then this page can show the portal's health but not the account table.
              </Empty>
            </div>
          ) : accounts.items.length ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Email</th>
                    <th>Role</th>
                    <th>State</th>
                    <th className="align-right">Change</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.items.map((account) => (
                    <tr key={account.id}>
                      <td>
                        <div className="stack" style={{ gap: 0 }}>
                          <span className="tiny mono">{account.username}</span>
                          {subtitleOf(account) !== account.username ? (
                            <span className="tiny dim">{subtitleOf(account)}</span>
                          ) : null}
                        </div>
                      </td>
                      <td className="tiny dim">{account.email || '—'}</td>
                      <td>
                        {canWrite ? (
                          <Select
                            value={account.role}
                            disabled={busy === `role:${account.id}`}
                            aria-label={`Role for ${account.username}`}
                            style={{ width: 140 }}
                            onChange={(event) => changeRole(account, event.target.value)}
                          >
                            {status.roles.map((role) => (
                              <option key={role} value={role}>{role}</option>
                            ))}
                          </Select>
                        ) : (
                          <Badge tone={ROLE_TONE[account.role] || 'neutral'}>{account.role || '—'}</Badge>
                        )}
                      </td>
                      <td>
                        <Badge tone={account.active ? 'success' : 'danger'} dot={account.active ? 'live' : 'down'}>
                          {account.active ? 'active' : 'disabled'}
                        </Badge>
                      </td>
                      <td className="align-right">
                        {canWrite ? (
                          <Button
                            size="sm"
                            variant={account.active ? 'danger' : ''}
                            loading={busy === `active:${account.id}`}
                            onClick={() => setActive(account, !account.active)}
                          >
                            {account.active ? 'Disable' : 'Enable'}
                          </Button>
                        ) : (
                          <span className="tiny dim">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div style={{ padding: 16 }}>
              <Empty icon="users" title="No accounts returned">
                {accounts.reason || 'OnTrak Sync answered with an empty account table.'}
              </Empty>
            </div>
          )}
          <p className="tiny dim" style={{ padding: '10px 16px', margin: 0 }}>
            A role or status change is made with the portal's own service token, audited here, and appended to the
            evidence ledger when one is staged. OnTrak refuses to demote or switch off the last active
            administrator, and that refusal is shown verbatim rather than translated.
          </p>
        </Card>
      ) : null}

      {!loading && tab === 'evidence' ? (
        <>
          <Card
            title="Read-only inventory"
            subtitle="Pass 1 of the staged upgrade: the estate as OnTrak Sync reports it, recorded without writing to the .21 instance"
          >
            <div className="stack">
              {inventory ? (
                <div className="grid stats">
                  <Stat label="Hosts" value={inventory.counts.hosts} foot={`${inventory.counts.reachable} reachable`} />
                  <Stat label="Targets" value={inventory.counts.targets} foot={`${inventory.counts.unscanned} unscanned`} />
                  <Stat
                    label="Findings"
                    value={inventory.counts.findings}
                    foot={`${inventory.counts.failed} failed · ${inventory.counts.staleFailures} stale`}
                    tone={inventory.counts.failed ? 'var(--warning)' : undefined}
                  />
                  <Stat label="Approvals" value={inventory.counts.pending} foot={`${inventory.counts.approved} standing`} />
                </div>
              ) : null}
              <div className="row wrap" style={{ gap: 8 }}>
                <Button icon="refresh" loading={busy === 'inventory-read'} onClick={readInventory}>
                  Read inventory
                </Button>
                <Button
                  variant="primary"
                  icon="shield"
                  loading={busy === 'inventory'}
                  disabled={!canWrite}
                  onClick={recordInventory}
                >
                  Read and record
                </Button>
                <span className="tiny dim">
                  {inventory ? `Read ${when(inventory.generatedAt)} · ${inventory.source}` : 'Nothing read this session'}
                </span>
              </div>
              <p className="tiny dim" style={{ margin: 0 }}>
                Four GETs — summary, hosts, targets, findings — and one ledger entry. The .21 instance is not
                written to, and its database is not touched: this is the inventory step the staged upgrade asks
                for, done through the API the portal already uses.
              </p>
            </div>
          </Card>

          <Card
            title="Evidence ledger"
            subtitle="Every entry commits to the hash of the one before it, so a removed or edited row is detectable"
            actions={
              chain ? (
                <Badge tone={chain.valid ? 'success' : 'danger'} dot={chain.valid ? 'live' : 'down'}>
                  {chain.valid ? 'Chain verified' : `Broken at ${chain.brokenAt}`}
                </Badge>
              ) : (
                <Badge tone="warning">Not staged</Badge>
              )
            }
            bodyClass="tight"
          >
            {evidence.items.length ? (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Kind</th>
                      <th>Subject</th>
                      <th>Summary</th>
                      <th>Actor</th>
                      <th>When</th>
                    </tr>
                  </thead>
                  <tbody>
                    {evidence.items.map((entry) => (
                      <tr key={entry.id || `${entry.seq}-${entry.hash}`}>
                        <td className="tiny mono dim">{entry.seq}</td>
                        <td><Badge tone="neutral">{entry.kind}</Badge></td>
                        <td className="tiny mono">{entry.subject}</td>
                        <td className="tiny">{entry.summary}</td>
                        <td className="tiny dim">{entry.actor}</td>
                        <td className="tiny dim nowrap">{when(entry.at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div style={{ padding: 16 }}>
                <Empty icon="shield" title={evidence.reason ? 'No ledger to read' : 'The ledger is empty'}>
                  {evidence.reason || 'Nothing has been written yet.'}
                </Empty>
              </div>
            )}
          </Card>

          <Card
            title="Record something"
            subtitle={
              canWrite
                ? 'An append, never an edit: the previous entry stays exactly where it is'
                : 'Only the administrator named in the call-history policy may write evidence'
            }
          >
            <div className="stack">
              <div className="grid two">
                <Select label="Kind" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} disabled={!canWrite}>
                  {KINDS.map((kind) => (
                    <option key={kind} value={kind}>{kind}</option>
                  ))}
                </Select>
                <Input
                  label="Subject"
                  value={form.subject}
                  onChange={(e) => setForm({ ...form, subject: e.target.value })}
                  placeholder="ontrak:host:lab-01"
                  disabled={!canWrite}
                  hint="What this is about: a host, a site, an account, a call."
                />
              </div>
              <Textarea
                label="Summary"
                rows={3}
                value={form.summary}
                onChange={(e) => setForm({ ...form, summary: e.target.value })}
                placeholder="What happened, who decided it, and what was left in place."
                disabled={!canWrite}
              />
              <div className="row" style={{ gap: 8 }}>
                <Button
                  variant="primary"
                  icon="shield"
                  loading={busy === 'evidence'}
                  disabled={!canWrite || form.subject.trim().length < 2 || form.summary.trim().length < 4}
                  onClick={append}
                >
                  Append evidence
                </Button>
                <span className="tiny dim">
                  {continuum?.writable
                    ? `Writing to ${status?.continuumUrl}`
                    : 'No ledger is configured; set ONTRAK_CONTINUUM_URL and ONTRAK_CONTINUUM_KEY.'}
                </span>
              </div>
            </div>
          </Card>
        </>
      ) : null}

      {!loading && status?.error ? (
        <Card>
          <Empty icon="alert" title="OnTrak could not be read">
            {status.error}
          </Empty>
        </Card>
      ) : null}

      {!loading && tab === 'portal' && status?.continuum?.reason ? (
        <Card title="Ledger" subtitle="The evidence side of the same deployment">
          <div className="row wrap" style={{ gap: 8 }}>
            <Icon name="alert" size={15} />
            <span className="tiny dim">{status.continuum.reason}</span>
          </div>
        </Card>
      ) : null}
    </>
  );
}
