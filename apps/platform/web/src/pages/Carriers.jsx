import { useEffect, useState } from 'react';
import { api, prettyNumber } from '../api.js';
import {
  Badge,
  Button,
  Card,
  Empty,
  Input,
  Loading,
  PageHeader,
  Stat,
  useToast,
} from '../ui.jsx';

/**
 * Carrier endpoints and the number pool.
 *
 * The carrier is where the DIDs actually live, so this page is the boundary:
 * credentials for VoIP.ms, the numbers it bills us for, and who on this platform
 * holds each one. It exists because a number has two lives — the carrier's and
 * the customer's — and the console used to make an operator visit both to move
 * one from a closed account back into the pool.
 *
 * Two intentions, two actions, never conflated:
 *   Release  — the customer stops being billed and the DID returns to the pool,
 *              still held and still ours to pay;
 *   Delete   — the DID is cancelled at the carrier. That is the only action
 *              that stops the platform paying for it, and it cannot be undone.
 */

const HINT = (vault, name) => vault.find((item) => item.name === name);

export default function Carriers() {
  const toast = useToast();
  const [status, setStatus] = useState(null);
  const [vault, setVault] = useState([]);
  const [inventory, setInventory] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState({ username: '', password: '', routing: '' });
  const [assign, setAssign] = useState({});
  const [area, setArea] = useState('');
  const [available, setAvailable] = useState(null);

  const load = async () => {
    try {
      const [provider, secrets] = await Promise.all([
        api.get('/provider/voipms'),
        api.get('/system/vault').catch(() => ({ items: [] })),
      ]);
      setStatus(provider);
      setVault(secrets.items || []);
      setForm((current) => ({ ...current, routing: current.routing || provider.defaults?.routing || '' }));
    } catch (err) {
      toast.error('Could not read the carrier', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const store = async (name, value, label) => {
    if (!value.trim()) return false;
    setBusy(name);
    try {
      const result = await api.put(`/system/vault/${name}`, { value: value.trim() });
      setVault((current) => {
        const next = current.filter((item) => item.name !== name);
        return result.secret ? [...next, result.secret] : next;
      });
      toast.success(`${label} stored`, 'Held encrypted in the vault — only the last four characters are shown.');
      return true;
    } catch (err) {
      toast.error(`Could not store ${label.toLowerCase()}`, err.message);
      return false;
    } finally {
      setBusy('');
    }
  };

  const clear = async (name, label) => {
    if (!window.confirm(`Remove the stored ${label.toLowerCase()}? Ordering and import stop until it is stored again.`)) return;
    setBusy(name);
    try {
      await api.del(`/system/vault/${name}`);
      setVault((current) => current.filter((item) => item.name !== name));
      toast.success(`${label} removed`);
      load();
    } catch (err) {
      toast.error(`Could not remove ${label.toLowerCase()}`, err.message);
    } finally {
      setBusy('');
    }
  };

  const saveEndpoint = async () => {
    setBusy('endpoint');
    try {
      if (form.username.trim()) await store('VOIPMS_API_USERNAME', form.username, 'API username');
      if (form.password.trim()) await store('VOIPMS_API_PASSWORD', form.password, 'API password');
      if (form.routing.trim()) await store('VOIPMS_ROUTING', form.routing, 'Routing target');
      setForm((current) => ({ ...current, password: '' }));
      const provider = await api.get('/provider/voipms');
      setStatus(provider);
      toast.success(
        provider.reachable ? 'VoIP.ms is connected' : 'Credentials saved',
        provider.reachable
          ? `Balance ${provider.balanceCents === null ? '—' : `$${(provider.balanceCents / 100).toFixed(2)}`}`
          : provider.error || 'The carrier did not answer'
      );
    } catch (err) {
      toast.error('Could not save the endpoint', err.message);
    } finally {
      setBusy('');
      load();
    }
  };

  const testEndpoint = async () => {
    setBusy('test');
    try {
      const provider = await api.get('/provider/voipms');
      setStatus(provider);
      if (provider.reachable) {
        toast.success('VoIP.ms answered', `Balance ${provider.balanceCents === null ? '—' : `$${(provider.balanceCents / 100).toFixed(2)}`}`);
      } else {
        toast.error('VoIP.ms did not answer', provider.message || provider.error);
      }
    } catch (err) {
      toast.error('Could not test the carrier', err.message);
    } finally {
      setBusy('');
    }
  };

  const checkInventory = async () => {
    setBusy('inventory');
    try {
      const data = await api.get('/provider/voipms/inventory');
      setInventory(data);
      toast.success(
        'Inventory checked',
        `${data.provider} at the carrier, ${data.local} recorded, ${data.unknownLocally.length} not imported`
      );
    } catch (err) {
      toast.error('Could not read the carrier inventory', err.message);
    } finally {
      setBusy('');
    }
  };

  const importNumbers = async () => {
    setBusy('import');
    try {
      const data = await api.post('/provider/voipms/inventory/import', {});
      toast.success('Purchased numbers imported', data.message);
      setInventory(null);
      load();
    } catch (err) {
      toast.error('Import failed', err.message);
    } finally {
      setBusy('');
    }
  };

  const searchAvailable = async () => {
    if (!area.trim()) return;
    setBusy('search');
    try {
      const query = new URLSearchParams({ country: 'US', q: area.trim(), type: 'starts', limit: '25' });
      const data = await api.get(`/provider/voipms/search?${query.toString()}`);
      setAvailable(data);
    } catch (err) {
      toast.error('Could not search the carrier', err.message);
    } finally {
      setBusy('');
    }
  };

  const buyNumber = async (item) => {
    if (!window.confirm(`Buy ${prettyNumber(item.e164)} from VoIP.ms? It joins the pool, and rent starts this month.`)) return;
    setBusy(item.e164);
    try {
      const result = await api.post('/provider/voipms/numbers', { dids: [item.e164] });
      if (result.failed?.length) throw new Error(result.failed[0].error);
      toast.success('Number bought', `${prettyNumber(item.e164)} is in the pool`);
      setAvailable((current) =>
        current ? { ...current, items: current.items.filter((entry) => entry.e164 !== item.e164) } : current
      );
      load();
    } catch (err) {
      toast.error('Could not buy the number', err.message);
    } finally {
      setBusy('');
    }
  };

  const assignNumber = async (number) => {
    const email = String(assign[number.id] || '').trim();
    if (!email) return;
    setBusy(number.id);
    try {
      await api.patch(`/numbers/${number.id}`, { account: email });
      toast.success('Number assigned', `${prettyNumber(number.e164)} now bills to ${email}`);
      setAssign((current) => ({ ...current, [number.id]: '' }));
      load();
    } catch (err) {
      toast.error('Could not assign the number', err.message);
    } finally {
      setBusy('');
    }
  };

  const releaseNumber = async (number) => {
    if (!window.confirm(`Release ${prettyNumber(number.e164)} from ${number.accountEmail}? Their bill stops from this month, and the number goes back in the pool — it stays with VoIP.ms.`)) return;
    setBusy(number.id);
    try {
      await api.del(`/provider/voipms/numbers/${encodeURIComponent(number.e164)}`);
      toast.success('Released to the pool', `${prettyNumber(number.e164)} is free to assign again`);
      load();
    } catch (err) {
      toast.error('Release failed', err.message);
    } finally {
      setBusy('');
    }
  };

  const deleteNumber = async (number) => {
    if (!window.confirm(`Delete ${prettyNumber(number.e164)} at VoIP.ms? This cancels the DID, cannot be undone, and is the only action that stops the carrier billing this number.`)) return;
    setBusy(number.id);
    try {
      await api.del(`/provider/voipms/numbers/${encodeURIComponent(number.e164)}/carrier`);
      toast.success('Deleted at the carrier', `${prettyNumber(number.e164)} is no longer rented`);
      load();
    } catch (err) {
      toast.error('Delete at carrier failed', err.message);
    } finally {
      setBusy('');
    }
  };

  const userHint = HINT(vault, 'VOIPMS_API_USERNAME');
  const passHint = HINT(vault, 'VOIPMS_API_PASSWORD');
  const routingHint = HINT(vault, 'VOIPMS_ROUTING');

  return (
    <>
      <PageHeader
        title="Carriers"
        subtitle="The VoIP.ms endpoint, every DID it bills us for, and who holds each one"
        actions={
          <>
            <Button variant="ghost" icon="refresh" loading={busy === 'test'} onClick={testEndpoint}>
              Test connection
            </Button>
            <Button variant="primary" icon="download" loading={busy === 'import'} onClick={importNumbers}>
              Import purchased numbers
            </Button>
          </>
        }
      />

      {loading ? (
        <Card><Loading rows={4} /></Card>
      ) : (
        <>
          <div className="grid stats">
            <Stat
              label="Carrier"
              value={status?.configured ? (status.reachable ? 'Connected' : 'Configured') : 'Not set up'}
              foot={status?.reachable ? `${status.latencyMs ?? ''}${status.latencyMs ? ' ms' : 'Ready'}` : status?.error || 'Add credentials below'}
              tone={status?.reachable ? 'success' : 'warning'}
            />
            <Stat label="DIDs held" value={status?.held ?? '—'} foot="Billed by VoIP.ms" />
            <Stat label="In the pool" value={status?.pool?.length ?? '—'} foot="Free to assign" />
            <Stat
              label="Balance"
              value={status?.balanceCents === null || status?.balanceCents === undefined ? '—' : `$${(status.balanceCents / 100).toFixed(2)}`}
              foot={status?.currency || 'USD'}
            />
          </div>

          <Card
            title="VoIP.ms endpoint"
            subtitle="API credentials and the routing target a newly bought DID points at"
            actions={
              <Badge tone={status?.reachable ? 'success' : status?.configured ? 'warning' : 'neutral'} dot={status?.reachable ? 'live' : undefined}>
                {status?.reachable ? 'Reachable' : status?.configured ? 'Not answering' : 'No credentials'}
              </Badge>
            }
          >
            <div className="stack">
              <p className="tiny muted">
                Both values come from VoIP.ms under Main Menu → SOAP &amp; REST/JSON API. The API password is not the
                portal password. This server&apos;s address has to be allow-listed there too — the test names the
                reason when it is not.
              </p>
              <div className="grid two">
                <Input
                  label="API username"
                  value={form.username}
                  onChange={(event) => setForm({ ...form, username: event.target.value })}
                  placeholder={userHint ? `Stored ${userHint.hint}` : 'user@example.com'}
                  hint={status?.credentials?.username ? `From ${status.credentials.username}` : 'Stored encrypted in the vault.'}
                />
                <Input
                  label="API password"
                  type="password"
                  value={form.password}
                  onChange={(event) => setForm({ ...form, password: event.target.value })}
                  placeholder={passHint ? `Stored ${passHint.hint}` : 'API password'}
                  hint={status?.credentials?.password ? `From ${status.credentials.password}` : 'Write-only: never returned.'}
                />
              </div>
              <Input
                label="Routing target"
                value={form.routing}
                onChange={(event) => setForm({ ...form, routing: event.target.value })}
                placeholder={routingHint ? `Stored ${routingHint.hint}` : 'account:100001_telno'}
                hint="Where VoIP.ms sends a newly bought DID, e.g. account:100001_telno."
              />
              <div className="row wrap" style={{ gap: 8 }}>
                <Button variant="primary" loading={busy === 'endpoint'} onClick={saveEndpoint}>
                  Save endpoint
                </Button>
                <Button variant="ghost" loading={busy === 'test'} onClick={testEndpoint}>
                  Test
                </Button>
                <Button
                  variant="ghost"
                  loading={busy === 'VOIPMS_API_USERNAME'}
                  onClick={() => clear('VOIPMS_API_USERNAME', 'API username')}
                  disabled={!userHint}
                >
                  Remove username
                </Button>
                <Button
                  variant="ghost"
                  loading={busy === 'VOIPMS_API_PASSWORD'}
                  onClick={() => clear('VOIPMS_API_PASSWORD', 'API password')}
                  disabled={!passHint}
                >
                  Remove password
                </Button>
              </div>
              {status?.error && !status.reachable ? (
                <p className="tiny" style={{ color: 'var(--danger, #b91c1c)' }}>{status.message || status.error}</p>
              ) : null}
            </div>
          </Card>

          <Card
            title="Available inventory"
            subtitle="Numbers the carrier has for sale — buying one puts it straight in the pool"
          >
            <div className="stack">
              <div className="row wrap" style={{ gap: 8, alignItems: 'flex-end' }}>
                <Input
                  label="Area code or prefix"
                  value={area}
                  onChange={(event) => setArea(event.target.value)}
                  placeholder="415"
                />
                <Button variant="primary" icon="search" loading={busy === 'search'} onClick={searchAvailable}>
                  Search available
                </Button>
              </div>
              {available ? (
                available.items?.length ? (
                  <div className="stack">
                    {available.items.slice(0, 12).map((item) => (
                      <div key={item.e164} className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                        <div>
                          <strong className="tiny">{prettyNumber(item.e164)}</strong>
                          <div className="tiny dim">
                            {item.region || available.country}
                            {item.monthlyCostCents ? ` · $${(item.monthlyCostCents / 100).toFixed(2)}/mo` : ''}
                          </div>
                        </div>
                        {item.alreadyHeld ? (
                          <Badge tone="neutral">Already held</Badge>
                        ) : (
                          <Button size="sm" loading={busy === item.e164} onClick={() => buyNumber(item)}>
                            Buy
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="tiny dim">No numbers matched that prefix.</p>
                )
              ) : (
                <p className="tiny dim">
                  Search the carrier&apos;s available inventory by area code. A bought number lands in the pool so its
                  rent can be assigned deliberately.
                </p>
              )}
            </div>
          </Card>

          <Card
            title="Carrier inventory"
            subtitle="What VoIP.ms bills us for versus what this platform has recorded"
            actions={
              <Button size="sm" variant="ghost" icon="refresh" loading={busy === 'inventory'} onClick={checkInventory}>
                Check inventory
              </Button>
            }
          >
            {inventory ? (
              <div className="stack">
                <div className="grid stats">
                  <Stat label="At the carrier" value={inventory.provider} />
                  <Stat label="Recorded here" value={inventory.local} />
                  <Stat label="Not imported" value={inventory.unknownLocally.length} tone={inventory.unknownLocally.length ? 'warning' : undefined} />
                  <Stat label="Missing at carrier" value={inventory.missingAtProvider.length} />
                </div>
                {inventory.unknownLocally.length ? (
                  <div className="stack" style={{ gap: 6 }}>
                    <p className="tiny muted">Bought in the VoIP.ms portal and not yet on this platform:</p>
                    <p className="tiny">{inventory.unknownLocally.map((item) => prettyNumber(item.e164)).join(', ')}</p>
                    <div>
                      <Button variant="primary" size="sm" loading={busy === 'import'} onClick={importNumbers}>
                        Import these numbers
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="tiny dim">Every number the carrier holds is already recorded.</p>
                )}
                {inventory.missingAtProvider.length ? (
                  <p className="tiny dim">
                    Recorded but no longer at the carrier:{' '}
                    {inventory.missingAtProvider.map((item) => prettyNumber(item.e164)).join(', ')}
                  </p>
                ) : null}
              </div>
            ) : (
              <Empty icon="download" title="Inventory not checked yet" action={<Button variant="primary" icon="download" loading={busy === 'import'} onClick={importNumbers}>Import purchased numbers</Button>}>
                Import is idempotent: numbers already recorded are skipped, and imported numbers wait in the pool
                until you assign them.
              </Empty>
            )}
          </Card>

          <div className="grid two">
            <Card title="Pool" subtitle="Held by us, not by a customer — assign or delete at the carrier">
              {status?.pool?.length ? (
                <div className="stack">
                  {status.pool.map((number) => (
                    <div key={number.id} className="stack" style={{ gap: 6, paddingBottom: 10, borderBottom: '1px solid var(--border)' }}>
                      <div className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                        <div>
                          <strong className="tiny">{prettyNumber(number.e164)}</strong>
                          <div className="tiny dim">
                            {number.monthlyCostCents ? `$${(number.monthlyCostCents / 100).toFixed(2)}/mo` : 'not priced'}
                            {number.renewsInDays !== null && number.renewsInDays !== undefined ? ` · renews in ${number.renewsInDays}d` : ''}
                          </div>
                        </div>
                        <div className="row wrap" style={{ gap: 6 }}>
                          <Input
                            aria-label={`Account email for ${number.e164}`}
                            placeholder="customer@example.com"
                            value={assign[number.id] || ''}
                            onChange={(event) => setAssign((current) => ({ ...current, [number.id]: event.target.value }))}
                          />
                          <Button size="sm" loading={busy === number.id} disabled={!String(assign[number.id] || '').trim()} onClick={() => assignNumber(number)}>
                            Assign
                          </Button>
                          <Button size="sm" variant="danger" icon="trash" loading={busy === number.id} onClick={() => deleteNumber(number)}>
                            Delete at carrier
                          </Button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="tiny dim">No numbers are waiting. Released numbers appear here.</p>
              )}
            </Card>

            <Card title="Assigned" subtitle="On a customer's account and on their bill">
              {status?.assigned?.length ? (
                <div className="stack">
                  {status.assigned.map((number) => (
                    <div key={number.id} className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                      <div>
                        <strong className="tiny">{prettyNumber(number.e164)}</strong>
                        <div className="tiny dim">{number.accountEmail || number.accountId}</div>
                      </div>
                      <Button size="sm" variant="ghost" loading={busy === number.id} onClick={() => releaseNumber(number)}>
                        Release
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="tiny dim">No numbers are assigned to customers.</p>
              )}
            </Card>
          </div>
        </>
      )}
    </>
  );
}
