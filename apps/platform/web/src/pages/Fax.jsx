import { useEffect, useRef, useState } from 'react';
import { api, relativeTime } from '../api.js';
import {
  Badge,
  Button,
  Card,
  Empty,
  Input,
  Loading,
  Modal,
  PageHeader,
  Stat,
  Tabs,
  Textarea,
  useToast,
} from '../ui.jsx';

const TONE = { received: 'success', sent: 'success', queued: 'warning', sending: 'warning', failed: 'danger' };

const BLANK = { to: '', subject: '', pages: 1, body: '', preset: 'letter' };

/**
 * How the page is rasterised. A fax cannot carry 600 dpi — T.30's finest mode is
 * superfine, 204x391 — but superfine is optional and a machine that does not
 * offer it refuses the page, so text goes out at fine (204x196) by default and
 * superfine is a choice, not the default.
 */
const PRESETS = [
  { value: 'letter', label: 'Letter · text', note: 'Fine 204x196 — the sharpest raster every fax machine accepts.' },
  { value: 'photo', label: 'Photo', note: 'Fine 204x196 with halftoning, for a picture.' },
  { value: 'mixed', label: 'Mixed', note: 'Fine plus halftoning — text stays legible next to images.' },
  { value: 'superfine', label: 'Superfine · text', note: 'Superfine 204x391 — sharper, but a machine without it refuses the page.' },
];

/**
 * The document, on screen, before anyone downloads it. PDFs and images render
 * in the browser; a fax page is a TIFF, which browsers do not decode, so that
 * one shows what the record does know and points at Download.
 */
function FaxPreview({ fax }) {
  const name = fax.attachmentName || fax.document || '';
  const extension = (name.split('.').pop() || '').toLowerCase();
  if (extension === 'pdf') {
    return (
      <iframe
        title="Fax document"
        src={`/api/faxes/${fax.id}/attachment`}
        style={{ width: '100%', height: '60vh', border: 0, background: '#fff', borderRadius: 6 }}
      />
    );
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extension)) {
    return <img src={`/api/faxes/${fax.id}/attachment`} alt="Fax document" style={{ width: '100%', borderRadius: 6 }} />;
  }
  return (
    <div className="stack" style={{ gap: 8 }}>
      <p className="tiny dim">
        A fax page is a TIFF image, which browsers do not display. Download it to open it in your fax viewer —
        the page count and the sender are below.
      </p>
      {fax.body ? <p className="tiny">{fax.body}</p> : null}
    </div>
  );
}

