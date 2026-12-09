import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Badge, Button, Card, Empty, Input, Loading, PageHeader, useToast } from '../ui.jsx';

/**
 * Customer mailboxes, and the Stalwart server that holds them.
 *
 * A mailbox is created automatically when a number is assigned, so this page is
 * mostly a ledger: which addresses the server accepted, which are waiting for
 * credentials, and which customers chose their own email. The connection form
 * is here because the admin API credential lives in the vault, not in the
 * image — one operator enters it once.
 */

const toneFor = (status) =>
  status === 'active' ? 'success' : status === 'error' ? 'danger' : status === 'none' ? 'neutral' : 'warning';

const labelFor = (status) =>
  status === 'active'
    ? 'Active'
    : status === 'error'
      ? 'Needs attention'
      : status === 'none'
        ? 'Opted out'
        : 'Pending';

/** Will the customer get in, and how many mail apps already have a password. */
function SignInCell({ signIn }) {
  if (!signIn?.checked) return <span className="tiny dim">—</span>;
  return (
    <>
      <Badge tone={signIn.ready ? 'success' : signIn.identity ? 'warning' : 'neutral'}>
        {signIn.ready ? 'Sign-in ready' : signIn.identity ? 'Not in Mail group' : 'No sign-in'}
      </Badge>
      <div className="tiny dim">
        {signIn.appPasswords
          ? `${signIn.appPasswords} app password${signIn.appPasswords === 1 ? '' : 's'}`
          : 'No app passwords'}
      </div>
      {signIn.error ? (
        <div className="tiny dim" style={{ maxWidth: 240 }}>
          {signIn.error}
        </div>
      ) : null}
    </>
  );
}

