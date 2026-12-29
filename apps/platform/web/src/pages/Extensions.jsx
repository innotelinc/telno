import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { recordedWav } from '../wav.js';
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
  Switch,
  Textarea,
  useToast,
} from '../ui.jsx';

export default function Extensions() {
  const toast = useToast();
  const [items, setItems] = useState([]);
  const [available, setAvailable] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState(null);
  const [numberFor, setNumberFor] = useState(null);
  const [editing, setEditing] = useState(null);

  const load = useCallback(async () => {
    try {
      const data = await api.get('/extensions');
      setItems(data.items);
      setAvailable(data.availableNumbers || []);
      setAccounts(data.accounts || []);
    } catch (err) {
      toast.error('Could not load extensions', err.message);
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    load();
  }, [load]);

  const toggle = async (row, field, value) => {
    try {
      const result = await api.patch(`/extensions/${row.id}`, { [field]: value });
      if (result?.scifDisabled) {
        toast.success('Recording enabled', 'SCIF was turned off for this line so calls can be recorded.');
      }
      load();
    } catch (err) {
      toast.error('Update failed', err.message);
    }
  };

  const rotate = async (row) => {
    try {
      const result = await api.post(`/extensions/${row.id}/rotate-secret`, {});
      setSecret({ extension: row.extension, secret: result.secret });
      load();
    } catch (err) {
      toast.error('Could not rotate secret', err.message);
    }
  };

  const remove = async (row) => {
    if (!window.confirm(`Delete extension ${row.extension}?`)) return;
    try {
      await api.del(`/extensions/${row.id}`);
      toast.success('Extension deleted');
      load();
    } catch (err) {
      toast.error('Delete failed', err.message);
    }
  };

  return (
    <>
      <PageHeader
        title="Extensions"
        subtitle="Every line on the system, staff and customer — saved straight to the switch"
        actions={
          <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
            New extension
          </Button>
        }
      />

      <Card bodyClass="tight">
        {loading ? (
          <div style={{ padding: 16 }}>
            <Loading rows={4} />
          </div>
        ) : items.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Ext</th>
                  <th>Name</th>
                  <th>Account</th>
                  <th>Direct number</th>
                  <th>Voicemail</th>
                  <th>DND</th>
                  <th>Recording</th>
                  <th>Forward to</th>
                  <th>Status</th>
                  <th className="align-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.map((row) => (
                  <tr key={row.id}>
                    <td className="mono" style={{ fontWeight: 600 }}>{row.extension}</td>
                    <td>
                      <div className="truncate">{row.displayName}</div>
                      {row.email ? <div className="tiny dim truncate">{row.email}</div> : null}
                    </td>
                    <td className="tiny">
                      <div className="row" style={{ gap: 6 }}>
                        <span className="truncate">{row.accountName || (row.accountKind === 'staff' ? 'Staff' : 'Unassigned')}</span>
                        <Badge tone={row.accountKind === 'staff' ? 'neutral' : 'accent'}>
                          {row.accountKind === 'staff' ? 'Staff' : 'Customer'}
                        </Badge>
                      </div>
                      <div className="dim truncate">{row.mailboxAddress || row.accountEmail || '—'}</div>
                    </td>
                    <td className="num tiny nowrap">
                      <div className="row" style={{ gap: 4, justifyContent: 'flex-start', flexWrap: 'wrap' }}>
                        {row.numbers?.length ? (
                          row.numbers.map((entry) => (
                            <span key={entry.id} className="mono">
                              {entry.display}
                            </span>
                          ))
                        ) : (
                          <span className="dim">—</span>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="edit"
                          onClick={() => setNumberFor(row)}
                          aria-label={
                            row.numbers?.length
                              ? `Change the direct numbers of extension ${row.extension}`
                              : `Add a direct number to extension ${row.extension}`
                          }
                          title={row.numbers?.length ? 'Change direct numbers' : 'Add a direct number'}
                        />
                      </div>
                    </td>
                    <td>
                      <Switch checked={row.voicemail} onChange={(value) => toggle(row, 'voicemail', value)} label="" />
                    </td>
                    <td>
                      <Switch checked={row.dnd} onChange={(value) => toggle(row, 'dnd', value)} label="" />
                    </td>
                    <td>
                      <Switch
                        checked={row.recordCalls}
                        onChange={(value) => toggle(row, 'recordCalls', value)}
                        label=""
                        title={`Record calls on extension ${row.extension}`}
                      />
                    </td>
                    <td className="tiny mono">{row.forwardTo || <span className="dim">—</span>}</td>
                    <td>
                      <Badge tone={row.enabled ? 'success' : 'neutral'}>{row.enabled ? 'active' : 'disabled'}</Badge>
                    </td>
                    <td>
                      <div className="row" style={{ justifyContent: 'flex-end', gap: 4 }}>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => toggle(row, 'enabled', !row.enabled)}
                          title={row.enabled ? 'Disable' : 'Enable'}
                        >
                          {row.enabled ? 'Disable' : 'Enable'}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="edit"
                          onClick={() => setEditing(row)}
                          aria-label={`Edit extension ${row.extension}`}
                          title="Edit extension"
                        />
                        <Button size="sm" variant="ghost" icon="key" onClick={() => rotate(row)} title="Rotate SIP secret" />
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="trash"
                          onClick={() => remove(row)}
                          aria-label={`Delete extension ${row.extension}`}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="users" title="No extensions yet">
            Create one to generate a SIP endpoint and voicemail box.
          </Empty>
        )}
      </Card>

      <p className="tiny dim">
        Saving an extension writes <span className="mono">pjsip.conf</span> and reloads the switch straight
        away — there is no apply step, and a change is live the moment it is saved.
      </p>

      {creating ? (
        <CreateExtension
          availableNumbers={available}
          availableAccounts={accounts}
          onClose={() => setCreating(false)}
          onSaved={(result) => {
            load();
            setSecret({ extension: result.extension.extension, secret: result.secret });
          }}
        />
      ) : null}

      {numberFor ? (
        <DirectNumber
          row={numberFor}
          availableNumbers={available}
          onClose={() => setNumberFor(null)}
          onSaved={() => {
            setNumberFor(null);
            load();
          }}
        />
      ) : null}

      {editing ? (
        <EditExtension
          row={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      ) : null}

      {secret ? (
        <Modal title="SIP credentials" subtitle={`Extension ${secret.extension} — shown once`} onClose={() => setSecret(null)}>
          <p className="tiny muted">
            Configure the device with these credentials. The secret is stored hashed-in-config on the switch and is
            not retrievable later; rotate it if it leaks.
          </p>
          <div className="panel stack" style={{ gap: 8 }}>
            <div className="row">
              <span className="tiny dim" style={{ width: 90 }}>Username</span>
              <span className="mono">{secret.extension}</span>
            </div>
            <div className="row">
              <span className="tiny dim" style={{ width: 90 }}>Password</span>
              <span className="mono truncate">{secret.secret}</span>
              <Button
                size="sm"
                variant="ghost"
                icon="copy"
                className="right"
                onClick={() => {
                  navigator.clipboard?.writeText(`${secret.extension}:${secret.secret}`);
                  toast.success('Copied');
                }}
              >
                Copy
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

const price = (cents, currency = 'USD') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format((Number(cents) || 0) / 100);

/**
 * A new line gets its number one of two ways, and no other:
 *
 *   inventory  a registry row no line answers yet, linked as it is saved
 *   buy        a DID searched at the carrier by area code (or ZIP) and bought
 *
 * A free-typed number was the old third way, and it was how a line could end up
 * showing a number the registry had never heard of. Both paths here end with the
 * registry row named, so the line and the registry cannot drift.
 */
function CreateExtension({ onClose, onSaved, availableNumbers = [], availableAccounts = [] }) {
  const toast = useToast();
  const [form, setForm] = useState({
    extension: '',
    displayName: '',
    email: '',
    account: '',
    number: '',
    voicemail: true,
  });
  const [mode, setMode] = useState('inventory');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState({ q: '', region: '' });
  const [found, setFound] = useState([]);
  const [searching, setSearching] = useState(false);
  const [buying, setBuying] = useState('');
  // A line answers every number listed here; the primary is what outbound calls present.
  const [extra, setExtra] = useState([]);
  const [added, setAdded] = useState('');

  const lookup = async () => {
    const q = search.q.trim();
    if (!q) {
      setError('Enter an area code or ZIP code to search.');
      return;
    }
    setSearching(true);
    setError('');
    try {
      const result = await api.get(
        `/provider/voipms/search?q=${encodeURIComponent(q)}&region=${encodeURIComponent(
          search.region.trim().toUpperCase()
        )}&limit=12`
      );
      setFound(result.items || []);
      if (!result.items?.length) setError('No numbers came back for that search. Try another area code or state.');
    } catch (err) {
      setError(err.message);
    } finally {
      setSearching(false);
    }
  };

  const buy = async (did) => {
    setBuying(did);
    setError('');
    try {
      const result = await api.post('/provider/voipms/numbers', {
        did,
        account: form.account.trim() || undefined,
      });
      const bought = result.ordered?.[0];
      if (!bought) throw new Error(result.message || 'The carrier did not sell that number');
      // The extension normally is the DID: fill it when nothing was typed.
      const digits = String(bought.e164 || '').replace(/\D/g, '').slice(-10);
      setForm((current) => ({ ...current, number: bought.e164, extension: current.extension || digits }));
      setFound((current) => current.map((item) => (item.e164 === bought.e164 ? { ...item, alreadyHeld: true } : item)));
      toast.success('Number purchased', `${bought.display || bought.e164} will answer this line once it is saved.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBuying('');
    }
  };

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await api.post('/extensions', { ...form, additionalNumbers: extra });
      toast.success('Extension created', `Assign ${result.extension.extension} to a device`);
      onSaved(result);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="New extension"
      subtitle="A SIP endpoint, a voicemail box and one number from the registry"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={submit} loading={busy}>Create</Button>
        </>
      }
    >
      <div className="grid two" style={{ gap: 12 }}>
        <Input
          label="Extension"
          value={form.extension}
          onChange={(event) => setForm({ ...form, extension: event.target.value })}
          placeholder="108 or 4132951200"
          className="mono"
          hint="2–10 digits. A customer line is normally its DID."
          autoFocus
        />
        <Input
          label="Display name"
          value={form.displayName}
          onChange={(event) => setForm({ ...form, displayName: event.target.value })}
          placeholder="Front desk"
        />
        <Input
          label="Email"
          type="email"
          value={form.email}
          onChange={(event) => setForm({ ...form, email: event.target.value })}
          placeholder="desk@example.com"
          hint="Voicemail notifications"
        />
        <Select
          label="Customer account"
          value={form.account}
          onChange={(event) => {
            const account = availableAccounts.find((row) => row.email === event.target.value);
            setForm({ ...form, account: event.target.value, email: form.email || account?.email || '' });
          }}
          hint="Chosen, never typed. Leave blank for a staff line; a staff line uses the shared staff inbox."
        >
          <option value="">Staff line (no customer account)</option>
          {availableAccounts.map((row) => (
            <option key={row.id} value={row.email}>
              {row.name || row.email} · {row.email}
            </option>
          ))}
        </Select>
      </div>

      <div className="stack" style={{ gap: 8, marginTop: 14 }}>
        <span className="tiny dim">Direct number</span>
        <div className="row" style={{ gap: 8 }}>
          <Button
            size="sm"
            variant={mode === 'inventory' ? 'primary' : 'ghost'}
            onClick={() => {
              setMode('inventory');
              setError('');
            }}
          >
            Assign from inventory
          </Button>
          <Button
            size="sm"
            variant={mode === 'buy' ? 'primary' : 'ghost'}
            onClick={() => {
              setMode('buy');
              setError('');
            }}
          >
            Buy a new number
          </Button>
        </div>

        {mode === 'inventory' ? (
          availableNumbers.length ? (
            <Select
              label="Number in the registry"
              value={form.number}
              onChange={(event) => {
                const digits = String(event.target.value || '').replace(/\D/g, '').slice(-10);
                setForm({ ...form, number: event.target.value, extension: form.extension || digits });
              }}
            >
              <option value="">No direct number</option>
              {availableNumbers.map((item) => (
                <option key={item.id} value={item.e164}>
                  {item.display}
                  {item.region ? ` · ${item.region}` : ''}
                </option>
              ))}
            </Select>
          ) : (
            <p className="tiny dim" style={{ margin: 0 }}>
              No unassigned numbers are in the registry. Buy one here, or release a number from another line first.
            </p>
          )
        ) : (
          <>
            <div className="grid two" style={{ gap: 12 }}>
              <Input
                label="Area code or ZIP code"
                value={search.q}
                onChange={(event) => setSearch({ ...search, q: event.target.value })}
                placeholder="413"
                className="mono"
              />
              <Input
                label="State (optional)"
                value={search.region}
                maxLength={2}
                onChange={(event) => setSearch({ ...search, region: event.target.value.toUpperCase() })}
                placeholder="MA"
                hint="Two-letter state or province."
              />
            </div>
            <Button size="sm" onClick={lookup} loading={searching}>
              Search available numbers
            </Button>
            {found.length ? (
              <div className="stack" style={{ gap: 4 }}>
                {found.map((item) => (
                  <div key={item.e164} className="row" style={{ gap: 10, justifyContent: 'space-between' }}>
                    <span className="mono">{item.display}</span>
                    <span className="tiny dim" style={{ flex: 1 }}>
                      {item.region || item.country || ''}
                    </span>
                    <Button
                      size="sm"
                      variant={form.number === item.e164 ? 'primary' : 'ghost'}
                      loading={buying === item.e164}
                      disabled={item.alreadyHeld || (!!buying && buying !== item.e164)}
                      onClick={() => buy(item.e164)}
                    >
                      {form.number === item.e164
                        ? 'Selected'
                        : item.alreadyHeld
                          ? 'Already held'
                          : 'Buy'}
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
            {form.number ? (
              <p className="tiny dim" style={{ margin: 0 }}>
                Selected number: <span className="mono">{form.number}</span>
              </p>
            ) : null}
          </>
        )}
      </div>

      <Switch
        checked={form.voicemail}
        onChange={(value) => setForm({ ...form, voicemail: value })}
        label="Create a voicemail box"
      />
      <div className="stack" style={{ gap: 8, marginTop: 14 }}>
        <span className="tiny dim">Also rings this extension</span>
        {extra.length ? (
          <div className="row wrap" style={{ gap: 6 }}>
            {extra.map((number) => (
              <span
                key={number}
                className="row mono tiny"
                style={{
                  gap: 6,
                  padding: '4px 8px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                }}
              >
                {number}
                <button
                  type="button"
                  className="btn ghost sm"
                  aria-label={`Stop ringing ${number}`}
                  title="Remove this number"
                  onClick={() => setExtra((current) => current.filter((entry) => entry !== number))}
                >
                  x
                </button>
              </span>
            ))}
          </div>
        ) : (
          <span className="tiny dim">No other numbers yet.</span>
        )}
        <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
          <Input
            label="Add a number"
            value={added}
            onChange={(event) => setAdded(event.target.value)}
            placeholder="+1 774 505 7135"
            className="mono"
            hint="A second DID that should ring the same line once it is created."
          />
          <Button
            size="sm"
            variant="ghost"
            disabled={!added.trim() || added.trim() === form.number || extra.includes(added.trim())}
            onClick={() => {
              const next = added.trim();
              setExtra((current) => (current.includes(next) ? current : [...current, next]));
              setAdded('');
            }}
          >
            Add
          </Button>
        </div>
        {availableNumbers.filter((item) => item.e164 !== form.number && !extra.includes(item.e164)).length ? (
          <div className="row wrap" style={{ gap: 6 }}>
            {availableNumbers
              .filter((item) => item.e164 !== form.number && !extra.includes(item.e164))
              .slice(0, 6)
              .map((item) => (
                <Button
                  key={item.id}
                  size="sm"
                  variant="ghost"
                  onClick={() => setExtra((current) => [...current, item.e164])}
                  title={`Ring ${item.display} here`}
                >
                  {item.display}
                </Button>
              ))}
          </div>
        ) : null}
      </div>

      {error ? <p className="tiny" style={{ color: 'var(--danger)' }}>{error}</p> : null}
    </Modal>
  );
}

/**
 * Edit the line itself: its code, the name on it, the mailbox address, the
 * owner and where an unanswered call is forwarded.
 *
 * The code is a field like any other because it is a row in the database that
 * every generated file is rebuilt from — renaming a line is a save, not a
 * delete-and-recreate that would lose its secret and its mailbox. The direct
 * number keeps its own pencil: it is a registry row, not a field of the line.
 */
/**
 * Per-number voicemail greetings for one line.
 *
 * A line that answers more than one number can greet callers differently on
 * each, while every message still arrives in the line's one voicemail. The copy
 * here names numbers and never an internal identifier, because the same screen
 * serves every tenant on the platform.
 */
function NumberGreetings({ line, clones = [], lineVoice = '' }) {
  const [numbers, setNumbers] = useState(null);
  const [drafts, setDrafts] = useState({});
  const [voices, setVoices] = useState({});
  const [busy, setBusy] = useState('');

  useEffect(() => {
    let live = true;
    api
      .get(`/extensions/${line.id}/greetings`)
      .then((data) => {
        if (live) setNumbers(data.numbers || []);
      })
      .catch(() => {
        if (live) setNumbers([]);
      });
    return () => {
      live = false;
    };
  }, [line.id]);

  if (!numbers || numbers.length < 2) return null;

  const save = async (number) => {
    setBusy(number.numberId);
    try {
      const draft = drafts[number.numberId];
      const voice = voices[number.numberId] === undefined ? number.voice || '' : voices[number.numberId];
      const result = await api.put(`/extensions/${line.id}/numbers/${number.numberId}/greeting`, {
        unavailable: draft === undefined ? number.unavailable : draft,
        voice,
      });
      setNumbers((current) =>
        current.map((entry) => (entry.numberId === number.numberId ? result.number : entry)),
      );
      setDrafts((current) => ({ ...current, [number.numberId]: undefined }));
      setVoices((current) => ({ ...current, [number.numberId]: undefined }));
      toast.success(
        result.number.own ? 'Greeting saved' : 'Back to the line’s greeting',
        result.number.own
          ? `${number.display} greets its own callers. Messages still arrive in this line’s voicemail.`
          : `${number.display} greets callers the same way the line does.`,
      );
    } catch (error) {
      toast.error('Could not save the greeting', error.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="stack" style={{ gap: 10 }}>
      <span className="tiny dim">Greetings by number</span>
      <p className="tiny dim" style={{ margin: 0 }}>
        Each number can greet callers in its own words. Messages still arrive in this line’s voicemail,
        whichever number was dialled.
      </p>
      {numbers.map((number) => {
        const draft = drafts[number.numberId];
        const value = draft === undefined ? number.unavailable : draft;
        return (
          <div key={number.numberId} className="panel" style={{ padding: 12 }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span className="mono small">{number.display}</span>
              <Badge tone={number.own ? 'info' : 'neutral'}>
                {number.own ? 'Own greeting' : 'Line’s greeting'}
              </Badge>
            </div>
            <Textarea
              value={value}
              onChange={(event) => setDrafts({ ...drafts, [number.numberId]: event.target.value })}
              rows={2}
              maxLength={600}
              placeholder={number.effectiveUnavailable || 'The words this line greets with today.'}
              hint={
                number.uploaded?.unavail && number.own
                  ? 'A recording of its own is playing. Save words here to replace it.'
                  : 'Leave this empty and the number greets callers the way the line does.'
              }
            />
            <Select
              label="Voice for this number"
              value={voices[number.numberId] === undefined ? number.voice || '' : voices[number.numberId]}
              onChange={(event) => setVoices({ ...voices, [number.numberId]: event.target.value })}
            >
              <option value="">{lineVoice ? 'Same as the line\u2019s voice' : 'Platform voice'}</option>
              {clones.map((clone) => (
                <option key={clone.id} value={clone.voice}>
                  {clone.name} (cloned)
                </option>
              ))}
              {(voices[number.numberId] ?? number.voice) &&
              !clones.some((clone) => clone.voice === (voices[number.numberId] ?? number.voice)) ? (
                <option value={voices[number.numberId] ?? number.voice}>Cloned voice (no longer on this account)</option>
              ) : null}
            </Select>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
              <Button
                size="sm"
                variant="ghost"
                loading={busy === number.numberId}
                onClick={() => save({ ...number, unavailable: '' })}
              >
                Use the line’s greeting
              </Button>
              <Button size="sm" loading={busy === number.numberId} onClick={() => save(number)}>
                Save
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function EditExtension({ row, onClose, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState({
    extension: row.extension || '',
    displayName: row.displayName || '',
    email: row.email || '',
    forwardTo: row.forwardTo || '',
    voicemail: !!row.voicemail,
    recordCalls: !!row.recordCalls,
    voiceAgentsOptOut: !!row.voiceAgentsOptOut,
  });
  const [greeting, setGreeting] = useState({
    unavailable: row.greetingUnavailable || '',
    busy: row.greetingBusy || '',
    uploaded: row.greetingUploaded || { unavail: false, busy: false },
  });
  const [busy, setBusy] = useState(false);
  const [composing, setComposing] = useState('');
  const [uploading, setUploading] = useState('');
  const [error, setError] = useState('');
  // The voice the greeting is spoken in. Empty is the platform's own; a cloned
  // voice is the account's own recording, learned by the provider behind
  // ELEVENLABS_API_KEY. Clones belong to the account, not the line.
  const [voice, setVoice] = useState(row.greetingVoice || '');
  const [clones, setClones] = useState({ configured: false, provider: null, items: [] });
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneName, setCloneName] = useState('');
  const [cloneSample, setCloneSample] = useState(null);
  const [cloneImport, setCloneImport] = useState(null);
  const [cloneSpeaker, setCloneSpeaker] = useState('self');
  const [cloneConsent, setCloneConsent] = useState(false);
  const [cloneConsentAudio, setCloneConsentAudio] = useState(null);
  const [cloneBusy, setCloneBusy] = useState('');
  const [cloneError, setCloneError] = useState('');
  const [echo, setEcho] = useState({ configured: false, loading: false, items: [], error: '' });
  const [echoConsent, setEchoConsent] = useState({});
  const [echoBusy, setEchoBusy] = useState('');

  useEffect(() => {
    api
      .get('/voice-clones')
      .then((data) =>
        setClones({ configured: !!data.configured, provider: data.provider || null, items: data.items || [] })
      )
      .catch(() => {
        /* the greeting still saves with the platform voice */
      });
  }, []);

  // Echo voices are read when the clone panel opens, so an Echo server
  // that is down or unset never blocks the rest of the extension form.
  useEffect(() => {
    if (!cloneOpen) return undefined;
    let cancelled = false;
    setEcho((current) => ({ ...current, loading: true, error: '' }));
    api
      .get('/voice-clones/echo')
      .then((data) => {
        if (cancelled) return;
        setEcho({ configured: !!data.configured, loading: false, items: data.items || [], error: '' });
      })
      .catch((err) => {
        if (cancelled) return;
        setEcho({ configured: false, loading: false, items: [], error: err.message });
      });
    return () => {
      cancelled = true;
    };
  }, [cloneOpen]);

  /** A sample from the microphone, decoded by this page like the voiceprint one. */
  const recordCloneSample = async () => {
    setCloneBusy('record');
    setCloneError('');
    setCloneImport(null);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot reach the microphone');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      try {
        const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(
          (candidate) => window.MediaRecorder?.isTypeSupported?.(candidate)
        );
        const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
        const chunks = [];
        recorder.ondataavailable = (event) => {
          if (event.data?.size) chunks.push(event.data);
        };
        const done = new Promise((resolve) => {
          recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
        });
        recorder.start();
        // Twenty seconds of ordinary speech is more than a clone needs and less
        // than anyone is willing to talk to a dialog.
        await new Promise((resolve) => setTimeout(resolve, 20000));
        recorder.stop();
        const wav = await recordedWav(await done, { maxSeconds: 30 });
        setCloneSample({ base64: wav.base64, seconds: wav.seconds });
      } finally {
        stream.getTracks().forEach((track) => track.stop());
      }
    } catch (err) {
      setCloneError(err.message);
    } finally {
      setCloneBusy('');
    }
  };

  const chooseCloneSample = async (file) => {
    if (!file) return;
    setCloneError('');
    setCloneImport(null);
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('That file could not be read'));
        reader.readAsDataURL(file);
      });
      setCloneSample({ base64: dataUrl });
    } catch (err) {
      setCloneError(err.message);
    }
  };

  /** A voice exported from Echo: already cleaned, scored and paired with its consent note. */
  const chooseCloneImport = async (file) => {
    if (!file) return;
    setCloneError('');
    try {
      let parsed;
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        throw new Error('That file is not valid JSON');
      }
      if (!['echo.voice.v1', 'echoform.voice.v1'].includes(parsed?.format) || !parsed?.sample?.base64) {
        throw new Error('That file is not an Echo voice export');
      }
      const name = String(parsed.voice?.name || '').trim().slice(0, 60);
      const type = String(parsed.voice?.consent_type || '').trim().toLowerCase();
      setCloneSample(null);
      setCloneImport({
        export: parsed,
        filename: file.name,
        name,
        seconds: Number(parsed.voice?.duration_s || parsed.sample?.duration_s || 0),
      });
      if (name && !cloneName.trim()) setCloneName(name);
      setCloneSpeaker(type === 'permission' || type === 'other' ? 'other' : 'self');
      setCloneConsent(false);
      setCloneConsentAudio(null);
    } catch (err) {
      setCloneError(err.message);
    }
  };

  const chooseConsentAudio = async (file) => {
    if (!file) return;
    setCloneError('');
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('That consent recording could not be read'));
        reader.readAsDataURL(file);
      });
      setCloneConsentAudio({ base64: dataUrl, name: file.name || 'Consent recording' });
    } catch (err) {
      setCloneError(err.message);
    }
  };

  const chooseEchoConsent = async (voiceId, file) => {
    if (!file) return;
    setCloneError('');
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('That consent recording could not be read'));
        reader.readAsDataURL(file);
      });
      setEchoConsent((current) => ({
        ...current,
        [voiceId]: { base64: dataUrl, name: file.name || 'Consent recording' },
      }));
    } catch (err) {
      setCloneError(err.message);
    }
  };

  const importEcho = async (item) => {
    setEchoBusy(item.id);
    setCloneError('');
    try {
      const result = await api.post('/voice-clones/echo/import', {
        voiceId: item.id,
        consentAudio: echoConsent[item.id]?.base64,
      });
      const data = await api.get('/voice-clones');
      setClones({ configured: !!data.configured, provider: data.provider || null, items: data.items || [] });
      setVoice(result.clone.voice);
      setEcho((current) => ({
        ...current,
        items: current.items.map((entry) =>
          entry.id === item.id ? { ...entry, importedCloneId: result.clone.id } : entry
        ),
      }));
      toast.success(
        result.existing ? 'Already imported' : 'Voice imported from Echo',
        result.existing
          ? `“${result.clone.name}” is selected for the greeting.`
          : `“${result.clone.name}” is now a clone on this account and is selected for the greeting.`
      );
    } catch (err) {
      setCloneError(err.message);
    } finally {
      setEchoBusy('');
    }
  };

  const createClone = async () => {
    if (!cloneSample && !cloneImport) return;
    const imported = Boolean(cloneImport);
    setCloneBusy('create');
    setCloneError('');
    try {
      const payload = cloneImport
        ? { name: cloneName.trim() || cloneImport.name, export: cloneImport.export }
        : { name: cloneName, base64: cloneSample.base64, mime: 'audio/wav' };
      payload.consent = {
        confirmed: true,
        speaker: cloneSpeaker,
        statement:
          cloneSpeaker === 'self'
            ? 'I am the speaker and I consent to this account cloning my voice.'
            : 'The speaker recorded explicit consent for this account to clone their voice from this sample.',
      };
      if (cloneSpeaker === 'other' && cloneConsentAudio) payload.consentAudio = cloneConsentAudio.base64;
      const result = await api.post('/voice-clones', payload);
      const data = await api.get('/voice-clones');
      setClones({ configured: !!data.configured, provider: data.provider || null, items: data.items || [] });
      setVoice(result.clone.voice);
      setCloneOpen(false);
      setCloneName('');
      setCloneSample(null);
      setCloneImport(null);
      setCloneSpeaker('self');
      setCloneConsent(false);
      setCloneConsentAudio(null);
      toast.success(
        imported ? 'Voice imported from Echo' : 'Voice cloned',
        'The consent record is saved with the voice. Save the greeting to hear it on the next call.'
      );
    } catch (err) {
      setCloneError(err.message);
    } finally {
      setCloneBusy('');
    }
  };

  const save = async () => {
    if (!form.displayName.trim()) {
      setError('A display name is required.');
      return;
    }
    if (!/^\d{2,10}$/.test(form.extension.trim())) {
      setError('An extension is 2 to 10 digits, for example 101 or 4132951200.');
      return;
    }
    const patch = {};
    if (form.extension.trim() !== row.extension) patch.extension = form.extension.trim();
    if (form.displayName.trim() !== (row.displayName || '')) patch.displayName = form.displayName.trim();
    if (form.email.trim() !== (row.email || '')) patch.email = form.email.trim();
    if (form.forwardTo.trim() !== (row.forwardTo || '')) patch.forwardTo = form.forwardTo.trim();
    if (form.voicemail !== !!row.voicemail) patch.voicemail = form.voicemail;
    if (form.recordCalls !== !!row.recordCalls) patch.recordCalls = form.recordCalls;
    if (form.voiceAgentsOptOut !== !!row.voiceAgentsOptOut) patch.voiceAgentsOptOut = form.voiceAgentsOptOut;
    const greetingChanged =
      form.voicemail &&
      (greeting.unavailable !== (row.greetingUnavailable || '') ||
        greeting.busy !== (row.greetingBusy || '') ||
        voice !== (row.greetingVoice || ''));
    if (!Object.keys(patch).length && !greetingChanged) {
      setError('Nothing has changed yet.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      let scifOff = false;
      if (Object.keys(patch).length) {
        const saved = await api.patch(`/extensions/${row.id}`, patch);
        scifOff = !!saved?.scifDisabled;
      }
      let spoken = null;
      if (greetingChanged) {
        const result = await api.put(`/extensions/${row.id}/greeting`, { ...greeting, voice });
        spoken = result.greeting;
      }
      toast.success(
        'Extension updated',
        scifOff
          ? 'Recording is on; SCIF was turned off for this line'
          : spoken
            ? 'The greeting has been recorded and is on the switch'
            : patch.extension
              ? `Calls to ${patch.extension} now ring this line`
              : 'The switch has the change'
      );
      onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  /** Ask the platform's model for a draft. The operator still saves it. */
  const composeGreetingDraft = async (kind) => {
    setComposing(kind);
    setError('');
    try {
      const result = await api.post(`/extensions/${row.id}/greeting/compose`, { kind });
      const field = kind === 'busy' ? 'busy' : 'unavailable';
      setGreeting((current) => ({ ...current, [field]: result.draft.text }));
      toast.success(
        result.draft.source === 'ai' ? 'Draft written by the model' : 'Default draft',
        result.draft.source === 'ai' ? 'Edit it if you like, then save.' : 'The model is not configured, so this is the platform default.'
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setComposing('');
    }
  };

  /** A customer's own recording; the server normalises it to what Asterisk plays. */
  const uploadGreeting = async (kind, file) => {
    if (!file) return;
    setUploading(kind);
    setError('');
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('That file could not be read'));
        reader.readAsDataURL(file);
      });
      const result = await api.put(`/extensions/${row.id}/greeting/audio`, {
        kind,
        base64: dataUrl,
        mime: file.type || 'audio/wav',
      });
      setGreeting((current) => ({ ...current, uploaded: result.greeting.uploaded }));
      toast.success('Recording uploaded', 'The switch plays it on the next call.');
    } catch (err) {
      setError(err.message);
    } finally {
      setUploading('');
    }
  };

  return (
    <Modal
      title={`Edit extension ${row.extension}`}
      subtitle="Saved to the switch as it is saved here"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} loading={busy}>
            Save
          </Button>
        </>
      }
    >
      <div className="grid two" style={{ gap: 12 }}>
        <Input
          label="Extension"
          value={form.extension}
          onChange={(event) => setForm({ ...form, extension: event.target.value })}
          className="mono"
          hint="2–10 digits. Renaming moves the SIP endpoint and its mailbox."
          autoFocus
        />
        <Input
          label="Display name"
          value={form.displayName}
          onChange={(event) => setForm({ ...form, displayName: event.target.value })}
          placeholder="Front desk"
        />
        <Input
          label="Contact email"
          type="email"
          value={form.email}
          onChange={(event) => setForm({ ...form, email: event.target.value })}
          placeholder="desk@example.com"
          hint="The email on the account. Changing it here changes it everywhere: sign-in, notices and voicemail."
        />
        <Input
          label="Customer account email"
          value={row.mailboxAddress || '—'}
          readOnly
          disabled
          className="mono"
          hint={
            row.accountKind === 'staff'
              ? `Shared staff inbox — ${row.mailboxAlias || 'this extension'} is this line's alias.`
              : 'Assigned from the DID this account bought. It is not editable.'
          }
        />
      </div>
      <div className="stack" style={{ gap: 8, marginTop: 14 }}>
        <Input
          label="Forward to"
          value={form.forwardTo}
          onChange={(event) => setForm({ ...form, forwardTo: event.target.value })}
          placeholder="103 or a phone number"
          className="mono"
          hint="The line rings first; an unanswered call goes here, then to its own voicemail."
        />
      </div>
      <Switch
        checked={form.voicemail}
        onChange={(value) => setForm({ ...form, voicemail: value })}
        label="Voicemail box"
      />
      <Switch
        checked={form.recordCalls}
        onChange={(value) => setForm({ ...form, recordCalls: value })}
        label="Record calls on this line"
      />
      {row.scif && form.recordCalls ? (
        <p className="tiny dim" style={{ marginTop: -4 }}>
          This line is SCIF. Saving turns SCIF off so the switch records its calls.
        </p>
      ) : null}
      {row.hasAccount && row.accountKind === 'customer' ? (
        <Switch
          checked={form.voiceAgentsOptOut}
          onChange={(value) => setForm({ ...form, voiceAgentsOptOut: value })}
          label="Opt this account out of voice agents"
        />
      ) : null}
      <p className="tiny dim" style={{ marginTop: -4 }}>
        Voice agents are included on every service and are on unless the account opts out. This is the
        only switch: there is no add-on to buy and no way to be left without one by accident.
      </p>
      {form.voicemail ? (
        <div className="stack" style={{ gap: 10, marginTop: 4 }}>
          <NumberGreetings line={row} clones={clones.items} lineVoice={voice} />
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="tiny dim">Voicemail greeting</span>
            <div className="row" style={{ gap: 6 }}>
              <Button
                size="sm"
                variant="ghost"
                icon="sparkle"
                loading={composing === 'unavail'}
                onClick={() => composeGreetingDraft('unavail')}
              >
                Write with AI
              </Button>
              <label className="btn ghost sm" style={{ cursor: 'pointer' }}>
                {uploading === 'unavail' ? 'Uploading…' : 'Upload recording'}
                <input
                  type="file"
                  accept="audio/*"
                  style={{ display: 'none' }}
                  onChange={(event) => {
                    uploadGreeting('unavail', event.target.files?.[0]);
                    event.target.value = '';
                  }}
                />
              </label>
            </div>
          </div>
          <Textarea
            value={greeting.unavailable}
            onChange={(event) => setGreeting({ ...greeting, unavailable: event.target.value })}
            rows={3}
            maxLength={600}
            placeholder={`Default: You have reached ${form.displayName || 'this line'}. Please leave a message after the tone.`}
            hint={
              greeting.uploaded?.unavail
                ? 'An uploaded recording is playing. Save new words here to replace it with a generated voice.'
                : 'Generated voice, or write a draft with the model. Leave empty to use the default.'
            }
          />
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="tiny dim">Busy greeting</span>
            <div className="row" style={{ gap: 6 }}>
              <Button
                size="sm"
                variant="ghost"
                icon="sparkle"
                loading={composing === 'busy'}
                onClick={() => composeGreetingDraft('busy')}
              >
                Write with AI
              </Button>
              <label className="btn ghost sm" style={{ cursor: 'pointer' }}>
                {uploading === 'busy' ? 'Uploading…' : 'Upload recording'}
                <input
                  type="file"
                  accept="audio/*"
                  style={{ display: 'none' }}
                  onChange={(event) => {
                    uploadGreeting('busy', event.target.files?.[0]);
                    event.target.value = '';
                  }}
                />
              </label>
            </div>
          </div>
          <Textarea
            value={greeting.busy}
            onChange={(event) => setGreeting({ ...greeting, busy: event.target.value })}
            rows={2}
            maxLength={600}
            placeholder="Default: The line is busy. Please leave a message after the tone."
            hint={
              greeting.uploaded?.busy
                ? 'An uploaded recording is playing. Save new words here to replace it with a generated voice.'
                : 'Generated for every line. Leave empty to keep the default.'
            }
          />
          <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'flex-end', gap: 8 }}>
            <Select label="Voice" value={voice} onChange={(event) => setVoice(event.target.value)}>
              <option value="">Platform voice</option>
              {clones.items.map((clone) => (
                <option key={clone.id} value={clone.voice}>
                  {clone.name} (cloned)
                </option>
              ))}
              {voice && !clones.items.some((clone) => clone.voice === voice) ? (
                <option value={voice}>Cloned voice (no longer on this account)</option>
              ) : null}
            </Select>
            <Button size="sm" variant="ghost" icon="wave" onClick={() => setCloneOpen((open) => !open)}>
              Clone a voice
            </Button>
          </div>
          <p className="tiny dim" style={{ margin: 0 }}>
            {clones.configured
              ? `Voice cloning is ready${clones.provider === 'chatterbox' ? ' with local Chatterbox' : clones.provider === 'elevenlabs' ? ' with ElevenLabs' : ''}. A cloned voice speaks the greeting in that voice. Saving the greeting re-records it.`
              : voice
                ? 'Voice cloning is not configured on this platform; saving this line falls back to the platform voice.'
                : 'Set CHATTERBOX_URL for the local Chatterbox service, or store ELEVENLABS_API_KEY in the vault (Settings), to clone a voice from a recording.'}
          </p>
          {cloneOpen ? (
            <div className="panel" style={{ padding: 12 }}>
              <div className="stack">
                <div className="panel" style={{ padding: 12 }}>
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <strong>Import from Echo</strong>
                    <Badge tone={echo.configured ? 'success' : 'neutral'}>
                      {echo.loading ? 'Reading…' : echo.configured ? 'Connected' : 'Not configured'}
                    </Badge>
                  </div>
                  {echo.error ? (
                    <p className="tiny" style={{ color: 'var(--danger)', margin: '6px 0 0' }}>
                      {echo.error}
                    </p>
                  ) : !echo.configured && !echo.loading ? (
                    <p className="tiny dim" style={{ margin: '6px 0 0' }}>
                      Set ECHO_URL and ECHO_API_KEY on the platform to import voices from Echo.
                    </p>
                  ) : null}
                  {echo.configured && !echo.loading && !echo.error && !echo.items.length ? (
                    <p className="tiny dim" style={{ margin: '6px 0 0' }}>
                      No voices in Echo yet.
                    </p>
                  ) : null}
                  {echo.items.map((item) => (
                    <div
                      key={item.id}
                      className="row"
                      style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginTop: 8 }}
                    >
                      <div>
                        <strong>{item.name}</strong>
                        <p className="tiny dim" style={{ margin: '2px 0 0' }}>
                          {[
                            item.description,
                            item.consentType === 'permission'
                              ? 'someone else — permission'
                              : item.consentType === 'synthetic'
                                ? 'synthetic voice'
                                : 'own voice',
                            item.durationSeconds ? `${Number(item.durationSeconds).toFixed(1)}s` : '',
                            item.qualityScore != null ? `score ${item.qualityScore}` : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                        {item.consentNote ? (
                          <p className="tiny dim" style={{ margin: '2px 0 0' }}>
                            Note: {item.consentNote}
                          </p>
                        ) : null}
                      </div>
                      <div className="row wrap" style={{ gap: 6, justifyContent: 'flex-end' }}>
                        {item.importedCloneId ? (
                          <>
                            <Badge tone="success">Imported</Badge>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setVoice(`clone:${item.importedCloneId}`)}
                            >
                              Use
                            </Button>
                          </>
                        ) : (
                          <>
                            {item.consentType === 'permission' ? (
                              <label className="btn ghost sm" style={{ cursor: 'pointer' }}>
                                {echoConsent[item.id] ? 'Consent ready' : 'Consent recording'}
                                <input
                                  type="file"
                                  accept="audio/*"
                                  style={{ display: 'none' }}
                                  onChange={(event) => {
                                    chooseEchoConsent(item.id, event.target.files?.[0]);
                                    event.target.value = '';
                                  }}
                                />
                              </label>
                            ) : null}
                            <Button
                              size="sm"
                              variant="primary"
                              loading={echoBusy === item.id}
                              disabled={
                                echoBusy === item.id ||
                                (item.consentType === 'permission' && !echoConsent[item.id])
                              }
                              title={
                                item.consentType === 'permission' && !echoConsent[item.id]
                                  ? 'Upload the speaker’s own consent recording first'
                                  : 'Copy this voice and its reference clip into Telno'
                              }
                              onClick={() => importEcho(item)}
                            >
                              Import
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                <Input
                  label="Name this voice"
                  value={cloneName}
                  onChange={(event) => setCloneName(event.target.value)}
                  placeholder="Front desk"
                  hint="What the panel calls it. It is stored against this account."
                />
                <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="mic"
                    loading={cloneBusy === 'record'}
                    onClick={recordCloneSample}
                  >
                    {cloneBusy === 'record' ? 'Recording 20 s…' : cloneSample ? 'Record again' : 'Record 20 seconds'}
                  </Button>
                  <label className="btn ghost sm" style={{ cursor: 'pointer' }}>
                    Upload a sample
                    <input
                      type="file"
                      accept="audio/*"
                      style={{ display: 'none' }}
                      onChange={(event) => {
                        chooseCloneSample(event.target.files?.[0]);
                        event.target.value = '';
                      }}
                    />
                  </label>
                  <label className="btn ghost sm" style={{ cursor: 'pointer' }}>
                    Import Echo export
                    <input
                      type="file"
                      accept=".json,.echo.json,.echoform.json,application/json"
                      style={{ display: 'none' }}
                      onChange={(event) => {
                        chooseCloneImport(event.target.files?.[0]);
                        event.target.value = '';
                      }}
                    />
                  </label>
                  {cloneImport ? (
                    <span className="tiny dim">
                      Echo export ready: {cloneImport.name || cloneImport.filename}
                      {cloneImport.seconds ? ` · ${cloneImport.seconds}s` : ''}
                    </span>
                  ) : cloneSample ? (
                    <span className="tiny dim">
                      {cloneSample.seconds ? `${cloneSample.seconds}s sample ready` : 'Sample ready'}
                    </span>
                  ) : null}
                </div>
                <p className="tiny dim" style={{ margin: 0 }}>
                  One person speaking clearly, no music, no second voice, or an Echo voice exported as a
                  .echo.json file. The sample is stored with a consent record; do not clone a voice without
                  the speaker's permission.
                </p>
                <Select
                  label="Whose voice is this?"
                  value={cloneSpeaker}
                  onChange={(event) => {
                    setCloneSpeaker(event.target.value);
                    setCloneConsent(false);
                    setCloneConsentAudio(null);
                    setCloneError('');
                  }}
                >
                  <option value="self">My own voice</option>
                  <option value="other">Someone else — with their recorded consent</option>
                </Select>
                {cloneSpeaker === 'other' ? (
                  <div className="stack" style={{ gap: 6 }}>
                    <label className="btn ghost sm" style={{ cursor: 'pointer', alignSelf: 'flex-start' }}>
                      {cloneConsentAudio ? 'Replace consent recording' : 'Upload consent recording'}
                      <input
                        type="file"
                        accept="audio/*"
                        style={{ display: 'none' }}
                        onChange={(event) => {
                          chooseConsentAudio(event.target.files?.[0]);
                          event.target.value = '';
                        }}
                      />
                    </label>
                    {cloneConsentAudio ? (
                      <span className="tiny dim">{cloneConsentAudio.name} ready</span>
                    ) : null}
                    <p className="tiny dim" style={{ margin: 0 }}>
                      The speaker must record themselves saying they consent to this account cloning their voice.
                      Without that recording, the clone cannot start.
                    </p>
                  </div>
                ) : null}
                <Switch
                  checked={cloneConsent}
                  onChange={setCloneConsent}
                  label={
                    cloneSpeaker === 'self'
                      ? 'I am the speaker and I consent to cloning this voice'
                      : 'I confirm the speaker gave the consent recording above'
                  }
                />
                {cloneError ? <p className="tiny" style={{ color: 'var(--danger)' }}>{cloneError}</p> : null}
                <div className="row" style={{ gap: 6 }}>
                  <Button
                    size="sm"
                    variant="primary"
                    loading={cloneBusy === 'create'}
                    disabled={
                      (!cloneSample && !cloneImport) ||
                      cloneBusy === 'record' ||
                      !cloneConsent ||
                      (cloneSpeaker === 'other' && !cloneConsentAudio)
                    }
                    onClick={createClone}
                  >
                    Create the clone
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setCloneOpen(false);
                      setCloneError('');
                      setCloneSample(null);
                      setCloneImport(null);
                      setCloneSpeaker('self');
                      setCloneConsent(false);
                      setCloneConsentAudio(null);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? <p className="tiny" style={{ color: 'var(--danger)' }}>{error}</p> : null}
    </Modal>
  );
}

/**
 * Link, move or unlink the number that rings this extension.
 *
 * A direct number is the registry row the extension answers, so changing it is
 * one PATCH and the switch is rebuilt from the row; "Remove number" clears the
 * link and leaves the number itself in the registry, where it can be given to
 * another line or pointed somewhere else.
 */
function DirectNumber({ row, availableNumbers = [], onClose, onSaved }) {
  const toast = useToast();
  const [value, setValue] = useState(row.number || '');
  // Every other number that rings this line. A call to any of them reaches the
  // same extension; only the primary is presented on outbound calls.
  const [extra, setExtra] = useState(
    (row.numbers || []).filter((entry) => !entry.primary).map((entry) => entry.e164)
  );
  const [added, setAdded] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const addExtra = (number) => {
    const next = String(number || '').trim();
    if (!next) return;
    if (extra.some((entry) => entry === next)) return;
    setExtra((current) => [...current, next]);
    setAdded('');
  };

  const save = async (next, extras = extra) => {
    setBusy(true);
    setError('');
    try {
      await api.patch(`/extensions/${row.id}`, { number: next, additionalNumbers: extras });
      const count = (next ? 1 : 0) + extras.length;
      toast.success(
        count ? `Extension ${row.extension} answers ${count === 1 ? 'its number' : `${count} numbers`}` : 'Direct number removed',
        count ? 'A call to any of them now rings this extension' : 'The number stays in the registry, unassigned'
      );
      onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={row.number ? `Direct number for ${row.extension}` : `Add a direct number to ${row.extension}`}
      subtitle="A call to this number rings the extension itself"
      onClose={onClose}
      footer={
        <>
          {row.number ? (
            <Button variant="ghost" onClick={() => save('')} loading={busy}>
              Remove number
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => save(value.trim())} loading={busy} disabled={!value.trim()}>
            {row.number ? 'Save number' : 'Add number'}
          </Button>
        </>
      }
    >
      <Input
        label="Number"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="+1 415 555 0123"
        className="mono"
        hint="The number this line presents on outbound calls. Any format; a number the registry does not know yet is added to it."
        autoFocus
      />
      <div className="stack" style={{ gap: 8, marginTop: 14 }}>
        <span className="tiny dim">Also rings this extension</span>
        {extra.length ? (
          <div className="row wrap" style={{ gap: 6 }}>
            {extra.map((number) => (
              <span
                key={number}
                className="row mono tiny"
                style={{
                  gap: 6,
                  padding: '4px 8px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                }}
              >
                {number}
                <button
                  type="button"
                  className="btn ghost sm"
                  aria-label={`Stop ringing ${number}`}
                  title="Remove this number"
                  onClick={() => setExtra((current) => current.filter((entry) => entry !== number))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : (
          <span className="tiny dim">No other numbers yet.</span>
        )}
        <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
          <Input
            label="Add a number"
            value={added}
            onChange={(event) => setAdded(event.target.value)}
            placeholder="+1 774 505 7135"
            className="mono"
            hint="A second DID that should ring the same extension."
          />
          <Button size="sm" variant="ghost" onClick={() => addExtra(added)} disabled={!added.trim()}>
            Add
          </Button>
        </div>
        {availableNumbers.length ? (
          <div className="row wrap" style={{ gap: 6 }}>
            {availableNumbers.slice(0, 6).map((item) => (
              <Button
                key={item.id}
                size="sm"
                variant="ghost"
                onClick={() => addExtra(item.e164)}
                title={`Ring ${item.display} here`}
              >
                {item.display}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {error ? <p className="tiny" style={{ color: 'var(--danger)' }}>{error}</p> : null}
    </Modal>
  );
}
