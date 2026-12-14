import { useCallback, useEffect, useRef, useState } from 'react';
import { api, prettyNumber, relativeTime, qs } from '../api.js';
import { Link } from '../router.jsx';
import {
  Badge,
  Button,
  Card,
  Empty,
  Icon,
  Input,
  Loading,
  Modal,
  PageHeader,
  Select,
  Stat,
  statusTone,
  useToast,
} from '../ui.jsx';

/* Money is shown in currency, never in cents: the numbers screen should read
   the same as the invoice the rent lands on. */
const money = (cents, currency = 'USD') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 2 }).format((cents || 0) / 100);

const providerSubtitle = (provider) => {
  if (!provider.configured) return 'Not connected — add the API credentials in Settings → Numbers from VoIP.ms, or keep adding numbers by hand';
  if (!provider.reachable) return 'Credentials saved, but the carrier is not answering';
  return provider.balanceCents === null ? 'Connected' : `Connected · balance ${money(provider.balanceCents, provider.currency)}`;
};

const KINDS = [
  ['business', 'Business'],
  ['person', 'Person'],
  ['service', 'Service'],
  ['government', 'Government'],
  ['emergency', 'Emergency'],
];

const COUNTRIES = [
  ['US', 'United States'], ['GB', 'United Kingdom'], ['DE', 'Germany'], ['FR', 'France'], ['ES', 'Spain'],
  ['IT', 'Italy'], ['NL', 'Netherlands'], ['SE', 'Sweden'], ['IE', 'Ireland'], ['DK', 'Denmark'],
  ['AU', 'Australia'], ['NZ', 'New Zealand'], ['JP', 'Japan'], ['CN', 'China'], ['IN', 'India'],
  ['BR', 'Brazil'], ['MX', 'Mexico'], ['ZA', 'South Africa'], ['AE', 'United Arab Emirates'], ['CA', 'Canada'],
];

const LIMIT = 20;

/**
 * What customers asked for by name.
 *
 * A vanity request is a work queue, not a setting: the deposit is already on
 * their bill, so the operator's job is to search the carrier and say what came
 * back. The card only draws when somebody has actually asked, which keeps the
 * registry screen from carrying an empty panel on a quiet install.
 */