export default function Mailboxes() {
  const toast = useToast();
  const [items, setItems] = useState([]);
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState({ url: '', admin: '', password: '' });
  const [domain, setDomain] = useState('');

  const load = async () => {
    try {
      const data = await api.get('/mail/accounts');
      setItems(data.items || []);
      setStatus(data.status || null);
      setForm((current) => ({
        url: current.url || data.status?.url || '',
        admin: current.admin || data.status?.admin || '',
        password: '',
      }));
      setDomain(data.status?.domain || '');
    } catch (err) {
      toast.error('Could not load the mailboxes', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const store = async (name, value, label) => {
    if (!value.trim()) {
      toast.error('Nothing to store', `Enter the ${label} first`);
      return;
    }
    setBusy(name);
    try {
      await api.put(`/system/vault/${name}`, { value: value.trim() });
      toast.success(`${label} stored`, 'Held encrypted in the vault.');
      await load();
    } catch (err) {
      toast.error('Could not store it', err.message);
    } finally {
      setBusy('');
    }
  };

  const test = async () => {
    setBusy('test');
    try {
      const result = await api.post('/mail/test', {});
      toast.success('Stalwart answered', `${result.domains?.length || 0} domain(s) visible to ${result.admin}`);
    } catch (err) {
      toast.error('Stalwart did not accept the connection', err.message);
    } finally {
      setBusy('');
    }
  };

  const createDomain = async () => {
    setBusy('domain');
    try {
      const result = await api.post('/mail/setup', {});
      toast.success(
        result.domain.created ? `${result.domain.name} created` : `${result.domain.name} already exists`,
        'Mailboxes can now be assigned.'
      );
      await load();
    } catch (err) {
      toast.error('Could not create the domain', err.message);
    } finally {
      setBusy('');
    }
  };

  const assignAll = async () => {
    setBusy('all');
    try {
      const result = await api.post('/mail/assign-all', {});
      toast.success('Mailboxes assigned', result.message || 'Every customer with a number now has an address.');
      await load();
    } catch (err) {
      toast.error('Could not assign them', err.message);
    } finally {
      setBusy('');
    }
  };

  /**
   * Give the mailbox an identity provider sign-in.
   *
   * Stalwart signs mailboxes in through Authentik by address, so a mailbox with
   * no user there cannot be opened. A new user comes with a one-time password,
   * which is the only time it can be read.
   */
  const provisionIdentity = async (row) => {
    setBusy(`identity-${row.accountId}`);
    try {
      const result = await api.post(`/mail/accounts/${row.accountId}/identity`, {});
      const identity = result.identity;
      toast.success(
        identity.created ? `Sign-in created for ${identity.address}` : `${identity.address} already signs in`,
        identity.password ? `One-time password: ${identity.password}` : 'Group membership checked.'
      );
    } catch (err) {
      toast.error('Could not create the sign-in', err.message);
    } finally {
      setBusy('');
    }
  };

  const assign = async (row) => {
    setBusy(row.accountId);
    try {
      const result = await api.post(`/mail/accounts/${row.accountId}/assign`, {});
      toast.success(
        result.mailbox.status === 'active' ? `${result.mailbox.address} is live` : `${result.mailbox.address} is pending`,
        result.mailbox.lastError || 'Every number on the account is an alias.'
      );
      await load();
    } catch (err) {
      toast.error('Could not assign the mailbox', err.message);
    } finally {
      setBusy('');
    }
  };

  const optOut = async (row) => {
    const personalEmail = window.prompt(`Personal email for ${row.accountEmail}`, row.personalEmail || '');
    if (!personalEmail) return;
    setBusy(row.accountId);
    try {
      await api.post(`/mail/accounts/${row.accountId}/opt-out`, { personalEmail });
      toast.success('Opted out', 'Mail now goes to the personal address.');
      await load();
    } catch (err) {
      toast.error('Could not save the opt-out', err.message);
    } finally {
      setBusy('');
    }
  };

  const restore = async (row) => {
    setBusy(row.accountId);
    try {
      await api.post(`/mail/accounts/${row.accountId}/enable`, {});
      toast.success('Back on the Telno address');
      await load();
    } catch (err) {
      toast.error('Could not re-enable it', err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <PageHeader
        title="Mailboxes"
        subtitle="One Telno address per customer, named after their number, on Stalwart"
        actions={
          <div className="row" style={{ gap: 6 }}>
            <Button size="sm" variant="ghost" loading={busy === 'test'} onClick={test}>
              Test connection
            </Button>
            <Button size="sm" variant="ghost" loading={busy === 'all'} onClick={assignAll}>
              Assign pending
            </Button>
            <Button size="sm" loading={busy === 'domain'} onClick={createDomain}>
              Create {status?.domain || 'domain'}
            </Button>
          </div>
        }
      />

      <Card
        title="Stalwart"
        subtitle={
          status?.configured
            ? `Connected as ${status.admin} · ${status.url}`
            : 'Not connected yet — enter an administrator credential to create mailboxes'
        }
        actions={<Badge tone={status?.configured ? 'success' : 'warning'}>{status?.configured ? 'Configured' : 'Pending'}</Badge>}
      >
        <div className="grid two" style={{ gap: 12 }}>
          <Input
            label="Server URL"
            value={form.url}
            onChange={(event) => setForm({ ...form, url: event.target.value })}
            placeholder="https://mail.example.com"
            hint="The address the admin API answers on."
          />
          <Input
            label="Administrator"
            value={form.admin}
            onChange={(event) => setForm({ ...form, admin: event.target.value })}
            placeholder="admin@example.com"
          />
          <Input
            label="Administrator password"
            type="password"
            value={form.password}
            onChange={(event) => setForm({ ...form, password: event.target.value })}
            hint="Stored encrypted; only the last four characters are ever shown."
          />
          <div className="row wrap" style={{ gap: 8, alignItems: 'flex-end' }}>
            <Button
              size="sm"
              variant="ghost"
              loading={busy === 'STALWART_URL'}
              onClick={() => store('STALWART_URL', form.url, 'server URL')}
            >
              Save URL
            </Button>
            <Button
              size="sm"
              variant="ghost"
              loading={busy === 'STALWART_ADMIN_USER'}
              onClick={() => store('STALWART_ADMIN_USER', form.admin, 'administrator')}
            >
              Save admin
            </Button>
            <Button
              size="sm"
              loading={busy === 'STALWART_ADMIN_PASSWORD'}
              onClick={() => store('STALWART_ADMIN_PASSWORD', form.password, 'password')}
            >
              Save password
            </Button>
          </div>
        </div>
        <p className="tiny dim" style={{ marginBottom: 0 }}>
          Domain: <span className="mono">{domain || '—'}</span>. A mailbox is named after the first number on the account;
          every other number is an alias. Customers who opt out keep their own email.
        </p>
      </Card>

      {loading ? (
        <Card><Loading rows={4} /></Card>
      ) : items.length ? (
        <Card title="Customer mailboxes" subtitle={`${items.filter((row) => row.status === 'active').length} active of ${items.length}`}>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Address</th>
                  <th>Numbers</th>
                  <th>Mode</th>
                  <th>Status</th>
                  <th>Mail sign-in</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((row) => (
                  <tr key={row.accountId}>
                    <td>
                      <strong>{row.accountName}</strong>
                      <div className="tiny dim">{row.accountEmail}</div>
                    </td>
                    <td className="mono tiny">
                      {row.address || '—'}
                      {row.aliases?.length ? <div className="dim">{row.aliases.join(', ')}</div> : null}
                    </td>
                    <td className="mono">{row.numberCount}</td>
                    <td className="tiny">{row.mode === 'personal' ? `Personal (${row.personalEmail})` : 'Telno'}</td>
                    <td>
                      <Badge tone={toneFor(row.status)}>{labelFor(row.status)}</Badge>
                      {row.lastError ? <div className="tiny dim" style={{ maxWidth: 240 }}>{row.lastError}</div> : null}
                    </td>
                    <td>
                      <SignInCell signIn={row.signIn} />
                    </td>
                    <td>
                      <div className="row wrap" style={{ gap: 6 }}>
                        {row.mode === 'personal' ? (
                          <Button size="sm" variant="ghost" loading={busy === row.accountId} onClick={() => restore(row)}>
                            Assign
                          </Button>
                        ) : row.status !== 'active' ? (
                          <Button
                            size="sm"
                            loading={busy === row.accountId}
                            disabled={!row.canAssign}
                            onClick={() => assign(row)}
                          >
                            {row.canAssign ? 'Create' : 'No number'}
                          </Button>
                        ) : null}
                        {row.mode !== 'personal' && row.status === 'active' ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={busy === `identity-${row.accountId}`}
                            onClick={() => provisionIdentity(row)}
                          >
                            Sign-in
                          </Button>
                        ) : null}
                        {row.mode !== 'personal' ? (
                          <Button size="sm" variant="ghost" loading={busy === row.accountId} onClick={() => optOut(row)}>
                            Opt out
                          </Button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : (
        <Card>
          <Empty icon="message" title="No mailboxes yet">
            A mailbox is created when a customer holds a number. Assign a number on the Numbers screen and it appears here.
          </Empty>
        </Card>
      )}
    </>
  );
}
