import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Badge, Button, Card, Empty, Input, Loading, Modal, Select, Switch, Textarea, useToast } from '../ui.jsx';

/**
 * The customer's own activity: calls, texts, voicemail, fax and the agents
 * answering their numbers.
 *
 * Every read here is a `/api/me/*` route, which answers for the signed-in
 * account and nothing else — the filtering happens on the server, so this page
 * never has to trust itself to hide somebody else's row.
 */

const when = (value) =>
  value
    ? new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(value))
    : '—';

const monthLabel = (month) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });

const money = (cents, currency = 'USD') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format((cents || 0) / 100);

const clock = (seconds) => {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  return `${minutes}:${String(total % 60).padStart(2, '0')}`;
};

const TONE = {
  answered: 'success',
  sent: 'success',
  delivered: 'success',
  received: 'success',
  voicemail: 'warning',
  busy: 'warning',
  'no-answer': 'warning',
  queued: 'warning',
  sending: 'warning',
  failed: 'danger',
  congestion: 'danger',
};

function useList(path) {
  const toast = useToast();
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const load = async () => {
    try {
      const data = await api.get(path);
      setItems(data.items || []);
      setError('');
    } catch (err) {
      setError(err.message);
      setItems([]);
      toast.error('Could not load that', err.message);
    }
  };
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  return { items, error, reload: load };
}

const sender = (item) => (item.direction === 'inbound' ? item.from : item.to);