function VanityRequests() {
  const toast = useToast();
  const [items, setItems] = useState(null);
  const [busy, setBusy] = useState('');
  // The request being answered with a real number, and the digits the operator
  // found for it.
  const [fulfil, setFulfil] = useState(null);
  const [found, setFound] = useState('');

  const load = async () => {
    try {
      const data = await api.get('/number-requests');
      setItems(data.items || []);
    } catch {
      setItems([]);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const setStatus = async (row, status) => {
    setBusy(row.id);
    try {
      await api.patch(`/number-requests/${row.id}`, { status });
      setItems((rows) => (rows || []).map((item) => (item.id === row.id ? { ...item, status } : item)));
      toast.success(`${row.requested} is ${status}`);
    } catch (err) {
      toast.error('Could not update the request', err.message);
    } finally {
      setBusy('');
    }
  };

  const doFulfil = async () => {
    if (!fulfil) return;
    setBusy(fulfil.id);
    try {
      const data = await api.post(`/number-requests/${fulfil.id}/fulfil`, { e164: found });
      toast.success('Number handed over', data.message);
      setItems((rows) =>
        (rows || []).map((item) => (item.id === fulfil.id ? { ...item, status: 'fulfilled' } : item))
      );
      setFulfil(null);
      setFound('');
    } catch (err) {
      toast.error('Could not take that number', err.message);
    } finally {
      setBusy('');
    }
  };

  if (!items?.length) return null;

  return (
    <>
    <Card
      title="Vanity numbers customers asked for"
      subtitle={`${items.length} request${items.length === 1 ? '' : 's'} · the deposit is already on their invoice`}
      actions={
        <Button size="sm" variant="ghost" icon="refresh" onClick={load}>
          Refresh
        </Button>
      }
    >
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Wanted</th>
              <th>Customer</th>
              <th>Deposit</th>
              <th>Asked</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((row) => (
              <tr key={row.id}>
                <td className="mono">
                  {row.requested}
                  {row.note ? <div className="tiny dim">{row.note}</div> : null}
                </td>
                <td className="tiny dim">{row.accountEmail || '—'}</td>
                <td className="mono tiny">{money(row.depositCents, row.currency)}</td>
                <td className="tiny dim">{relativeTime(row.createdAt)}</td>
                <td>
                  <Badge
                    tone={
                      row.status === 'fulfilled'
                        ? 'success'
                        : row.status === 'declined'
                          ? 'danger'
                          : row.status === 'matched'
                            ? 'info'
                            : 'neutral'
                    }
                  >
                    {row.status}
                  </Badge>
                </td>
                <td className="right">
                  <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                    {row.status === 'fulfilled' ? null : (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          setFulfil(row);
                          setFound('');
                        }}
                      >
                        Give them a number
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" loading={busy === row.id} onClick={() => setStatus(row, 'matched')}>
                      Found it
                    </Button>
                    <Button size="sm" variant="ghost" loading={busy === row.id} onClick={() => setStatus(row, 'declined')}>
                      No luck
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>

    {fulfil ? (
      <Modal
        title={`Give ${fulfil.accountEmail || 'the customer'} ${fulfil.requested}`}
        subtitle="The carrier is ordered first: nothing changes here if it refuses"
        onClose={() => setFulfil(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setFulfil(null)}>
              Cancel
            </Button>
            <Button variant="primary" loading={busy === fulfil.id} disabled={!found.trim()} onClick={doFulfil}>
              Buy it for them
            </Button>
          </>
        }
      >
        <div className="stack" style={{ gap: 10 }}>
          <Input
            label="The number VoIP.ms found"
            value={found}
            onChange={(event) => setFound(event.target.value)}
            placeholder="4135550199"
            hint="It becomes a line of its own on their account, and their deposit comes back as a discount on the same invoice."
          />
        </div>
      </Modal>
    ) : null}
    </>
  );
}

export default function Numbers() {
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [country, setCountry] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState(null);
  const [provider, setProvider] = useState(null);
  const [buying, setBuying] = useState(false);
  const debounce = useRef();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.get(`/numbers${qs({ q: query, country, status, page, limit: LIMIT })}`);
      setData(result);
    } catch (err) {
      toast.error('Could not load numbers', err.message);
    } finally {
      setLoading(false);
    }
  }, [query, country, status, page, toast]);

  useEffect(() => {
    clearTimeout(debounce.current);
    debounce.current = setTimeout(load, query ? 260 : 0);
    return () => clearTimeout(debounce.current);
  }, [load, query]);

  // The carrier is optional: a deployment without credentials still runs the
  // registry, so a failed provider read must not break this screen.
  const loadProvider = useCallback(async () => {
    try {
      setProvider(await api.get('/provider/voipms'));
    } catch {
      setProvider(null);
    }
  }, []);

  useEffect(() => {
    loadProvider();
  }, [loadProvider]);

  const refresh = useCallback(() => {
    load();
    loadProvider();
  }, [load, loadProvider]);

  const items = data?.items || [];

  return (
    <>
      <PageHeader
        title="Numbers"
        subtitle={`${data?.total ?? 0} canonical rows — duplicates collapse into one E.164 key`}
        actions={
          <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
            Add number
          </Button>
        }
      />

      <VanityRequests />

      <Card
        title="Numbers from VoIP.ms"
        subtitle={provider ? providerSubtitle(provider) : 'Checking the carrier…'}
        actions={
          provider?.configured ? (
            <Button size="sm" icon="plus" onClick={() => setBuying(true)}>
              Buy numbers
            </Button>
          ) : null
        }
      >
        <div className="grid squares">
          <Stat label="Rented here" value={provider ? provider.held : '—'} />
          <Stat label="Rent this month" value={provider ? money(provider.costs?.totalCents, provider.costs?.currency) : '—'} />
          <Stat label="Accounts carrying rent" value={provider ? provider.costs?.accounts : '—'} />
          <Stat
            label="Balance at the carrier"
            value={provider?.reachable ? money(provider.balanceCents, provider.currency) : '—'}
          />
        </div>
        {provider && provider.configured && provider.reachable === false ? (
          <p className="tiny" style={{ marginTop: 10, color: 'var(--danger)' }}>{provider.error}</p>
        ) : null}
        {provider && !provider.configured ? (
          <p className="tiny dim" style={{ marginTop: 10 }}>
            Add VOIPMS_API_USERNAME and VOIPMS_API_PASSWORD in Settings → Numbers from VoIP.ms, and allow-list this server&apos;s
            address in the VoIP.ms portal. Numbers can still be added by hand below.
          </p>
        ) : null}
      </Card>

      <Card bodyClass="tight">
        <div className="row wrap" style={{ padding: 12, gap: 8 }}>
          <div className="search">
            <Icon name="search" size={14} />
            <input
              className="input"
              placeholder="Search name or digits…"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(1);
              }}
              aria-label="Search the registry"
            />
          </div>
          <select
            className="select"
            style={{ width: 170 }}
            value={country}
            onChange={(event) => {
              setCountry(event.target.value);
              setPage(1);
            }}
            aria-label="Filter by country"
          >
            <option value="">All countries</option>
            {COUNTRIES.map(([code, name]) => (
              <option key={code} value={code}>{name}</option>
            ))}
          </select>
          <select
            className="select"
            style={{ width: 150 }}
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
            aria-label="Filter by status"
          >
            <option value="">Any status</option>
            <option value="active">Active</option>
            <option value="registered">Registered</option>
            <option value="reserved">Reserved</option>
            <option value="ported">Ported</option>
            <option value="retired">Retired</option>
          </select>
        </div>

        {loading && !data ? (
          <div style={{ padding: 16 }}>
            <Loading rows={4} />
          </div>
        ) : items.length ? (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Number</th>
                    <th>Entity</th>
                    <th>Used by</th>
                    <th>Type</th>
                    <th>Country</th>
                    <th>Status</th>
                    <th className="align-right">Rent</th>
                    <th className="align-right">Listings</th>
                    <th className="align-right">Trust</th>
                    <th>Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((row) => (
                    <tr key={row.id} className="clickable" onClick={() => setSelected(row.id)}>
                      <td className="num nowrap">{row.display || prettyNumber(row.e164)}</td>
                      <td className="truncate" style={{ maxWidth: 220 }}>
                        <div className="truncate">{row.name || <span className="dim">unlisted</span>}</div>
                        {row.city ? <div className="tiny dim truncate">{row.city}</div> : null}
                      </td>
                      <td className="tiny">
                        {/* A DID can be a line's direct number and still be answered
                            by a voice agent; showing one hid the other, so the list
                            called a number on extension 101 "available". */}
                        {row.extension ? (
                          <div className="truncate" style={{ maxWidth: 170 }}>extension {row.extension}</div>
                        ) : null}
                        {row.voiceAgent ? (
                          <div className="truncate" style={{ maxWidth: 170 }}>
                            <Badge tone="info">voice agent</Badge> {row.voiceAgent}
                          </div>
                        ) : null}
                        {row.interviewAgent ? (
                          <div className="truncate" style={{ maxWidth: 170 }}>
                            <Badge tone="info">interview agent</Badge> {row.interviewAgent}
                          </div>
                        ) : null}
                        {!row.extension && !row.voiceAgent && !row.interviewAgent ? (
                          <span className="dim">available</span>
                        ) : null}
                      </td>
                      <td className="tiny muted nowrap">{row.kind || '—'}</td>
                      <td className="tiny muted">{row.country || '—'}</td>
                      <td>
                        <div className="row wrap" style={{ gap: 4 }}>
                          <Badge tone={statusTone(row.status)}>{row.status}</Badge>
                          {row.inUse ? <Badge tone="success">in use</Badge> : null}
                          {row.faxMode && row.faxMode !== 'voice' ? (
                            <Badge tone="info">{row.faxMode === 'auto' ? 'voice + fax' : 'fax'}</Badge>
                            ) : null}
                        </div>
                      </td>
                      <td className="align-right tiny mono nowrap">
                        {row.monthlyCostCents ? money(row.monthlyCostCents, row.currency) : <span className="dim">—</span>}
                      </td>
                      <td className="align-right tiny mono">{row.listingCount}</td>
                      <td className="align-right tiny mono">{row.trust}</td>
                      <td className="tiny dim nowrap">{relativeTime(row.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="row" style={{ padding: 12, borderTop: '1px solid var(--border)' }}>
              <span className="tiny dim">
                Page {data.page} of {data.pages}
              </span>
              <div className="row right" style={{ gap: 6 }}>
                <Button size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  Previous
                </Button>
                <Button size="sm" disabled={page >= data.pages} onClick={() => setPage((p) => p + 1)}>
                  Next
                </Button>
              </div>
            </div>
          </>
        ) : (
          <Empty icon="numbers" title="No numbers match">
            {query ? 'Try a shorter query, or search by digits.' : 'Add the first number to the registry.'}
          </Empty>
        )}
      </Card>

      {adding ? <AddNumberDialog onClose={() => setAdding(false)} onSaved={refresh} /> : null}
      {selected ? <NumberDetail id={selected} onClose={() => setSelected(null)} onChanged={refresh} /> : null}
      {buying ? <BuyNumbers provider={provider} onClose={() => setBuying(false)} onSaved={refresh} /> : null}
    </>
  );
}

function AddNumberDialog({ onClose, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState({
    number: '',
    name: '',
    kind: 'business',
    category: '',
    city: '',
    country: 'US',
    website: '',
    visibility: 'public',
  });
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const debounce = useRef();

  useEffect(() => {
    clearTimeout(debounce.current);
    if (form.number.trim().length < 4) {
      setPreview(null);
      return;
    }
    debounce.current = setTimeout(async () => {
      try {
        const result = await api.get(`/numbers/lookup/${encodeURIComponent(form.number.trim())}`);
        setPreview(result);
      } catch {
        setPreview(null);
      }
    }, 320);
    return () => clearTimeout(debounce.current);
  }, [form.number]);

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const result = await api.post('/numbers', form);
      if (result.deduplicated) {
        toast.info('Already in the registry', `${result.number.display || prettyNumber(result.number.e164)} was matched and merged, not duplicated.`);
      } else {
        toast.success('Number added', result.number.display || prettyNumber(result.number.e164));
      }
      onSaved?.();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Add a number"
      subtitle="Anything typed here is normalized before it is stored"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={submit} loading={busy}>Save number</Button>
        </>
      }
    >
      <form className="stack" onSubmit={submit}>
        <Input
          label="Phone number"
          placeholder="+1 (415) 555-0123"
          value={form.number}
          onChange={(event) => setForm({ ...form, number: event.target.value })}
          className="mono"
          autoFocus
          error={form.number && preview && !preview.parsed?.ok ? preview.parsed?.reason : undefined}
          hint={
            preview?.parsed?.ok
              ? `${preview.parsed.e164} · ${preview.parsed.countryName || 'international'} · ${preview.parsed.lineType}`
              : 'Include the country code, or type a national number and pick the country below.'
          }
        />

        {preview?.found ? (
          <div className="panel row" style={{ gap: 10, padding: 12 }}>
            <Icon name="alert" size={16} />
            <div className="tiny">
              <strong>Already registered</strong>
              {preview.number.listings?.length
                ? ` as “${preview.number.listings[0].name}”`
                : ' with no listing yet'}
              . Saving attaches your listing to the same row instead of creating a duplicate.
            </div>
          </div>
        ) : null}

        <div className="grid two" style={{ gap: 12 }}>
          <Input
            label="Entity name"
            value={form.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
            placeholder="Hudson & Vale"
          />
          <Select label="Kind" value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value })}>
            {KINDS.map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </Select>
          <Input
            label="Category"
            value={form.category}
            onChange={(event) => setForm({ ...form, category: event.target.value })}
            placeholder="Legal services"
          />
          <Input
            label="City"
            value={form.city}
            onChange={(event) => setForm({ ...form, city: event.target.value })}
            placeholder="New York"
          />
          <Select
            label="Country"
            value={form.country}
            onChange={(event) => setForm({ ...form, country: event.target.value })}
          >
            {COUNTRIES.map(([code, name]) => (
              <option key={code} value={code}>{name}</option>
            ))}
          </Select>
          <Select
            label="Visibility"
            value={form.visibility}
            onChange={(event) => setForm({ ...form, visibility: event.target.value })}
          >
            <option value="public">Public — full number</option>
            <option value="unlisted">Unlisted — masked</option>
            <option value="private">Private — hidden</option>
          </Select>
        </div>

        <Input
          label="Website"
          value={form.website}
          onChange={(event) => setForm({ ...form, website: event.target.value })}
          placeholder="example.com"
        />

        {error ? <p className="tiny" style={{ color: 'var(--danger)' }}>{error}</p> : null}
      </form>
    </Modal>
  );
}


/**
 * Buying a number.
 *
 * The search is the carrier's inventory, not ours: an operator types an area
 * code, sees what can actually be bought there, and buys one. The price field is
 * the rent recorded against the account, which the carrier does not know.
 */
function BuyNumbers({ provider, onClose, onSaved }) {
  const toast = useToast();
  const defaults = provider?.defaults || {};
  const [form, setForm] = useState({
    country: 'US',
    region: '',
    areaCode: '',
    account: '',
    cost: defaults.monthlyCostCents ? (defaults.monthlyCostCents / 100).toFixed(2) : '',
  });
  const [results, setResults] = useState(null);
  const [searching, setSearching] = useState(false);
  const [ordering, setOrdering] = useState('');
  const [error, setError] = useState('');
  const configured = !!provider?.configured;

  const search = async (event) => {
    event?.preventDefault();
    setError('');
    setSearching(true);
    try {
      const result = await api.get(
        `/provider/voipms/search${qs({ country: form.country, region: form.region, q: form.areaCode, type: 'starts', limit: 25 })}`
      );
      setResults(result);
      if (!result.items.length) setError('Nothing available on that prefix. Try a nearby area code.');
    } catch (err) {
      setResults(null);
      setError(err.message);
    } finally {
      setSearching(false);
    }
  };

  const order = async (item) => {
    setOrdering(item.e164);
    setError('');
    try {
      const result = await api.post('/provider/voipms/numbers', {
        dids: [item.e164],
        account: form.account.trim() || undefined,
        monthlyCostCents: form.cost === '' ? undefined : Math.round(Number(form.cost) * 100),
      });
      if (result.failed?.length) {
        setError(`${item.display}: ${result.failed[0].error}`);
      } else {
        toast.success('Number bought', `${item.display} is on the platform`);
        onSaved?.();
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setOrdering('');
    }
  };

  return (
    <Modal
      wide
      title="Buy numbers"
      subtitle={configured ? 'Searched and ordered at VoIP.ms, then recorded here with its rent' : 'VoIP.ms is not connected'}
      onClose={onClose}
      footer={<Button variant="ghost" onClick={onClose}>Close</Button>}
    >
      {!configured ? (
        <div className="panel stack" style={{ gap: 8, padding: 14 }}>
          <strong className="tiny">Connect the carrier first</strong>
          <p className="tiny dim" style={{ margin: 0 }}>
            Add VOIPMS_API_USERNAME and VOIPMS_API_PASSWORD in Settings → Numbers from VoIP.ms. Both come from Main Menu → SOAP &
            REST/JSON API in the VoIP.ms portal, and the API password is not the portal password. The same page
            allow-lists the address this server calls from.
          </p>
        </div>
      ) : (
        <>
          <form className="stack" onSubmit={search}>
            <div className="grid two" style={{ gap: 12 }}>
              <Select
                label="Country"
                value={form.country}
                onChange={(event) => setForm({ ...form, country: event.target.value })}
              >
                <option value="US">United States</option>
                <option value="CA">Canada</option>
              </Select>
              <Input
                label={form.country === 'CA' ? 'Province' : 'State'}
                value={form.region}
                onChange={(event) => setForm({ ...form, region: event.target.value.toUpperCase().slice(0, 2) })}
                placeholder={form.country === 'CA' ? 'ON' : 'CA'}
                hint="Two letters, or leave it empty for the whole country."
              />
              <Input
                label="Area code"
                value={form.areaCode}
                onChange={(event) => setForm({ ...form, areaCode: event.target.value.replace(/\D/g, '').slice(0, 6) })}
                placeholder="415"
                className="mono"
                hint="Matched by prefix, so an exchange works too."
              />
              <Input
                label="Give it to a customer (optional)"
                value={form.account}
                onChange={(event) => setForm({ ...form, account: event.target.value })}
                placeholder="customer@example.com"
                hint="The account whose bill the rent lands on."
              />
            </div>
            <div className="row" style={{ gap: 10 }}>
              <Input
                label="Rent per month"
                value={form.cost}
                onChange={(event) => setForm({ ...form, cost: event.target.value.replace(/[^0-9.]/g, '') })}
                placeholder="0.85"
                className="mono"
                hint="In USD, what the line costs."
              />
              <div className="spacer" />
              <Button variant="primary" icon="search" loading={searching} onClick={search} disabled={!form.areaCode}>
                Search
              </Button>
            </div>
          </form>

          {error ? <p className="tiny" style={{ color: 'var(--danger)' }}>{error}</p> : null}

          {results?.items?.length ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Number</th>
                    <th>Region</th>
                    <th className="align-right">Rent</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {results.items.map((item) => (
                    <tr key={item.e164}>
                      <td className="num nowrap">{item.display}</td>
                      <td className="tiny dim">{item.region || item.country}</td>
                      <td className="align-right tiny mono">
                        {form.cost ? money(Math.round(Number(form.cost) * 100), item.currency) : '—'}
                      </td>
                      <td className="align-right">
                        <Button
                          size="sm"
                          variant={item.alreadyHeld ? 'ghost' : 'primary'}
                          disabled={item.alreadyHeld || !!ordering}
                          loading={ordering === item.e164}
                          onClick={() => order(item)}
                        >
                          {item.alreadyHeld ? 'Held' : 'Buy'}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      )}
    </Modal>
  );
}

function NumberDetail({ id, onClose, onChanged }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [listing, setListing] = useState({ name: '', kind: 'business', category: '', city: '' });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.get(`/numbers/${id}`));
    } catch (err) {
      toast.error('Could not load number', err.message);
      onClose();
    } finally {
      setLoading(false);
    }
  }, [id, onClose, toast]);

  useEffect(() => {
    load();
  }, [load]);

  const patch = async (body) => {
    setSaving(true);
    try {
      await api.patch(`/numbers/${id}`, body);
      await load();
      onChanged?.();
      toast.success('Updated');
    } catch (err) {
      toast.error('Update failed', err.message);
    } finally {
      setSaving(false);
    }
  };

  /**
   * Rent is typed in dollars and stored in cents.
   *
   * The carrier bills a monthly figure, so that is the number an operator knows;
   * sending it as typed and rounding once here is what keeps the tie between the
   * screen and the row the bill is built from.
   */
  const saveRent = async (value) => {
    const dollars = Number(String(value).replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(dollars) || dollars < 0) {
      toast.error('Rent needs a dollar amount', 'Use digits only, for example 0.85');
      return;
    }
    const cents = Math.round(dollars * 100);
    if (cents === data.number.monthlyCostCents) return;
    await patch({ monthlyCostCents: cents });
  };

  const verify = async () => {
    try {
      await api.post(`/numbers/${id}/verify`, {});
      await load();
      onChanged?.();
      toast.success('Marked verified', 'Trust score increased by 15');
    } catch (err) {
      toast.error('Could not verify', err.message);
    }
  };

  const addListing = async () => {
    if (!listing.name.trim()) return;
    try {
      const result = await api.post(`/numbers/${id}/listings`, listing);
      await load();
      onChanged?.();
      setListing({ ...listing, name: '' });
      toast[result.deduplicated ? 'info' : 'success'](
        result.deduplicated ? 'Listing already present' : 'Listing added'
      );
    } catch (err) {
      toast.error('Could not add listing', err.message);
    }
  };

  const removeListing = async (listingId) => {
    try {
      await api.del(`/listings/${listingId}`);
      await load();
      onChanged?.();
      toast.success('Listing removed');
    } catch (err) {
      toast.error('Could not remove listing', err.message);
    }
  };

  const releaseNumber = async () => {
    const label = data?.number?.display || data?.number?.e164 || 'this number';
    if (
      !window.confirm(
        `Release ${label} from this customer? It stops ringing on their line and goes back in the pool. The number stays with VoIP.ms and with this console, so it can be put on another customer.`
      )
    ) {
      return;
    }
    try {
      await api.del(`/provider/voipms/numbers/${encodeURIComponent(data.number.e164)}`);
      onChanged?.();
      onClose();
      toast.success('Number released', `${label} is free to assign to another customer`);
    } catch (err) {
      toast.error('Release failed', err.message);
    }
  };

  const deleteAtCarrier = async () => {
    const label = data?.number?.display || data?.number?.e164 || 'this number';
    if (
      !window.confirm(
        `Delete ${label} at VoIP.ms? The DID is cancelled at the carrier and cannot be recovered from this console — this is the only action that gives the number up.`
      )
    ) {
      return;
    }
    try {
      await api.del(`/provider/voipms/numbers/${encodeURIComponent(data.number.e164)}/carrier`);
      onChanged?.();
      onClose();
      toast.success('Deleted at the carrier', `${label} is no longer rented`);
    } catch (err) {
      toast.error('Delete at carrier failed', err.message);
    }
  };

  const removeNumber = async () => {
    if (!window.confirm('Delete this number and all of its listings?')) return;
    try {
      await api.del(`/numbers/${id}`);
      onChanged?.();
      onClose();
      toast.success('Number deleted');
    } catch (err) {
      toast.error('Delete failed', err.message);
    }
  };

  return (
    <Modal
      wide
      title={data ? data.number.display || prettyNumber(data.number.e164) : 'Loading…'}
      subtitle={data?.number?.id}
      onClose={onClose}
      footer={
        <>
          <Button variant="danger" icon="trash" onClick={removeNumber}>Delete</Button>
          {data?.number?.provider && !data?.number?.releasedAt ? (
            <>
              {data.number.accountId ? (
                <Button variant="ghost" icon="arrowUp" onClick={releaseNumber}>Release from customer</Button>
              ) : null}
              <Button variant="danger" icon="trash" onClick={deleteAtCarrier}>Delete at carrier</Button>
            </>
          ) : null}
          <div className="spacer" />
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button variant="primary" icon="check" onClick={verify} loading={saving}>Mark verified</Button>
        </>
      }
    >
      {loading || !data ? (
        <Loading rows={4} />
      ) : (
        <>
          <div className="grid two" style={{ gap: 12 }}>
            <Select
              label="Status"
              value={data.number.status}
              onChange={(event) => patch({ status: event.target.value })}
            >
              {['registered', 'active', 'reserved', 'ported', 'retired'].map((value) => (
                <option key={value} value={value}>{value}</option>
              ))}
            </Select>
            <Select
              label="Visibility"
              value={data.number.visibility}
              onChange={(event) => patch({ visibility: event.target.value })}
            >
              <option value="public">Public — full number</option>
              <option value="unlisted">Unlisted — masked</option>
              <option value="private">Private — hidden</option>
            </Select>
            <Select
              label="Line type"
              value={data.number.lineType}
              onChange={(event) => patch({ lineType: event.target.value })}
            >
              {['unknown', 'fixed', 'mobile', 'voip', 'tollfree', 'premium'].map((value) => (
                <option key={value} value={value}>{value}</option>
              ))}
            </Select>
            <Input
              label="Carrier / region"
              defaultValue={data.number.region}
              onBlur={(event) => patch({ region: event.target.value, carrier: event.target.value })}
              placeholder="Region or carrier"
            />
          </div>

          {data.number.provider ? (
            <div className="grid two" style={{ gap: 12 }}>
              <Input
                label={`Rent (${data.number.currency} / month)`}
                defaultValue={(data.number.monthlyCostCents / 100).toFixed(2)}
                onBlur={(event) => saveRent(event.target.value)}
                placeholder="0.85"
                hint="What the carrier charges for this line. Saving re-prices this month's rent."
              />
            </div>
          ) : null}

          <dl className="kv">
            <dt>National</dt>
            <dd className="mono">{data.number.national || '—'}</dd>
            <dt>Country</dt>
            <dd>{data.number.country || '—'}</dd>
            <dt>Trust</dt>
            <dd>{data.number.trust} / 100</dd>
            <dt>Verified</dt>
            <dd>{data.number.verifiedAt ? relativeTime(data.number.verifiedAt) : 'not yet'}</dd>
            <dt>Source</dt>
            <dd>{data.number.source}</dd>
          {data.number.provider ? (
            <>
              <dt>Carrier</dt>
              <dd>VoIP.ms · {data.number.providerRef || '—'}</dd>
              <dt>Rent</dt>
              <dd>{money(data.number.monthlyCostCents, data.number.currency)} / month</dd>
              <dt>Held by</dt>
              <dd>
                {data.number.releasedAt ? (
                  'nobody — deleted at the carrier'
                ) : data.account ? (
                  <span className="row wrap" style={{ gap: 6 }}>
                    <span>{data.account.name || data.account.email}</span>
                    <Badge tone={data.account.kind === 'customer' ? 'info' : 'neutral'}>
                      {data.account.kind === 'customer' ? 'customer' : 'staff'}
                    </Badge>
                    <Link to={`/customers/${data.account.id}`} className="tiny">
                      View in Customers →
                    </Link>
                  </span>
                ) : (
                  'nobody — in the pool, still rented'
                )}
              </dd>
              <dt>Renews</dt>
              <dd>{data.number.nextBillingAt ? relativeTime(data.number.nextBillingAt) : '—'}</dd>
              {data.number.releasedAt ? (
                <>
                  <dt>Released</dt>
                  <dd>{relativeTime(data.number.releasedAt)}</dd>
                </>
              ) : null}
            </>
          ) : null}
            <dt>Extension</dt>
            <dd>{data.extension ? `${data.extension.extension} — ${data.extension.name}` : 'not assigned'}</dd>
            <dt>Used by</dt>
            <dd>
              {data.number.voiceAgent ? (
                <div><Badge tone="info">voice agent</Badge> {data.number.voiceAgent}</div>
              ) : null}
              {data.number.interviewAgent ? (
                <div><Badge tone="info">interview agent</Badge> {data.number.interviewAgent}</div>
              ) : null}
              {!data.number.voiceAgent && !data.number.interviewAgent ? (
                <span className="dim">no voice or interview agent</span>
              ) : null}
            </dd>
          </dl>

          {data.charges?.length ? (
            <div>
              <h3 style={{ fontSize: '0.875rem', marginBottom: 6 }}>Rent history</h3>
              <div className="stack" style={{ gap: 4 }}>
                {data.charges.slice(0, 6).map((charge) => (
                  <div key={charge.id} className="row tiny">
                    <span className="mono">{charge.period}</span>
                    <Badge tone={charge.status === 'void' ? 'neutral' : 'info'}>{charge.status}</Badge>
                    <span className="right mono dim">{money(charge.amountCents, charge.currency)}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div>
            <h3 style={{ fontSize: '0.875rem', marginBottom: 8 }}>Listings ({data.listings.length})</h3>
            <div className="stack" style={{ gap: 6 }}>
              {data.listings.length ? (
                data.listings.map((item) => (
                  <div key={item.id} className="row" style={{ padding: '7px 10px', background: 'rgba(255,255,255,.03)', borderRadius: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <div className="truncate" style={{ fontWeight: 550 }}>{item.name}</div>
                      <div className="tiny dim">
                        {item.kind} · {item.city || '—'} {item.verifiedAt ? '· verified' : ''}
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="right"
                      aria-label={`Remove ${item.name}`}
                      onClick={() => removeListing(item.id)}
                    >
                      <Icon name="x" size={13} />
                    </Button>
                  </div>
                ))
              ) : (
                <p className="tiny dim">No listing yet.</p>
              )}
            </div>
          </div>

          <div className="panel stack" style={{ gap: 10 }}>
            <div className="row">
              <Icon name="plus" size={14} />
              <strong className="tiny">Attach an entity</strong>
            </div>
            <div className="grid two" style={{ gap: 10 }}>
              <Input
                label="Name"
                value={listing.name}
                onChange={(event) => setListing({ ...listing, name: event.target.value })}
                placeholder="Entity name"
              />
              <Select
                label="Kind"
                value={listing.kind}
                onChange={(event) => setListing({ ...listing, kind: event.target.value })}
              >
                {KINDS.map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </Select>
            </div>
            <Button size="sm" variant="primary" icon="plus" onClick={addListing} disabled={!listing.name.trim()}>
              Add listing
            </Button>
          </div>

          {data.calls.length ? (
            <div>
              <h3 style={{ fontSize: '0.875rem', marginBottom: 6 }}>Recent activity</h3>
              <div className="stack" style={{ gap: 4 }}>
                {data.calls.slice(0, 4).map((call) => (
                  <div key={call.id} className="row tiny">
                    <Badge tone={statusTone(call.disposition)}>{call.disposition}</Badge>
                    <span className="dim">{relativeTime(call.startedAt)}</span>
                    <span className="right mono dim">{call.duration}s</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </>
      )}
    </Modal>
  );
}