export default function Fax({ embedded = false }) {
  const toast = useToast();
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState(null);
  const [engine, setEngine] = useState(null);
  const [numbers, setNumbers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('');
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState(BLANK);
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [forward, setForward] = useState(null);
  const [forwardForm, setForwardForm] = useState({ mode: 'fax', to: '', email: '', note: '', preset: 'letter' });
  const [forwarding, setForwarding] = useState(false);
  const fileInput = useRef(null);

  const load = async () => {
    try {
      const query = tab === 'archived' ? '?archived=1' : tab ? `?direction=${tab}` : '';
      const data = await api.get(`/faxes${query}`);
      setItems(data.items);
      setSummary(data.summary);
    } catch (err) {
      toast.error('Could not load fax history', err.message);
    } finally {
      setLoading(false);
    }
    // The engine and the routing are what make this screen honest: without a
    // loaded res_fax, a queued fax would just sit there with no explanation.
    api.get('/fax/engine').then((data) => setEngine(data.engine)).catch(() => {});
    api
      .get('/numbers?limit=100')
      .then((data) => setNumbers(data.items || []))
      .catch(() => {});
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const closeComposer = () => {
    setOpen(false);
    setEditing(null);
    setForm(BLANK);
    setFile(null);
  };

  const compose = () => {
    setEditing(null);
    setForm(BLANK);
    setFile(null);
    setOpen(true);
  };

  /** A queued fax is still a draft, so its fields can be corrected in place. */
  const edit = (fax) => {
    setEditing(fax);
    setForm({
      to: fax.to || '',
      subject: fax.subject || '',
      pages: fax.pages || 1,
      body: fax.body || '',
      preset: fax.preset || 'letter',
    });
    setFile(null);
    setOpen(true);
  };

  const send = async () => {
    setBusy('new');
    try {
      const payload = {
        to: form.to,
        subject: form.subject,
        pages: form.pages,
        body: form.body,
        preset: form.preset,
        document: file?.name || '',
      };
      if (editing) {
        await api.patch(`/faxes/${editing.id}`, {
          to: payload.to,
          subject: payload.subject,
          pages: payload.pages,
          body: payload.body,
          preset: payload.preset,
        });
        if (file) {
          await api.putFile(`/faxes/${editing.id}/attachment`, file);
          await api.post(`/faxes/${editing.id}/send`, {});
          toast.success('Fax sent', `${file.name} attached.`);
        } else {
          toast.success('Fax updated', 'It is still queued until you send it.');
        }
      } else {
        // A file is uploaded to its own row after the insert, so that one path
        // queues, uploads and then transmits. A typed page leaves for the
        // switch right away — a fax behind a second button is a fax the
        // operator believes was already sent.
        const data = await api.post('/faxes', { ...payload, queue: Boolean(file) });
        if (file) {
          await api.putFile(`/faxes/${data.fax.id}/attachment`, file);
          await api.post(`/faxes/${data.fax.id}/send`, {});
          toast.success('Fax sent', `${file.name} attached.`);
        } else {
          toast.success('Fax sent', 'The switch is dialling now.');
        }
      }
      closeComposer();
      load();
    } catch (err) {
      // A refusal keeps the queued row with the reason on it, so the operator
      // can fix the number and press Send now rather than retyping the fax.
      toast.error(editing ? 'Could not update the fax' : 'Could not send the fax', err.message);
      load();
    } finally {
      setBusy('');
    }
  };

  /** Hand the document to the switch. No carrier API is involved. */
  const sendNow = async (fax) => {
    setBusy(fax.id);
    try {
      const data = await api.post(`/faxes/${fax.id}/send`, {});
      setItems((list) => list.map((item) => (item.id === fax.id ? data.fax : item)));
      load();
      toast.success('Fax handed to the switch', 'res_fax dials the trunk and transmits the document.');
    } catch (err) {
      toast.error('The fax did not send', err.message);
      load();
    } finally {
      setBusy('');
    }
  };

  /**
   * File a document away without losing it. Archive is the reversible choice;
   * Delete asks first, because a received fax cannot be asked for again.
   */
  const archive = async (fax, archived) => {
    setBusy(`a${fax.id}`);
    try {
      await api.post(`/faxes/${fax.id}/archive`, { archived });
      load();
      toast.success(archived ? 'Fax archived' : 'Fax restored', archived ? 'Find it on the Archived tab.' : 'Back in the history.');
    } catch (err) {
      toast.error('Could not file the fax', err.message);
    } finally {
      setBusy('');
    }
  };

  const removeFax = async (fax) => {
    const who = fax.direction === 'inbound' ? `from ${fax.from || 'an unknown number'}` : `to ${fax.to || 'an unknown number'}`;
    if (!window.confirm(`Delete the fax ${who}? The document is removed for good.`)) return;
    setBusy(`d${fax.id}`);
    try {
      await api.del(`/faxes/${fax.id}`);
      setItems((list) => list.filter((item) => item.id !== fax.id));
      load();
      toast.success('Fax deleted');
    } catch (err) {
      toast.error('Could not delete the fax', err.message);
    } finally {
      setBusy('');
    }
  };

  /**
   * Print it somewhere else: the stored page goes to another fax machine, or to
   * a mailbox as the same page in PDF. Nothing is downloaded and re-uploaded.
   */
  const openForward = (fax) => {
    setForward(fax);
    setForwardForm({
      mode: 'fax',
      to: '',
      email: '',
      note: '',
      preset: fax.preset || 'letter',
    });
  };

  const forwardFax = async () => {
    if (!forward) return;
    const payload = { preset: forwardForm.preset, note: forwardForm.note };
    if (forwardForm.mode === 'fax') payload.to = forwardForm.to;
    else payload.email = forwardForm.email;
    setForwarding(true);
    try {
      const data = await api.post(`/faxes/${forward.id}/forward`, payload);
      toast.success(
        forwardForm.mode === 'fax' ? 'Forwarding to a fax machine' : 'Fax emailed',
        forwardForm.mode === 'fax' ? `The switch is dialling ${data.sentTo}.` : `Sent to ${forwardForm.email}.`
      );
      setForward(null);
      load();
    } catch (err) {
      toast.error('Could not forward the fax', err.message);
    } finally {
      setForwarding(false);
    }
  };

  /** Which numbers answer as a fax machine. */
  const setFaxMode = async (number, faxMode) => {
    try {
      const data = await api.patch(`/numbers/${number.id}`, { faxMode });
      setNumbers((list) => list.map((item) => (item.id === number.id ? data.number : item)));
      toast.success(`Fax routing: ${faxMode}`, 'The dialplan was regenerated for this number.');
    } catch (err) {
      toast.error('Could not change fax routing', err.message);
    }
  };

  /** What this line sends with when nobody picks a preset per fax. */
  const setFaxPreset = async (number, faxPreset) => {
    try {
      const data = await api.patch(`/numbers/${number.id}`, { faxPreset });
      setNumbers((list) => list.map((item) => (item.id === number.id ? data.number : item)));
      toast.success(`Fax preset: ${faxPreset}`);
    } catch (err) {
      toast.error('Could not change the fax preset', err.message);
    }
  };

  return (
    <>
      {embedded ? (
        <div className="row wrap" style={{ justifyContent: 'flex-end', gap: 8, marginBottom: 10 }}>
          <a className="btn ghost" href="/faxline/">Faxline workspace</a>
          <Button variant="primary" icon="printer" onClick={compose}>Send fax</Button>
        </div>
      ) : (
        <PageHeader
          title="Fax"
          subtitle="Inbound documents and outbound sends — a plain-text page or an uploaded document"
          actions={
            <>
              {/* The workspace is a separate process the console proxies under this
                  session: same sign-in, and the place a cover page, the outbox
                  timeline and the send analytics live. */}
              <a className="btn ghost" href="/faxline/">Faxline workspace</a>
              <Button variant="primary" icon="printer" onClick={compose}>Send fax</Button>
            </>
          }
        />
      )}

      <div className="grid stats">
        <Stat label="Inbound" value={summary?.inbound ?? '—'} foot="Received documents" />
        <Stat label="Outbound" value={summary?.outbound ?? '—'} foot="Queued and sent" />
        <Stat label="In flight" value={summary?.queued ?? '—'} foot="Queued or sending" />
        <Stat label="Failed" value={summary?.failed ?? '—'} foot="Carrier rejected" tone={summary?.failed ? 'var(--danger)' : undefined} />
      </div>

      <div className="grid two">
        <Card
          title="Fax engine"
          subtitle="The switch is the fax machine — no carrier fax API and no per-page fee"
          actions={<Badge tone={engine?.ready ? 'success' : 'warning'}>{engine?.ready ? 'Ready' : 'Needs attention'}</Badge>}
        >
          <dl className="kv">
            <dt>Transport</dt>
            <dd className="tiny">{engine?.transport || '…'}</dd>
            <dt>res_fax</dt>
            <dd className="tiny mono">{engine?.modules?.resFax ? 'loaded' : 'not loaded'}</dd>
            <dt>spandsp</dt>
            <dd className="tiny mono">{engine?.modules?.spandsp ? 'loaded — G.711 fallback works' : 'absent — T.38 only'}</dd>
            <dt>Ghostscript</dt>
            <dd className="tiny mono">{engine?.ghostscript || 'not installed'}</dd>
            <dt>Station ID</dt>
            <dd className="tiny mono">{engine?.stationId || '—'}</dd>
          </dl>
          <p className="tiny dim">{engine?.note || 'Checking the switch…'}</p>
        </Card>

        <Card
          title="Which numbers answer as a fax"
          subtitle="Set a line to fax, or leave it on voice and detect a terminal"
        >
          {numbers.length ? (
            <div className="stack" style={{ gap: 8 }}>
              {numbers.slice(0, 8).map((number) => (
                <div key={number.id} className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
                  <div style={{ flex: 1 }}>
                    <span className="tiny num">{number.display || number.e164}</span>
                  </div>
                  <select
                    className="select"
                    style={{ width: 150 }}
                    value={number.faxMode || 'voice'}
                    aria-label={`Fax routing for ${number.e164}`}
                    onChange={(event) => setFaxMode(number, event.target.value)}
                  >
                    <option value="voice">Voice</option>
                    <option value="fax">Fax machine</option>
                    <option value="auto">Voice, then fax if unanswered</option>
                  </select>
                  <select
                    className="select"
                    style={{ width: 130 }}
                    value={number.faxPreset || 'letter'}
                    aria-label={`Fax preset for ${number.e164}`}
                    onChange={(event) => setFaxPreset(number, event.target.value)}
                  >
                    {PRESETS.map((preset) => (
                      <option key={preset.value} value={preset.value}>{preset.label}</option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          ) : (
            <p className="tiny dim">No numbers in the registry yet.</p>
          )}
          <p className="tiny dim" style={{ marginTop: 8 }}>
            “Fax machine” answers immediately and receives — that is the reliable choice for a fax number, because a fax
            terminal negotiates T.38 with the receiver. “Voice, then fax if unanswered” rings the line first and only treats
            the call as a fax when nobody picked up, which suits a number that is mostly voice.
          </p>
        </Card>
      </div>

      <Card
        bodyClass="tight"
        actions={
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              { value: '', label: 'All' },
              { value: 'inbound', label: 'Inbound' },
              { value: 'outbound', label: 'Outbound' },
              { value: 'archived', label: 'Archived' },
            ]}
          />
        }
        title="History"
      >
        {loading ? (
          <div style={{ padding: 16 }}><Loading rows={4} /></div>
        ) : items.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Direction</th>
                  <th>From</th>
                  <th>To</th>
                  <th>Subject</th>
                  <th>Content</th>
                  <th className="align-right">Pages</th>
                  <th>When</th>
                  <th>Status</th>
                  <th className="align-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.map((fax) => (
                  <tr key={fax.id}>
                    <td className="tiny">{fax.direction}</td>
                    <td className="tiny num nowrap">{fax.from || '—'}</td>
                    <td className="tiny num nowrap">{fax.to || '—'}</td>
                    <td className="tiny">{fax.subject || '—'}</td>
                    <td className="tiny">
                      {fax.attachmentName ? (
                        <button
                          className="row"
                          style={{ gap: 5, color: 'var(--accent)', background: 'none', border: 0, padding: 0, cursor: 'pointer' }}
                          onClick={() => setPreview(fax)}
                        >
                          <span className="mono">{fax.attachmentName}</span>
                        </button>
                      ) : fax.body ? (
                        <span className="dim" title={fax.body}>
                          {fax.body.slice(0, 58)}
                          {fax.body.length > 58 ? '…' : ''}
                        </span>
                      ) : (
                        <span className="dim">—</span>
                      )}
                    </td>
                    <td className="align-right tiny mono">{fax.pages}</td>
                    <td className="tiny dim nowrap">{relativeTime(fax.at)}</td>
                    <td><Badge tone={TONE[fax.status] || 'neutral'}>{fax.status}</Badge></td>
                    <td className="align-right">
                      {fax.direction === 'outbound' && ['queued', 'failed'].includes(fax.status) ? (
                        <Button size="sm" variant="ghost" icon="printer" loading={busy === fax.id} onClick={() => sendNow(fax)}>
                          Send now
                        </Button>
                      ) : fax.error ? (
                        <span className="tiny" style={{ color: 'var(--danger)' }} title={fax.error}>
                          {fax.error.slice(0, 40)}…
                        </span>
                      ) : null}
                      <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                        {fax.direction === 'outbound' && fax.status === 'queued' ? (
                          <Button size="sm" variant="ghost" onClick={() => edit(fax)}>Edit</Button>
                        ) : null}
                        {fax.attachmentUrl ? (
                          <Button size="sm" variant="ghost" onClick={() => setPreview(fax)}>View</Button>
                        ) : null}
                        {fax.attachmentUrl ? (
                          <Button size="sm" variant="ghost" icon="printer" onClick={() => openForward(fax)}>
                            Forward
                          </Button>
                        ) : null}
                        <Button size="sm" variant="ghost" loading={busy === `a${fax.id}`} onClick={() => archive(fax, !fax.archived)}>
                          {fax.archived ? 'Restore' : 'Archive'}
                        </Button>
                        <Button size="sm" variant="ghost" loading={busy === `d${fax.id}`} onClick={() => removeFax(fax)}>
                          Delete
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="printer" title="No faxes here" action={<Button variant="primary" onClick={compose}>Send one</Button>}>
            Inbound faxes arrive on the DID that points at the fax service.
          </Empty>
        )}
      </Card>

      {open ? (
        <Modal
          title={editing ? 'Edit queued fax' : 'Send fax'}
          subtitle={
            editing
              ? 'Correct the fields, then send when it is right — it is still queued'
              : 'A plain-text page, a document, or both'
          }
          onClose={closeComposer}
          footer={
            <>
              <Button variant="ghost" onClick={closeComposer}>Cancel</Button>
              <Button
                variant="primary"
                loading={busy === 'new'}
                disabled={!form.to.trim() || (!form.body.trim() && !file && !editing?.attachmentName)}
                onClick={send}
              >
                {editing ? (file ? 'Save and send' : 'Save changes') : 'Send fax'}
              </Button>
            </>
          }
        >
          <div className="stack">
            <Input label="To" value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })} placeholder="+44 20 7946 0111" hint="Resolves to the canonical registry number." />
            <Input label="Subject" value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} placeholder="Porting confirmation" />
            <Textarea
              label="Message"
              rows={5}
              value={form.body}
              onChange={(e) => setForm({ ...form, body: e.target.value })}
              placeholder="Typed here and sent as the fax body — no document needed."
              hint={`${form.body.length} / 4000 characters`}
            />
            <div className="grid two">
              <div className="field">
                <span className="field-label">Attachment</span>
                <div className="row wrap" style={{ gap: 6 }}>
                  <Button size="sm" icon="paperclip" onClick={() => fileInput.current?.click()}>
                    {file ? 'Replace file' : 'Choose file'}
                  </Button>
                  {file ? <span className="tiny dim mono">{file.name}</span> : <span className="tiny dim">PDF or image, up to 10 MB</span>}
                </div>
                <input
                  ref={fileInput}
                  type="file"
                  hidden
                  accept="application/pdf,image/png,image/jpeg,image/tiff"
                  onChange={(event) => setFile(event.target.files?.[0] || null)}
                />
              </div>
              <Input
                label="Pages"
                type="number"
                min="1"
                value={form.pages}
                onChange={(e) => setForm({ ...form, pages: Number(e.target.value) })}
              />
            </div>
            <div className="field">
              <span className="field-label">Preset</span>
              <select
                className="select"
                value={form.preset}
                onChange={(e) => setForm({ ...form, preset: e.target.value })}
              >
                {PRESETS.map((preset) => (
                  <option key={preset.value} value={preset.value}>{preset.label}</option>
                ))}
              </select>
              <span className="tiny dim">{PRESETS.find((preset) => preset.value === form.preset)?.note}</span>
            </div>
          </div>
        </Modal>
      ) : null}

      {preview ? (
        <Modal
          title="Fax document"
          subtitle={`${preview.direction === 'inbound' ? `From ${preview.from || 'unknown'}` : `To ${preview.to || 'unknown'}`} · ${preview.pages} page${preview.pages === 1 ? '' : 's'}${preview.attachmentName ? ` · ${preview.attachmentName}` : ''}`}
          onClose={() => setPreview(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setPreview(null)}>Close</Button>
              <a className="btn primary" href={`/api/faxes/${preview.id}/download`}>Download</a>
            </>
          }
        >
          <FaxPreview fax={preview} />
        </Modal>
      ) : null}

      {forward ? (
        <Modal
          title="Send this fax somewhere else"
          subtitle={`${forward.direction === 'inbound' ? `From ${forward.from || 'an unknown number'}` : `To ${forward.to || 'an unknown number'}`} · ${forward.pages} page${forward.pages === 1 ? '' : 's'}`}
          onClose={() => setForward(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setForward(null)}>Cancel</Button>
              <Button
                variant="primary"
                icon={forwardForm.mode === 'fax' ? 'printer' : 'mail'}
                loading={forwarding}
                disabled={forwardForm.mode === 'fax' ? !forwardForm.to.trim() : !forwardForm.email.trim()}
                onClick={forwardFax}
              >
                {forwardForm.mode === 'fax' ? 'Send to a fax machine' : 'Email the PDF'}
              </Button>
            </>
          }
        >
          <div className="stack">
            <div className="row wrap" style={{ gap: 6 }}>
              <Button
                size="sm"
                variant={forwardForm.mode === 'fax' ? 'secondary' : 'ghost'}
                icon="printer"
                onClick={() => setForwardForm({ ...forwardForm, mode: 'fax' })}
              >
                To a fax machine
              </Button>
              <Button
                size="sm"
                variant={forwardForm.mode === 'email' ? 'secondary' : 'ghost'}
                icon="mail"
                onClick={() => setForwardForm({ ...forwardForm, mode: 'email' })}
              >
                To an email address
              </Button>
            </div>
            {forwardForm.mode === 'fax' ? (
              <>
                <Input
                  label="Fax number"
                  value={forwardForm.to}
                  onChange={(e) => setForwardForm({ ...forwardForm, to: e.target.value })}
                  placeholder="+1 413 555 0111"
                  hint="Any number that answers as a fax machine."
                />
                <div className="field">
                  <span className="field-label">Preset</span>
                  <select
                    className="select"
                    value={forwardForm.preset}
                    onChange={(e) => setForwardForm({ ...forwardForm, preset: e.target.value })}
                  >
                    {PRESETS.map((preset) => (
                      <option key={preset.value} value={preset.value}>{preset.label}</option>
                    ))}
                  </select>
                  <span className="tiny dim">
                    {PRESETS.find((preset) => preset.value === forwardForm.preset)?.note}
                  </span>
                </div>
              </>
            ) : (
              <Input
                label="Email"
                type="email"
                value={forwardForm.email}
                onChange={(e) => setForwardForm({ ...forwardForm, email: e.target.value })}
                placeholder="office@example.com"
                hint="The page goes out as a PDF attachment — nothing to print locally."
              />
            )}
            <Textarea
              label="Note (optional)"
              rows={3}
              value={forwardForm.note}
              onChange={(e) => setForwardForm({ ...forwardForm, note: e.target.value })}
              placeholder="Why this is being forwarded."
            />
          </div>
        </Modal>
      ) : null}
    </>
  );
}