export function CallsTab() {
  const { items, error } = useList('/me/calls');
  if (!items) return <Loading rows={4} />;
  if (!items.length) {
    return (
      <Card title="Calls" subtitle="Calls on your numbers and lines">
        <Empty icon="calls" title={error || 'No calls yet'}>
          A call to your number, from it, or answered at one of your extensions appears here with its recording when
          one was kept.
        </Empty>
      </Card>
    );
  }
  return (
    <Card title="Calls" subtitle="Every call that touched your line, newest first">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>When</th>
              <th>Direction</th>
              <th>Number</th>
              <th>Line</th>
              <th>Length</th>
              <th>Result</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((call) => (
              <tr key={call.id}>
                <td className="tiny dim">{when(call.startedAt)}</td>
                <td>
                  <Badge tone="neutral">{call.direction}</Badge>
                </td>
                <td className="mono">
                  {sender(call) || '—'}
                  {call.agent ? (
                    <div className="tiny dim" style={{ whiteSpace: 'normal', maxWidth: 160 }}>
                      {call.agent.label} · {call.agent.name}
                    </div>
                  ) : null}
                </td>
                <td className="tiny dim">{call.extension ? `ext. ${call.extension}` : '—'}</td>
                <td className="mono">{call.duration ? clock(call.duration) : '—'}</td>
                <td>
                  <Badge tone={TONE[call.disposition] || 'neutral'}>{call.disposition}</Badge>
                </td>
                <td className="right">
                  {call.audioUrl ? (
                    <audio controls preload="none" src={call.audioUrl} style={{ height: 30, maxWidth: 180 }} />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function RecordingsTab() {
  const { items, error } = useList('/me/calls?recorded=1');
  if (!items) return <Loading rows={4} />;
  if (!items.length) {
    return (
      <Card title="Recordings" subtitle="Calls on your lines that were recorded">
        <Empty icon="mic" title={error || 'No recordings yet'}>
          A call appears here with its audio when it was recorded. Recordings depend on your plan and your
          line settings; private (SCIF) lines never record.
        </Empty>
      </Card>
    );
  }
  return (
    <Card title="Recordings" subtitle="Recorded calls on your lines, newest first">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>When</th>
              <th>Direction</th>
              <th>Number</th>
              <th>Line</th>
              <th>Length</th>
              <th>Recording</th>
            </tr>
          </thead>
          <tbody>
            {items.map((call) => (
              <tr key={call.id}>
                <td className="tiny dim">{when(call.startedAt)}</td>
                <td>
                  <Badge tone="neutral">{call.direction}</Badge>
                </td>
                <td className="mono">{sender(call) || '—'}</td>
                <td className="tiny dim">{call.extension ? `ext. ${call.extension}` : '—'}</td>
                <td className="mono">{call.duration ? clock(call.duration) : '—'}</td>
                <td>
                  {call.audioUrl ? (
                    <audio controls preload="none" src={call.audioUrl} style={{ height: 30, maxWidth: 220 }} />
                  ) : (
                    <span className="tiny dim">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function MessagesTab() {
  const { items, error, reload } = useList('/me/messages');
  const toast = useToast();
  const [deleting, setDeleting] = useState('');

  const remove = async (id) => {
    if (!window.confirm('Delete this message? This cannot be undone.')) return;
    setDeleting(id);
    try {
      await api.delete(`/me/messages/${id}`);
      toast.success('Message deleted', 'It is gone from your history.');
      reload();
    } catch (err) {
      toast.error('The message was not deleted', err.message);
    } finally {
      setDeleting('');
    }
  };

  if (!items) return <Loading rows={4} />;
  if (!items.length) {
    return (
      <Card title="Messages" subtitle="Texts on your numbers">
        <Empty icon="message" title={error || 'No messages yet'}>
          Texts sent to your number, and the ones sent from it, are kept here.
        </Empty>
      </Card>
    );
  }
  return (
    <Card title="Messages" subtitle="Texts sent to and from your numbers">
      <div className="stack" style={{ gap: 10 }}>
        {items.map((message) => (
          <div
            key={message.id}
            className="stack"
            style={{
              gap: 4,
              padding: '10px 12px',
              borderRadius: 10,
              border: '1px solid var(--border)',
              alignSelf: message.direction === 'outbound' ? 'flex-end' : 'flex-start',
              background: message.direction === 'outbound' ? 'var(--accent-soft)' : 'var(--bg-elev)',
              maxWidth: 640,
            }}
          >
            <div className="row" style={{ gap: 8, justifyContent: 'space-between' }}>
              <span className="tiny mono">{sender(message)}</span>
              <span className="tiny dim">{when(message.sentAt)}</span>
            </div>
            <span style={{ whiteSpace: 'pre-wrap' }}>{message.body || '(empty)'}</span>
            <div className="row" style={{ gap: 6, alignItems: 'center' }}>
              <Badge tone="neutral">{message.channel}</Badge>
              <Badge tone={TONE[message.status] || 'neutral'}>{message.status}</Badge>
              <Button
                size="sm"
                variant="ghost"
                icon="trash"
                loading={deleting === message.id}
                onClick={() => remove(message.id)}
                aria-label="Delete this message"
                title="Delete message"
              />
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

export function VoicemailTab() {
  const { items, error, reload } = useList('/me/voicemail');
  const toast = useToast();
  const [deleting, setDeleting] = useState('');

  // Playing a message is hearing it. The platform then moves the switch's copy
  // to Old, so the handset's message light goes out too instead of waiting for
  // somebody to dial *97 on the phone.
  const heard = async (message) => {
    if (message.listened) return;
    try {
      await api.patch(`/me/voicemail/${message.id}`, { listened: true });
      reload();
    } catch {
      // The audio still plays; only the flag failed to save.
    }
  };

  const remove = async (id) => {
    if (!window.confirm('Delete this voicemail? This cannot be undone.')) return;
    setDeleting(id);
    try {
      await api.delete(`/me/voicemail/${id}`);
      toast.success('Voicemail deleted', 'It is gone from your line and the switch.');
      reload();
    } catch (err) {
      toast.error('The voicemail was not deleted', err.message);
    } finally {
      setDeleting('');
    }
  };

  if (!items) return <Loading rows={4} />;
  if (!items.length) {
    return (
      <Card title="Voicemail" subtitle="Messages left on your line">
        <Empty icon="voicemail" title={error || 'No voicemail yet'}>
          When someone leaves a message on one of your lines it appears here, with the transcript when one exists.
        </Empty>
      </Card>
    );
  }
  return (
    <Card title="Voicemail" subtitle="Messages left on your lines">
      <div className="stack" style={{ gap: 12 }}>
        {items.map((message) => (
          <div key={message.id} className="stack" style={{ gap: 6, borderBottom: '1px solid var(--border)', paddingBottom: 12 }}>
            <div className="row wrap" style={{ gap: 8, justifyContent: 'space-between' }}>
              <span className="mono">
                {message.from} {message.extension ? <span className="tiny dim">· ext. {message.extension}</span> : null}
              </span>
              <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                <span className="tiny dim">
                  {when(message.receivedAt)} · {clock(message.duration)}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="trash"
                  loading={deleting === message.id}
                  onClick={() => remove(message.id)}
                  aria-label="Delete this voicemail"
                  title="Delete voicemail"
                />
              </div>
            </div>
            {message.transcript ? (
              <p className="tiny" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                {message.transcript}
              </p>
            ) : (
              <span className="tiny dim">No transcript.</span>
            )}
            {message.audioUrl ? (
              <audio
                controls
                preload="none"
                src={message.audioUrl}
                onPlay={() => heard(message)}
                style={{ maxWidth: 380 }}
              />
            ) : null}
          </div>
        ))}
      </div>
    </Card>
  );
}

const BLANK_FAX = { to: '', subject: '', body: '' };

export function FaxTab() {
  const toast = useToast();
  const [tab, setTab] = useState('all');
  const [items, setItems] = useState(null);
  const [form, setForm] = useState(BLANK_FAX);
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const input = useRef(null);

  const load = async () => {
    try {
      setItems((await api.get('/me/fax')).items || []);
    } catch (err) {
      setItems([]);
      toast.error('Could not load your faxes', err.message);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const send = async () => {
    setBusy(true);
    try {
      // With a document attached the row is queued first, the file is uploaded
      // against it, and only then is the switch told to transmit.
      const payload = { ...form, queue: !!file };
      const created = await api.post('/me/fax', payload);
      if (file) {
        await api.putFile(`/me/fax/${created.fax.id}/attachment`, file);
        await api.post(`/me/fax/${created.fax.id}/send`, {});
      }
      toast.success('Fax handed to the switch', `${form.to} — the result appears in the list as it comes back.`);
      setForm(BLANK_FAX);
      setFile(null);
      if (input.current) input.current.value = '';
      load();
    } catch (err) {
      toast.error('The fax was not sent', err.message);
    } finally {
      setBusy(false);
    }
  };

  const rows = (items || []).filter((fax) => tab === 'all' || fax.direction === tab);

  return (
    <div className="stack" style={{ gap: 14 }}>
      <Card title="Send a fax" subtitle="Typed text or a PDF/scan, over the same line your calls use">
        <form
          className="stack"
          style={{ gap: 12 }}
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) send();
          }}
        >
          <div className="grid two">
            <Input
              label="Send to"
              value={form.to}
              placeholder="+1 415 555 0134"
              onChange={(event) => setForm({ ...form, to: event.target.value })}
              required
            />
            <Input
              label="Subject"
              value={form.subject}
              placeholder="Invoice 2041"
              onChange={(event) => setForm({ ...form, subject: event.target.value })}
            />
          </div>
          <Textarea
            label="Pages"
            value={form.body}
            rows={5}
            placeholder="The text of the fax. Leave this empty when you attach a document."
            onChange={(event) => setForm({ ...form, body: event.target.value })}
          />
          <div className="row wrap" style={{ gap: 10, alignItems: 'center' }}>
            <input
              ref={input}
              type="file"
              accept="application/pdf,image/png,image/jpeg,image/tiff"
              onChange={(event) => setFile(event.target.files?.[0] || null)}
            />
            <Button type="submit" variant="primary" icon="printer" loading={busy} disabled={!form.to.trim()}>
              Send fax
            </Button>
            <span className="tiny dim">Fax is billed with your line, not per page.</span>
          </div>
        </form>
      </Card>

      <Card
        title="Fax history"
        subtitle="Sent and received on your numbers"
        actions={
          <Select value={tab} onChange={(event) => setTab(event.target.value)} style={{ width: 160 }}>
            <option value="all">All faxes</option>
            <option value="inbound">Received</option>
            <option value="outbound">Sent</option>
          </Select>
        }
      >
        {!items ? (
          <Loading rows={3} />
        ) : rows.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Direction</th>
                  <th>Number</th>
                  <th>Subject</th>
                  <th>Pages</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((fax) => (
                  <tr key={fax.id}>
                    <td className="tiny dim">{when(fax.at)}</td>
                    <td>
                      <Badge tone="neutral">{fax.direction}</Badge>
                    </td>
                    <td className="mono">{fax.direction === 'inbound' ? fax.from : fax.to}</td>
                    <td className="tiny">{fax.subject || fax.body.slice(0, 48) || '—'}</td>
                    <td className="mono">{fax.pages || 1}</td>
                    <td>
                      <Badge tone={TONE[fax.status] || 'neutral'}>{fax.status}</Badge>
                      {fax.error ? <div className="tiny dim">{fax.error}</div> : null}
                    </td>
                    <td className="right">
                      {fax.attachmentUrl ? (
                        <a className="btn ghost sm" href={fax.attachmentUrl} target="_blank" rel="noreferrer">
                          Open
                        </a>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="printer" title="No faxes here yet">
            A fax sent or received on your number is kept here with its pages.
          </Empty>
        )}
      </Card>
    </div>
  );
}

/**
 * The AI Numbers on this account, and the key their agent uses.
 *
 * A number sold as an AI Number carries its own credential: the customer issues
 * it here, pastes it into their MCP client, and the agent reads and sends on
 * that line without holding the install key that opens every agent tool.
 */
function AiNumbersCard() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [issued, setIssued] = useState(null);
  const [topupRow, setTopupRow] = useState(null);

  useEffect(() => {
    api
      .get('/me/ai-numbers')
      .then(setData)
      .catch(() => setData({ enabled: false, items: [] }));
  }, []);

  const snippetFor = (key) =>
    `TELNO_BASE_URL=${data?.mcp?.baseUrl || ''}\nTELNO_AGENT_KEY=${key}`;

  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Copied', 'Paste it into your MCP client.');
    } catch {
      toast.error('Could not copy', 'Select the text and copy it by hand.');
    }
  };

  /** Buy a bundle for the rest of the month, billed on the normal invoice. */
  const buyTopup = async () => {
    if (!topupRow) return;
    setBusy(`topup:${topupRow.agentId}`);
    try {
      const result = await api.post(`/me/ai-numbers/${topupRow.agentId}/allowance`);
      setData(await api.get('/me/ai-numbers'));
      setTopupRow(null);
      toast.success(
        'Texts added',
        `+${result.messages.toLocaleString()} on ${result.number} — ${money(result.priceCents, result.currency)} on invoice ${result.invoiceNo || 'your bill'}.`
      );
    } catch (err) {
      toast.error('Could not add texts', err.message);
    } finally {
      setBusy('');
    }
  };

  const issue = async (row) => {
    setBusy(row.agentId);
    try {
      const result = await api.post(`/me/ai-numbers/${row.agentId}/key`);
      setIssued({ agentId: row.agentId, key: result.key });
      setData(await api.get('/me/ai-numbers'));
      toast.success('Key issued', `Copy it now — it is shown once and ends ${result.hint}.`);
    } catch (err) {
      toast.error('Could not issue a key', err.message);
    } finally {
      setBusy('');
    }
  };

  if (!data?.enabled || !data.items?.length) return null;

  return (
    <Card title="AI Numbers" subtitle="Lines an AI agent answers, with a key for its client">
      <div className="stack" style={{ gap: 14 }}>
        {data.items.map((row) => (
          <div key={row.agentId} className="stack" style={{ gap: 8 }}>
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <strong className="num">{row.number}</strong>
              <span className="tiny dim">{row.agent}</span>
              <Badge tone={row.status === 'active' ? 'success' : 'warning'}>{row.status}</Badge>
              <span className="tiny dim">
                {row.usage ? `${row.usage.total} of ${row.usage.allowance.toLocaleString()} texts this month` : `${row.texts} text${row.texts === 1 ? '' : 's'}`}
                {row.keyHint ? ` · key ending ${row.keyHint}` : ' · no key yet'}
              </span>
              <Button size="sm" variant="ghost" icon="key" loading={busy === row.agentId} onClick={() => issue(row)}>
                {row.keyHint ? 'New key' : 'Issue key'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                loading={busy === `topup:${row.agentId}`}
                onClick={() => setTopupRow(row)}
              >
                Add texts
              </Button>
            </div>
            {row.banner ? (
              <div
                role="status"
                className="tiny"
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: `1px solid ${row.banner.level === 'used' ? 'var(--danger)' : 'var(--warning)'}`,
                  color: row.banner.level === 'used' ? 'var(--danger)' : 'var(--warning)',
                  background: 'var(--surface-2, rgba(127,127,127,0.06))',
                }}
              >
                {row.banner.level === 'used' ? 'Allowance used: ' : 'Running low: '}
                {row.banner.message}
              </div>
            ) : null}
            {issued?.agentId === row.agentId ? (
              <div className="stack" style={{ gap: 6 }}>
                <pre
                  className="mono tiny"
                  style={{
                    margin: 0,
                    padding: 12,
                    borderRadius: 8,
                    background: 'var(--surface-2, rgba(127,127,127,0.08))',
                    overflowX: 'auto',
                    whiteSpace: 'pre',
                  }}
                >
                  {snippetFor(issued.key)}
                </pre>
                <div className="row" style={{ gap: 8 }}>
                  <Button size="sm" variant="primary" icon="copy" onClick={() => copy(snippetFor(issued.key))}>
                    Copy
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setIssued(null)}>
                    Done
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ))}
        {data.history?.length ? (
          <div className="stack" style={{ gap: 4 }}>
            <div
              className="bars"
              style={{ height: 44 }}
              role="img"
              aria-label="Texts on your AI Numbers for the last six months"
            >
              {data.history.map((row) => (
                <div
                  key={row.month}
                  className="bar"
                  data-empty={row.total === 0 ? 'true' : 'false'}
                  data-label={`${monthLabel(row.month)}: ${row.total} texts`}
                  style={{
                    height: `${Math.max(
                      4,
                      (row.total / Math.max(1, ...data.history.map((entry) => entry.total))) * 100
                    )}%`,
                  }}
                />
              ))}
            </div>
            <div className="row tiny dim" style={{ justifyContent: 'space-between' }}>
              <span>{monthLabel(data.history[0].month)}</span>
              <span>Last {data.history.length} months</span>
              <span>{monthLabel(data.history[data.history.length - 1].month)}</span>
            </div>
          </div>
        ) : null}
        <p className="tiny dim" style={{ margin: 0 }}>
          Paste this into the MCP client that runs your agent. The key opens this number&apos;s texts and nothing else;
          issuing a new one revokes the old one. A delete removes the text here and at the carrier.
        </p>
      </div>

      {topupRow && data.topup ? (
        <Modal
          title="Add texts to this line"
          subtitle={`${topupRow.number} · ${topupRow.agent}`}
          onClose={() => setTopupRow(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setTopupRow(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={busy === `topup:${topupRow.agentId}`}
                onClick={buyTopup}
              >
                Add {data.topup.messages.toLocaleString()} texts
              </Button>
            </>
          }
        >
          <div className="stack" style={{ gap: 10 }}>
            <p className="tiny muted" style={{ margin: 0 }}>
              The extra texts raise this line&apos;s allowance until the meter resets on the 1st. You pay for the
              {' '}{data.topup.daysLeft} day{data.topup.daysLeft === 1 ? '' : 's'} left in this month, not for a whole
              month.
            </p>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="tiny dim">Extra texts this month</span>
              <strong>+{data.topup.messages.toLocaleString()}</strong>
            </div>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="tiny dim">
                Prorated for {data.topup.daysLeft} of {data.topup.daysTotal} days
              </span>
              <strong>{money(data.topup.priceCents, data.topup.currency)}</strong>
            </div>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="tiny dim">Where it is charged</span>
              <span className="tiny">Your invoice — nothing is taken from a card now</span>
            </div>
            <p className="tiny dim" style={{ margin: 0 }}>
              A full month of this bundle is {money(data.topup.fullPriceCents, data.topup.currency)}; the charge
              appears on your bill as a separate line.
            </p>
          </div>
        </Modal>
      ) : null}
    </Card>
  );
}

export function AgentsTab() {
  const toast = useToast();
  const [items, setItems] = useState(null);
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState('');
  // What the agent may do on a call. The route answers `enabled: false` when the
  // voice-agents add-on is not on the account, which is the same gate the agent
  // routes use — the list never appears without the subscription.
  const [tools, setTools] = useState(null);

  useEffect(() => {
    api
      .get('/me/voice-tools')
      .then(setTools)
      .catch(() => setTools({ enabled: false, items: [] }));
  }, []);

  const toolsCard =
    tools?.enabled && tools.items?.length ? (
      <Card
        title="What your agent can do"
        subtitle="Actions it can take during a call, on your account"
      >
        <div className="row wrap" style={{ gap: 8 }}>
          {tools.items.map((tool) => (
            <Badge key={tool.uuid} tone="neutral">
              {tool.name}
            </Badge>
          ))}
        </div>
        <p className="tiny dim" style={{ margin: '8px 0 0' }}>
          A caller can leave a message, book a callback, ask for an email or be handed to a person. What is filed
          appears in your Messages and activity, and support can change which of these an agent may use.
        </p>
      </Card>
    ) : tools?.enabled ? (
      <Card title="What your agent can do" subtitle="No tools are attached to your agent yet">
        <p className="tiny dim" style={{ margin: 0 }}>
          {tools.error
            ? `Could not read the tool list right now: ${tools.error}`
            : 'Support attaches the actions an agent may take. Ask for messages, callbacks, email or a transfer.'}
        </p>
      </Card>
    ) : null;

  const load = async () => {
    try {
      const data = await api.get('/me/agents');
      setItems(data.items || []);
      setDrafts(Object.fromEntries((data.items || []).map((agent) => [agent.id, agent.greeting])));
    } catch (err) {
      setItems([]);
      toast.error('Could not load your voice agents', err.message);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const patch = async (agent, changes, label) => {
    setBusy(agent.id);
    try {
      await api.patch(`/me/agents/${agent.id}`, changes);
      toast.success('Saved', label);
      load();
    } catch (err) {
      toast.error('Could not save that', err.message);
    } finally {
      setBusy('');
    }
  };

  if (!items) return <Loading rows={3} />;
  if (!items.length) {
    return (
      <div className="stack" style={{ gap: 14 }}>
        <AiNumbersCard />
        {toolsCard}
        <Card title="Voice agents" subtitle="Agents answering your numbers">
          <Empty icon="wave" title="No agent on your numbers yet">
            An agent can answer your line, greet callers and take a message. Open Templates to buy a pre-built agent
            such as a receptionist, or ask support to attach one to your number.
          </Empty>
        </Card>
      </div>
    );
  }

  return (
    <div className="stack" style={{ gap: 14 }}>
      <AiNumbersCard />
      {toolsCard}
      {items.map((agent) => (
        <Card
          key={agent.id}
          title={agent.name}
          subtitle={
            !agent.number
              ? 'Not attached to a number'
              : agent.answering
                ? `Answers ${agent.number}`
                : agent.covering
                  ? `Covers ${agent.number} when the line is not answered`
                  : `Records calls on ${agent.number} — the line rings first`
          }
          actions={<Badge tone={agent.status === 'active' ? 'success' : 'warning'}>{agent.status}</Badge>}
        >
          <div className="stack" style={{ gap: 10 }}>
            <Textarea
              label="What it says when it answers"
              value={drafts[agent.id] ?? ''}
              rows={3}
              onChange={(event) => setDrafts({ ...drafts, [agent.id]: event.target.value })}
            />
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <Button
                size="sm"
                variant="primary"
                loading={busy === agent.id}
                disabled={(drafts[agent.id] ?? '') === agent.greeting}
                onClick={() => patch(agent, { greeting: drafts[agent.id] ?? '' }, 'Greeting updated')}
              >
                Save greeting
              </Button>
              <Button
                size="sm"
                variant="ghost"
                loading={busy === agent.id}
                onClick={() =>
                  patch(
                    agent,
                    { status: agent.status === 'active' ? 'paused' : 'active' },
                    agent.status === 'active' ? 'Agent paused' : 'Agent answering again'
                  )
                }
              >
                {agent.status === 'active' ? 'Pause agent' : 'Turn agent on'}
              </Button>
              <span className="tiny dim">
                {agent.callsHandled} call{agent.callsHandled === 1 ? '' : 's'} handled
                {agent.avgHandlingSec ? ` · ${clock(agent.avgHandlingSec)} average` : ''}
              </span>
            </div>
          </div>
        </Card>
      ))}
    </div>
  );
}

/**
 * The customer's telephony, read-only.
 *
 * The operator console owns the switch: creating a line, buying a DID, editing
 * a trunk. This is the same inventory from the other side of the glass — what
 * the customer holds, which carrier carries it, and where each number lands —
 * with no control that could silently change a carrier credential.
 */
function useTelephony() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let canceled = false;
    api
      .get('/me/telephony')
      .then((result) => !canceled && setData(result.items || {}))
      .catch((err) => {
        if (canceled) return;
        setError(err.message);
        setData({ extensions: [], trunks: [], routing: [] });
        toast.error('Could not load your telephony', err.message);
      });
    return () => {
      canceled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return { data, error };
}

function ForwardingCell({ line }) {
  const toast = useToast();
  const [value, setValue] = useState(line.forwardTo || '');
  const [saved, setSaved] = useState(line.forwardTo || '');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      const result = await api.patch(`/me/line/${line.id}`, { forwardTo: value.trim() });
      setValue(result.line.forwardTo || '');
      setSaved(result.line.forwardTo || '');
      toast.success(
        result.line.forwardTo ? 'Forwarding updated' : 'Forwarding removed',
        result.line.forwardTo
          ? `Calls to ${line.extension} now go to ${result.line.forwardTo}.`
          : `Calls to ${line.extension} ring the extension again.`
      );
    } catch (err) {
      toast.error('Could not update forwarding', err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="row" style={{ gap: 4, minWidth: 190 }}>
      <Input
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="Ext or +1 413 555 0123"
        aria-label={`Forward calls to for extension ${line.extension}`}
      />
      <Button
        size="sm"
        variant="ghost"
        onClick={save}
        loading={busy}
        disabled={value.trim() === saved}
      >
        Save
      </Button>
    </div>
  );
}

/**
 * The line's own voicemail greeting, in the customer's words.
 *
 * Text, not a recording: the platform speaks it and puts the file on the
 * switch, so a customer can change what a caller hears from a phone or a
 * laptop without booking a studio. An empty field keeps the default sentence.
 */
function GreetingEditor({ line, onClose }) {
  const toast = useToast();
  const [greeting, setGreeting] = useState(null);
  const [form, setForm] = useState({ unavailable: '', busy: '' });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .get(`/me/line/${line.id}/greeting`)
      .then((data) => {
        if (!live) return;
        setGreeting(data.greeting);
        setForm({
          unavailable: data.greeting.customUnavailable ? data.greeting.unavailable : '',
          busy: data.greeting.busy || '',
        });
      })
      .catch((err) => toast.error('Could not load the greeting', err.message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [line.id]);

  const save = async () => {
    setBusy(true);
    try {
      const result = await api.put(`/me/line/${line.id}/greeting`, form);
      setGreeting(result.greeting);
      toast.success('Greeting saved', 'Callers will hear the new recording on the next call.');
    } catch (err) {
      toast.error('Could not save the greeting', err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title={`Greeting for ${line.extension}`}
      subtitle={greeting?.updatedAt ? `Last recorded ${when(greeting.updatedAt)}` : 'Not recorded yet'}
      actions={
        <div className="row" style={{ gap: 6 }}>
          {greeting?.files?.unavail ? (
            <audio
              controls
              preload="none"
              src={`/api/me/line/${line.id}/greeting/audio?kind=unavail&v=${encodeURIComponent(greeting.updatedAt || '')}`}
              style={{ height: 30, width: 180 }}
            />
          ) : null}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="stack" style={{ gap: 10 }}>
        <Textarea
          label="When the line does not answer"
          rows={3}
          maxLength={600}
          value={form.unavailable}
          onChange={(event) => setForm({ ...form, unavailable: event.target.value })}
          placeholder={greeting?.defaultUnavailable || 'You have reached this line. Please leave a message after the tone.'}
          hint="Spoken by text-to-speech. Leave empty to use the default sentence with your name or number."
        />
        <Textarea
          label="When the line is busy (optional)"
          rows={2}
          maxLength={600}
          value={form.busy}
          onChange={(event) => setForm({ ...form, busy: event.target.value })}
          placeholder="The line is busy. Please leave a message after the tone."
          hint="Leave empty for the switch's own busy prompt."
        />
        <div className="row" style={{ gap: 8 }}>
          <Button size="sm" loading={busy} onClick={save}>
            Save and record
          </Button>
          <span className="tiny dim">This is what an unanswered call to {line.number || line.extension} hears.</span>
        </div>
      </div>
    </Card>
  );
}

/**
 * The line's own recording switch, on this customer's screen. Turning it on
 * turns SCIF off, because a SCIF line never records at the switch.
 */
function RecordingCell({ line, onChanged }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const change = async (value) => {
    setBusy(true);
    try {
      const result = await api.patch(`/me/line/${line.id}`, { recordCalls: value });
      toast.success(
        result.line.recordCalls ? 'Recording on' : 'Recording off',
        result.scifDisabled
          ? 'SCIF was turned off for this line so calls can be recorded.'
          : result.line.recordCalls
            ? `Calls on extension ${line.extension} are recorded at the switch.`
            : `Calls on extension ${line.extension} are no longer recorded.`
      );
      onChanged?.();
    } catch (err) {
      toast.error('Could not change recording', err.message);
    } finally {
      setBusy(false);
    }
  };
  return <Switch checked={!!line.recordCalls} onChange={change} disabled={busy} label="" />;
}

export function ExtensionsTab({ lines = [], onChanged, canBuy = false }) {
  const [greetingFor, setGreetingFor] = useState(null);
  return (
    <>
      <Card title="Extensions" subtitle="The lines on your account">
        {lines.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Extension</th>
                  <th>Name</th>
                  <th>Number</th>
                  <th>Voicemail</th>
                  <th>Do not disturb</th>
                  <th>Recording</th>
                  <th>Forwarding</th>
                  <th>Greeting</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line) => (
                  <tr key={line.id}>
                    <td className="mono">{line.extension}</td>
                    <td>{line.displayName || '—'}</td>
                    <td className="mono">
                      {(line.numbers || []).map((entry) => entry.display).join(', ') || line.number || '—'}
                    </td>
                    <td className="tiny dim">{line.voicemail ? 'On' : 'Off'}</td>
                    <td className="tiny dim">{line.dnd ? 'On' : 'Off'}</td>
                    <td>
                      <RecordingCell line={line} onChanged={onChanged} />
                    </td>
                    <td>
                      <ForwardingCell line={line} />
                    </td>
                    <td>
                      {line.voicemail ? (
                        <Button size="sm" variant="ghost" icon="mic" onClick={() => setGreetingFor(line)}>
                          Edit
                        </Button>
                      ) : (
                        <span className="tiny dim">No box</span>
                      )}
                    </td>
                    <td>
                      <Badge tone={line.enabled && !line.suspendedByBilling ? 'success' : 'warning'}>
                        {line.suspendedByBilling ? 'Suspended for billing' : line.enabled ? 'Live' : 'Off'}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="users" title="No extensions yet">
            An extension appears here once a line is assigned to your account.
          </Empty>
        )}
      </Card>
      {canBuy ? <BuyNumberCard onChanged={onChanged} /> : null}
      {greetingFor ? <GreetingEditor line={greetingFor} onClose={() => setGreetingFor(null)} /> : null}
    </>
  );
}

/**
 * A number of your own, bought here rather than by asking support.
 *
 * The rent is part of the invoice, so the customer is told the line is billed
 * there and never shown the carrier's per-number figure. The invoice and the
 * plan's features are the price they read.
 */
export function BuyNumberCard({ onChanged }) {
  const toast = useToast();
  const [areaCode, setAreaCode] = useState('');
  const [prefix, setPrefix] = useState('');
  const [results, setResults] = useState(null);
  // Which of the two searches answered: the prefix asked for, the area code as
  // the closest match, or nothing.
  const [matched, setMatched] = useState('');
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState('');

  // Vanity numbers: a word or a pattern a person has to look for.
  const [vanity, setVanity] = useState({ requested: '', note: '' });
  const [vanityList, setVanityList] = useState([]);
  const [vanityBusy, setVanityBusy] = useState(false);
  const [deposit, setDeposit] = useState({ cents: 0, currency: 'USD' });

  const money = (cents, currency = 'USD') =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).format((Number(cents) || 0) / 100);

  const loadVanity = async () => {
    try {
      const data = await api.get('/me/numbers/vanity');
      setVanityList(data.items || []);
      setDeposit({ cents: data.depositCents || 0, currency: data.currency || 'USD' });
    } catch {
      // The search half of this card still works without the request list.
    }
  };

  useEffect(() => {
    loadVanity();
  }, []);

  const search = async (event) => {
    event?.preventDefault?.();
    const area = areaCode.trim();
    const want = prefix.trim();
    if (!/^\d{3}$/.test(area)) {
      toast.error('Area code first', 'Three digits, such as 413.');
      return;
    }
    if (want && !/^\d{3}$/.test(want)) {
      toast.error('A prefix is three digits', 'Such as 555, or leave it empty to see the whole area code.');
      return;
    }
    setSearching(true);
    try {
      const params = new URLSearchParams({ areaCode: area });
      if (want) params.set('prefix', want);
      const data = await api.get(`/me/numbers/available?${params.toString()}`);
      setResults(data.items || []);
      setMatched(data.matched || '');
      if (!(data.items || []).length) {
        toast.error('Nothing free in that area code', 'Try another area code — the carrier may have none left in this one.');
      }
    } catch (err) {
      setResults([]);
      setMatched('none');
      toast.error('Could not search for numbers', err.message);
    } finally {
      setSearching(false);
    }
  };

  const buy = async (item) => {
    if (
      !window.confirm(
        `Add ${item.display || item.e164}? It becomes a new extension on your account, and its rent is billed inside your next invoice.`
      )
    ) {
      return;
    }
    setBusy(item.e164);
    try {
      const data = await api.post('/me/numbers', { e164: item.e164 });
      toast.success('Number added', data.message);
      setResults((rows) => (rows || []).filter((row) => row.e164 !== item.e164));
      onChanged?.();
    } catch (err) {
      toast.error('Could not add that number', err.message);
    } finally {
      setBusy('');
    }
  };

  const requestVanity = async (event) => {
    event?.preventDefault?.();
    const requested = vanity.requested.trim();
    if (requested.length < 3) {
      toast.error('Write the number you want', 'A word such as COOL, or a full number such as 4135550199.');
      return;
    }
    const amount = money(deposit.cents, deposit.currency);
    if (
      !window.confirm(
        `Request ${requested}? ${amount ? `A ${amount} deposit is added to this month's bill — it is applied to the number if we find it, and refunded if we cannot.` : 'Support will look for it.'}`
      )
    ) {
      return;
    }
    setVanityBusy(true);
    try {
      const data = await api.post('/me/numbers/vanity', { requested, note: vanity.note.trim() });
      toast.success('Vanity number requested', data.message);
      setVanity({ requested: '', note: '' });
      loadVanity();
    } catch (err) {
      toast.error('Could not send that request', err.message);
    } finally {
      setVanityBusy(false);
    }
  };

  return (
    <Card
      title="Add a line"
      subtitle="Choose an area code and prefix: the closest five numbers are shown for you to pick from"
    >
      <form className="stack" onSubmit={search}>
        <div className="grid two">
          <Input
            label="Area code"
            value={areaCode}
            onChange={(event) => setAreaCode(event.target.value.replace(/\D/g, '').slice(0, 3))}
            placeholder="413"
            inputMode="numeric"
            hint="Three digits. Required."
          />
          <Input
            label="Prefix (optional)"
            value={prefix}
            onChange={(event) => setPrefix(event.target.value.replace(/\D/g, '').slice(0, 3))}
            placeholder="555"
            inputMode="numeric"
            hint="The next three digits, if you have a preference."
          />
        </div>
        <div className="row wrap" style={{ gap: 10, alignItems: 'center' }}>
          <Button type="submit" variant="primary" icon="search" loading={searching}>
            Show five numbers
          </Button>
          <span className="tiny dim">
            A number&apos;s rent is billed inside your invoice. Nothing is bought until you pick one.
          </span>
        </div>
      </form>

      {results === null ? null : results.length ? (
        <>
          {matched === 'areaCode' ? (
            <p className="tiny" style={{ margin: '10px 0 0' }}>
              No numbers left in {areaCode}-{prefix}. These are the closest in area code {areaCode}.
            </p>
          ) : null}
          <div className="table-wrap" style={{ marginTop: 12 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Region</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {results.map((item) => (
                  <tr key={item.e164}>
                    <td className="mono">{item.display || item.e164}</td>
                    <td className="tiny dim">{item.region || '—'}</td>
                    <td className="right">
                      <Button size="sm" loading={busy === item.e164} onClick={() => buy(item)}>
                        Add this line
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="tiny dim" style={{ margin: '12px 0 0' }}>
          Nothing came back for that area code. Try another one, or ask for a specific number below.
        </p>
      )}

      <hr className="sep" />

      <form className="stack" onSubmit={requestVanity}>
        <h3 style={{ fontSize: '0.9375rem', margin: 0 }}>Request a vanity number</h3>
        <p className="tiny dim" style={{ margin: 0 }}>
          A word such as COOL, or a number that spells something. We search the carrier and come back to you — a{' '}
          {money(deposit.cents, deposit.currency)} deposit holds the request and goes on this month&apos;s bill. It is
          applied to the number when we find it, and refunded if we cannot.
        </p>
        <div className="grid two">
          <Input
            label="The number you want"
            value={vanity.requested}
            onChange={(event) => setVanity({ ...vanity, requested: event.target.value.toUpperCase().slice(0, 30) })}
            placeholder="COOL or 4135550199"
          />
          <Input
            label="What it should spell (optional)"
            value={vanity.note}
            onChange={(event) => setVanity({ ...vanity, note: event.target.value.slice(0, 500) })}
            placeholder="Anything we should know"
          />
        </div>
        <div className="row wrap" style={{ gap: 10, alignItems: 'center' }}>
          <Button type="submit" variant="primary" loading={vanityBusy} disabled={!vanity.requested.trim()}>
            Request with {money(deposit.cents, deposit.currency)} deposit
          </Button>
        </div>
      </form>

      {vanityList.length ? (
        <div className="table-wrap" style={{ marginTop: 12 }}>
          <table className="table">
            <thead>
              <tr>
                <th>Requested</th>
                <th>Deposit</th>
                <th>Status</th>
                <th>Asked</th>
              </tr>
            </thead>
            <tbody>
              {vanityList.map((item) => (
                <tr key={item.id}>
                  <td className="mono">{item.requested}</td>
                  <td className="mono tiny">{money(item.depositCents, item.currency)}</td>
                  <td>
                    <Badge tone={item.status === 'fulfilled' ? 'success' : item.status === 'declined' ? 'danger' : 'info'}>
                      {item.status}
                    </Badge>
                  </td>
                  <td className="tiny dim">{when(item.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </Card>
  );
}

export function TrunksTab() {
  const { data, error } = useTelephony();
  if (!data) return <Loading rows={3} />;
  const rows = data.trunks || [];
  return (
    <Card title="Trunks" subtitle="The carriers carrying your numbers">
      {rows.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Carrier</th>
                <th>Numbers</th>
                <th>Region</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((trunk) => (
                <tr key={trunk.name || trunk.provider}>
                  <td>{trunk.name || trunk.provider}</td>
                  <td className="mono">{trunk.numbers}</td>
                  <td className="tiny dim">{trunk.regions || '—'}</td>
                  <td>
                    <Badge tone="success">{trunk.status}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty icon="server" title={error || 'No carrier trunks yet'}>
          A carrier appears here when a number on your account is bought and routed through it.
        </Empty>
      )}
      <p className="tiny dim" style={{ marginBottom: 0 }}>
        Carrier credentials and trunk changes stay with Telno support; your numbers keep working while they are made.
      </p>
    </Card>
  );
}

export function RoutingTab() {
  const { data, error } = useTelephony();
  if (!data) return <Loading rows={3} />;
  const rows = data.routing || [];
  return (
    <Card title="Call routing" subtitle="Where a call to each of your numbers lands">
      {rows.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Number</th>
                <th>Extension</th>
                <th>Answers at</th>
                <th>Fax</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((route) => (
                <tr key={route.id}>
                  <td className="mono">{route.number}</td>
                  <td className="mono">{route.extension || '—'}</td>
                  <td>{route.destination}</td>
                  <td className="tiny dim">{route.faxMode === 'voice' ? 'Off' : route.faxMode}</td>
                  <td>
                    <Badge tone="neutral">{route.status}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty icon="branch" title={error || 'No numbers routed yet'}>
          Once a number is assigned to your account, this is where it rings and who answers it.
        </Empty>
      )}
      <p className="tiny dim" style={{ marginBottom: 0 }}>
        Change where a line rings on its own card under Extensions, or ask support to move a number to a new destination.
      </p>
    </Card>
  );
}

/**
 * Voice agents, when the add-on is not on the account.
 *
 * Deliberately a shop window and not a switch: the agent tools only render when
 * the entitlement check says the add-on is live. Below it are the plans that
 * sell it, from the same catalogue the public subscribe page reads, so the
 * price a customer is shown here is the price they are charged.
 */
/**
 * Pre-built voice agent templates in My Telno.
 *
 * Each template is a monthly add-on. A customer who does not own it buys it
 * here through Stripe checkout on their existing account; once the checkout
 * clears, the card turns into "Create agent", which makes an ordinary draft
 * voice agent on this account from the template.
 */
export function TemplatesTab({ templates = [], numbers = [], payments, onUsed }) {
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const [useFor, setUseFor] = useState(null);
  const [useForm, setUseForm] = useState({ name: '', numberId: '' });
  const currency = (cents, code = 'USD') => money(cents, code);

  const buy = async (template) => {
    setBusy(template.id);
    try {
      const result = await api.post(`/me/templates/${template.id}/purchase`, {
        origin: window.location.origin,
      });
      if (result.alreadyOwned) {
        toast.success('This template is already on your account');
        onUsed?.();
        return;
      }
      if (result.checkoutUrl) {
        window.location.assign(result.checkoutUrl);
        return;
      }
      toast.error('Checkout did not open', 'Try again, or contact support.');
    } catch (err) {
      toast.error('Could not start checkout', err.message);
    } finally {
      setBusy('');
    }
  };

  const openUse = (template) => {
    setUseFor(template);
    setUseForm({ name: template.name, numberId: '' });
  };

  const useTemplate = async () => {
    if (!useFor) return;
    setBusy(useFor.id);
    try {
      const result = await api.post(`/me/templates/${useFor.id}/use`, {
        name: useForm.name.trim() || useFor.name,
        numberId: useForm.numberId || undefined,
      });
      toast.success(
        'Agent created from the template',
        result.workflow
          ? `${result.agent.name} is a draft and is in the Voice Agent GUI as workflow ${result.workflow.workflowId}.`
          : `${result.agent.name} is a draft in Voice agents.${result.workflowError ? ` Not sent to the GUI: ${result.workflowError}` : ''}`
      );
      setUseFor(null);
      onUsed?.();
    } catch (err) {
      toast.error('Could not create the agent', err.message);
    } finally {
      setBusy('');
    }
  };

  const paymentOff = payments && !payments.configured;

  return (
    <div className="stack" style={{ gap: 14 }}>
      <Card
        title="Voice agent templates"
        subtitle="Pre-built agents you can add to your plan for one monthly price"
      >
        {!templates.length ? (
          <Empty icon="sparkle" title="No templates on sale right now">
            Pre-built voice agents such as a receptionist appear here when they are available.
          </Empty>
        ) : (
          <div className="stack" style={{ gap: 10 }}>
            {templates.map((template) => (
              <div
                key={template.id}
                className="stack"
                style={{
                  gap: 8,
                  padding: '12px 14px',
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                }}
              >
                <div className="row wrap" style={{ gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                  <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                    <strong>{template.name}</strong>
                    <Badge tone="neutral">{String(template.category || 'template').replace(/-/g, ' ')}</Badge>
                    {template.featured ? <Badge tone="accent">Featured</Badge> : null}
                    {template.owned ? <Badge tone="success">On your account</Badge> : <Badge tone="warning">Add-on</Badge>}
                  </div>
                  <span className="mono">
                    {currency(template.priceCents, template.currency)}/{template.interval}
                  </span>
                </div>
                <span className="tiny dim">{template.tagline}</span>
                {template.description ? <span className="tiny dim">{template.description}</span> : null}
                <div className="stack" style={{ gap: 2 }}>
                  <span className="tiny dim">When it answers</span>
                  <span className="tiny">“{template.greeting}”</span>
                </div>
                <div className="row wrap" style={{ gap: 10, alignItems: 'center' }}>
                  {template.owned ? (
                    <Button
                      size="sm"
                      variant="primary"
                      icon="sparkle"
                      disabled={busy === template.id}
                      onClick={() => openUse(template)}
                    >
                      Create agent
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      loading={busy === template.id}
                      disabled={paymentOff}
                      onClick={() => buy(template)}
                    >
                      Buy {currency(template.priceCents, template.currency)}/{template.interval}
                    </Button>
                  )}
                  <span className="tiny dim">
                    {template.owned
                      ? 'Included in your add-ons. Create one agent from this template whenever you need it.'
                      : paymentOff
                        ? 'Card payment is not switched on yet. Ask support to add this template to your account.'
                        : 'Billed monthly with your subscription through Stripe. Cancel any time.'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {useFor ? (
        <Modal
          title={`Create an agent from ${useFor.name}`}
          subtitle="It starts as a draft, and you can edit it under Voice agents"
          onClose={() => setUseFor(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setUseFor(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={busy === useFor.id}
                disabled={!useForm.name.trim()}
                onClick={useTemplate}
              >
                Create agent
              </Button>
            </>
          }
        >
          <div className="stack" style={{ gap: 12 }}>
            <Input
              label="Agent name"
              value={useForm.name}
              maxLength={70}
              onChange={(event) => setUseForm({ ...useForm, name: event.target.value })}
            />
            <Select
              label="Attach to a number (optional)"
              value={useForm.numberId}
              onChange={(event) => setUseForm({ ...useForm, numberId: event.target.value })}
            >
              <option value="">No number yet — keep it as a draft</option>
              {numbers.map((number) => (
                <option key={number.id} value={number.id}>
                  {number.display || number.e164}
                </option>
              ))}
            </Select>
            <p className="tiny dim" style={{ margin: 0 }}>
              The agent starts as a draft and will not answer calls until you turn it on. Its greeting, script and voice
              come from the {useFor.name} template.
            </p>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

export function VoiceAgentsAddon({ plans = [], subscribeUrl = '/subscribe' }) {
  const money = (cents, currency = 'USD') =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).format((cents || 0) / 100);
  return (
    <div className="stack" style={{ gap: 14 }}>
      <Card title="Voice agents" subtitle="An add-on for the numbers you already have">
        <div className="stack" style={{ gap: 10 }}>
          <Badge tone="warning">Add-on</Badge>
          <p style={{ margin: 0 }}>
            A voice agent answers your line, greets the caller and takes a message. It is not included in a calling
            plan: it is added to the line you already pay for, and the agent tools open here as soon as the add-on is
            active.
          </p>
          {plans.length ? (
            <div className="stack" style={{ gap: 8 }}>
              {plans.map((plan) => (
                <div
                  key={plan.id}
                  className="row wrap"
                  style={{
                    gap: 12,
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '10px 12px',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                  }}
                >
                  <div>
                    <strong>{plan.name}</strong>
                    <div className="tiny dim">{plan.tagline}</div>
                  </div>
                  <div className="row" style={{ gap: 12, alignItems: 'center' }}>
                    <span className="mono">
                      {money(plan.priceCents, plan.currency)}/{plan.interval}
                    </span>
                    <a className="btn primary sm" href={`${subscribeUrl}?plan=${encodeURIComponent(plan.slug)}`}>
                      Add it
                    </a>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <span className="tiny dim">No add-on is on sale right now. Ask support to enable voice agents on your line.</span>
          )}
          <span className="tiny dim">
            The add-on is billed with your subscription and can be cancelled without changing your calling plan.
          </span>
        </div>
      </Card>
    </div>
  );
}
