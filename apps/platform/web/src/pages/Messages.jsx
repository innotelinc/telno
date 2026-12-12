import { useEffect, useMemo, useState } from 'react';
import { api, relativeTime } from '../api.js';
import {
  Badge,
  Button,
  Card,
  Empty,
  Icon,
  Loading,
  Modal,
  PageHeader,
  Select,
  Stat,
  Tabs,
  Textarea,
  Input,
  useToast,
} from '../ui.jsx';

const STATUS_TONE = { delivered: 'success', sent: 'info', received: 'info', queued: 'warning', failed: 'danger', read: 'success' };
// What carried the message, which is what decides whether reading it costs
// anything: an SMS or MMS left the platform over the carrier, a web message did
// not, and the Secure tab is internal-only. The tag is the answer to "is this
// one billed?", so it is shown rather than left to the raw channel name.
const CHANNEL_TAG = {
  sms: { label: 'SMS', tone: 'info' },
  mms: { label: 'MMS', tone: 'warning' },
  web: { label: 'Web', tone: 'neutral' },
};
const BLANK = { channel: 'sms', to: '', from: '', body: '' };
const BLANK_SECURE = { to: '', body: '' };

/**
 * Two kinds of message, and they are not the same thing.
 *
 * Carrier texts leave the platform and cost money per message; internal secure
 * messages never leave it, cost nothing and are sealed at rest. Presenting them
 * as one list would hide the difference that matters — whether a third party
 * carries the message — so they are separate tabs.
 */
export default function Messages({ embedded = false }) {
  const toast = useToast();
  const [mode, setMode] = useState('sms');
  const modeTabs = (
    <Tabs
      value={mode}
      onChange={setMode}
      tabs={[
        { value: 'sms', label: 'Texts' },
        { value: 'secure', label: 'Secure' },
      ]}
      label="Message type"
    />
  );

  return (
    <>
      {embedded ? (
        <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 10 }}>
          {modeTabs}
        </div>
      ) : (
        <PageHeader
          title="Messages"
          subtitle="Texts on your numbers, and secure messages that never leave this platform"
          actions={modeTabs}
        />
      )}
      {mode === 'sms' ? <CarrierMessages toast={toast} /> : <SecureMessages toast={toast} />}
    </>
  );
}

/* ------------------------------------------------------------------ texts -- */

function CarrierMessages({ toast }) {
  const [items, setItems] = useState([]);
  const [optouts, setOptouts] = useState([]);
  // Whether the switch can accept a text at all. An empty list means nothing
  // has arrived, which is not the same as nothing being able to arrive — this is
  // what tells the two apart on the screen someone checks first.
  const [smsHealth, setSmsHealth] = useState(null);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [channel, setChannel] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState(BLANK);
  // Which of our numbers a text leaves from. A line usually has one, so the
  // field is only a choice when the account holds more than one DID.
  const [fromNumbers, setFromNumbers] = useState([]);

  const load = async () => {
    try {
      // The list of numbers that said STOP is loaded beside the messages: a
      // text that cannot be queued is only explicable if the reason is on the
      // same page as the compose button.
      const [data, consent, sms] = await Promise.all([
        api.get(`/messages${channel ? `?channel=${channel}` : ''}`),
        api.get('/sms/optouts').catch(() => ({ items: [] })),
        // Staff only: a customer gets a 403 here and simply does not see the
        // wiring report, which is an operator's business, not theirs.
        api.get('/sms/health').catch(() => null),
      ]);
      setItems(data.items);
      setSummary(data.summary);
      setOptouts(consent.items || []);
      setSmsHealth(sms);
      api
        .get('/numbers')
        .then((numbers) =>
          setFromNumbers(
            (numbers.items || [])
              .filter((number) => number.e164)
              .map((number) => ({ value: number.e164, label: number.e164 }))
          )
        )
        // A customer's own screen may not list the registry; sending still
        // works from the line's default number.
        .catch(() => setFromNumbers([]));
    } catch (err) {
      toast.error('Could not load messages', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel]);

  const send = async () => {
    setBusy('new');
    try {
      const data = await api.post('/messages', form);
      setItems((list) => [data.message, ...list]);
      load();
      setOpen(false);
      setForm(BLANK);
      toast.success(
        data.message?.status === 'sent' ? 'Text sent' : 'Message queued',
        data.provider === 'console'
          ? 'No SMS provider configured — it stays queued.'
          : data.from
            ? `Sent from ${data.from} through ${data.provider}.`
            : `Handed to ${data.provider}.`
      );
    } catch (err) {
      toast.error('Could not send the message', err.message);
    } finally {
      setBusy('');
    }
  };

  const clearOptOut = async (number) => {
    setBusy(number);
    try {
      await api.del(`/sms/optouts/${encodeURIComponent(number)}`);
      load();
      toast.success('Opt-out cleared', `${number} can be texted again.`);
    } catch (err) {
      toast.error('Could not clear the opt-out', err.message);
    } finally {
      setBusy('');
    }
  };

  const remove = async (message) => {
    // Deleting is not only a console action: the text is on the carrier's
    // history too, and leaving it there would mean it comes back on the next
    // backfill. The handset's own copy is local to the phone and stays.
    if (!window.confirm('Delete this text here and from the VoIP.ms history?')) return;
    setBusy(message.id);
    try {
      const data = await api.del(`/messages/${message.id}`);
      setItems((list) => list.filter((item) => item.id !== message.id));
      const extensions = (data?.handset?.extensions || []).join(', ');
      toast.success(
        'Deleted',
        data?.carrierDeleted
          ? `Removed here and from VoIP.ms${extensions ? `. The desk phone (${extensions}) keeps its own copy.` : '.'}`
          : 'Removed here. This one was not on the carrier, so nothing was deleted there.'
      );
      load();
    } catch (err) {
      toast.error('Could not delete the message', err.message);
    } finally {
      setBusy('');
    }
  };

  const retry = async (message) => {
    setBusy(message.id);
    try {
      const data = await api.patch(`/messages/${message.id}`, { status: 'queued' });
      setItems((list) => list.map((item) => (item.id === message.id ? data.message : item)));
      load();
      toast.success('Requeued');
    } catch (err) {
      toast.error('Could not requeue the message', err.message);
    } finally {
      setBusy('');
    }
  };

  const missing = (smsHealth?.checks || []).filter((check) => !check.ok);

  return (
    <>
      {smsHealth && smsHealth.ready === false ? (
        <Card title="Texts cannot arrive yet" subtitle="The switch would drop a SIP text before it reached this list">
          <ul className="tiny" style={{ margin: 0, paddingLeft: 18 }}>
            {missing.map((check) => (
              <li key={check.key}>
                <strong>{check.label}</strong> — {check.detail}
              </li>
            ))}
          </ul>
          <p className="tiny dim" style={{ marginTop: 8 }}>
            The same checks, with the callback URL, are on Health → Inbound texts.
          </p>
        </Card>
      ) : null}

      <div className="grid stats">
        <Stat label="Outbound" value={summary?.sent ?? '—'} foot="Queued and sent" />
        <Stat
          label="Inbound"
          value={summary?.received ?? '—'}
          foot={`${summary?.inboundSms ?? 0} SMS · ${summary?.inboundMms ?? 0} MMS arrived`}
        />
        <Stat label="Failed" value={summary?.failed ?? '—'} foot="Provider rejected" tone={summary?.failed ? 'var(--danger)' : undefined} />
        <Stat label="Provider" value={summary?.provider ?? '—'} foot="Verification channel" />
      </div>

      <Card
        title="Threads"
        bodyClass="tight"
        actions={
          <>
            <select className="select" style={{ width: 140 }} value={channel} onChange={(e) => setChannel(e.target.value)} aria-label="Filter by channel">
              <option value="">All channels</option>
              <option value="sms">SMS</option>
              <option value="mms">MMS</option>
              <option value="web">Web</option>
            </select>
            <Button size="sm" variant="primary" icon="message" onClick={() => setOpen(true)}>Compose</Button>
          </>
        }
      >
        {loading ? (
          <div style={{ padding: 16 }}><Loading rows={5} /></div>
        ) : items.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th></th>
                  <th>Channel</th>
                  <th>Counterpart</th>
                  <th>Message</th>
                  <th>When</th>
                  <th>Status</th>
                  <th className="align-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.map((message) => (
                  <tr key={message.id}>
                    <td><Icon name={message.direction === 'inbound' ? 'arrowDown' : 'arrowUp'} size={13} /></td>
                    <td><Badge tone={CHANNEL_TAG[message.channel]?.tone || 'neutral'}>{CHANNEL_TAG[message.channel]?.label || message.channel}</Badge></td>
                    <td className="tiny num nowrap">{message.direction === 'inbound' ? message.from : message.to}</td>
                    <td className="tiny" style={{ maxWidth: 420 }}>{message.body}</td>
                    <td className="tiny dim nowrap">{relativeTime(message.sentAt)}</td>
                    <td><Badge tone={STATUS_TONE[message.status] || 'neutral'}>{message.status}</Badge></td>
                    <td className="align-right">
                      {message.status === 'failed' ? (
                        <Button size="sm" variant="ghost" icon="refresh" loading={busy === message.id} onClick={() => retry(message)}>
                          Requeue
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="trash"
                        title="Delete here and from VoIP.ms"
                        aria-label={`Delete the ${message.channel} message ${message.direction === 'inbound' ? 'from' : 'to'} ${message.direction === 'inbound' ? message.from : message.to}`}
                        loading={busy === message.id}
                        onClick={() => remove(message)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="message" title="No messages" action={<Button variant="primary" onClick={() => setOpen(true)}>Compose one</Button>}>
            Outbound texts are queued and only marked delivered when a provider confirms it.
          </Empty>
        )}
      </Card>

      <Card
        title="Opted out"
        subtitle="A reply that is only STOP is recorded here, and refused on every text this platform sends"
        bodyClass="tight"
      >
        {optouts.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Asked</th>
                  <th>When</th>
                  <th className="align-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {optouts.map((item) => (
                  <tr key={item.number}>
                    <td className="tiny num nowrap">{item.number}</td>
                    <td>
                      <Badge tone={item.state === 'opted_out' ? 'danger' : 'neutral'}>{item.keyword || item.state}</Badge>
                    </td>
                    <td className="tiny dim nowrap">{relativeTime(item.updatedAt)}</td>
                    <td className="align-right">
                      {item.state === 'opted_out' ? (
                        <Button size="sm" variant="ghost" loading={busy === item.number} onClick={() => clearOptOut(item.number)}>
                          Clear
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
          <Empty icon="message" title="Nobody has opted out">
            Someone who texts STOP is listed here, and this platform stops texting them until the opt-out is cleared.
          </Empty>
        )}
      </Card>

      {open ? (
        <Modal
          title="Compose text"
          subtitle="Numbers resolve to the registry; unknown numbers create a row"
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="primary" loading={busy === 'new'} disabled={!form.to.trim() || !form.body.trim()} onClick={send}>
                {form.channel === 'web' ? 'Post message' : 'Send text'}
              </Button>
            </>
          }
        >
          <div className="stack">
            <Select label="Channel" value={form.channel} onChange={(e) => setForm({ ...form, channel: e.target.value })}>
              <option value="sms">SMS</option>
              <option value="mms">MMS</option>
              <option value="web">Web</option>
            </Select>
            <Input label="To" value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })} placeholder="+1 415 555 0111" />
            {form.channel !== 'web' && fromNumbers.length > 1 ? (
              <Select label="From" value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value })}>
                <option value="">The platform's default texting number</option>
                {fromNumbers.map((number) => (
                  <option key={number.value} value={number.value}>{number.label}</option>
                ))}
              </Select>
            ) : null}
            <Textarea
              label="Body"
              rows={4}
              maxLength={1600}
              value={form.body}
              onChange={(e) => setForm({ ...form, body: e.target.value })}
              hint={`${form.body.length}/1600 characters`}
            />
          </div>
        </Modal>
      ) : null}
    </>
  );
}

/* ----------------------------------------------------------------- secure -- */

function SecureMessages({ toast }) {
  const [data, setData] = useState({ items: [], threads: [], summary: null });
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [recipients, setRecipients] = useState([]);
  const [form, setForm] = useState(BLANK_SECURE);

  const load = async () => {
    try {
      const result = await api.get('/secure-messages');
      setData({ items: result.items, threads: result.threads, summary: result.summary });
    } catch (err) {
      toast.error('Could not load secure messages', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadRecipients = async () => {
    try {
      const result = await api.get('/secure-messages/recipients');
      setRecipients(result.items);
    } catch (err) {
      toast.error('Could not load recipients', err.message);
    }
  };

  const conversation = useMemo(
    () => (active ? [...data.items].filter((item) => item.threadId === active).reverse() : []),
    [active, data.items]
  );

  const send = async () => {
    setBusy('new');
    try {
      const result = await api.post('/secure-messages', form);
      setOpen(false);
      setForm(BLANK_SECURE);
      setActive(result.threadId);
      load();
      toast.success('Delivered', 'Internal message — sealed at rest, no carrier involved.');
    } catch (err) {
      toast.error('Could not send', err.message);
    } finally {
      setBusy('');
    }
  };

  const openCompose = () => {
    loadRecipients();
    setOpen(true);
  };

  const summary = data.summary;

  return (
    <>
      <div className="grid stats">
        <Stat label="Threads" value={summary?.threads ?? '—'} foot="Conversations you are in" />
        <Stat label="Messages" value={summary?.total ?? '—'} foot="Sealed in the database" />
        <Stat label="Unread" value={summary?.unread ?? '—'} foot="Delivered, not opened" />
        <Stat label="Cost" value="$0.00" foot="No carrier, no per-message fee" />
      </div>

      <Card
        title={active ? `Conversation with ${active.split('|').filter((part) => part).join(' ⇄ ')}` : 'Internal threads'}
        bodyClass="tight"
        actions={
          <>
            {active ? <Button size="sm" variant="ghost" icon="arrowLeft" onClick={() => setActive('')}>All threads</Button> : null}
            <Button size="sm" variant="primary" icon="message" onClick={openCompose}>New secure message</Button>
          </>
        }
      >
        {loading ? (
          <div style={{ padding: 16 }}><Loading rows={4} /></div>
        ) : active ? (
          <div className="stack" style={{ padding: 14, maxHeight: 420, overflowY: 'auto' }}>
            {conversation.map((item) => (
              <div
                key={item.id}
                className="card"
                style={{
                  padding: '8px 12px',
                  alignSelf: item.direction === 'outbound' ? 'flex-end' : 'flex-start',
                  maxWidth: '78%',
                  background: item.direction === 'outbound' ? 'var(--accent-soft, rgba(90,120,255,0.12))' : undefined,
                }}
              >
                <div className="tiny dim">{item.direction === 'outbound' ? 'You' : item.from} · {relativeTime(item.createdAt)}</div>
                <div style={{ fontSize: '0.8125rem', whiteSpace: 'pre-wrap' }}>{item.body}</div>
              </div>
            ))}
            {!conversation.length ? <p className="tiny dim">No messages in this thread yet.</p> : null}
          </div>
        ) : data.threads.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>With</th>
                  <th>Last message</th>
                  <th>When</th>
                  <th className="align-right">Unread</th>
                </tr>
              </thead>
              <tbody>
                {data.threads.map((thread) => (
                  <tr key={thread.threadId} style={{ cursor: 'pointer' }} onClick={() => setActive(thread.threadId)}>
                    <td className="tiny num nowrap">{thread.counterpart}</td>
                    <td className="tiny" style={{ maxWidth: 460 }}>{thread.last}</td>
                    <td className="tiny dim nowrap">{relativeTime(thread.lastAt)}</td>
                    <td className="align-right">{thread.unread ? <Badge tone="warning">{thread.unread}</Badge> : <span className="tiny dim">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="shield" title="No secure messages" action={<Button variant="primary" onClick={openCompose}>Start a conversation</Button>}>
            Messages between people on this platform stay here: no carrier, no per-message fee, sealed at rest.
          </Empty>
        )}
      </Card>

      {open ? (
        <Modal
          title="New secure message"
          subtitle="Delivered in the app — nothing leaves this deployment"
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="primary" loading={busy === 'new'} disabled={!form.to || !form.body.trim()} onClick={send}>
                Send securely
              </Button>
            </>
          }
        >
          <div className="stack">
            <Select label="To" value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })}>
              <option value="">Choose a person or line</option>
              {recipients.map((entry) => (
                <option key={entry.value} value={entry.value}>{entry.label}</option>
              ))}
            </Select>
            <Textarea
              label="Message"
              rows={6}
              maxLength={4000}
              value={form.body}
              onChange={(e) => setForm({ ...form, body: e.target.value })}
              hint={`${form.body.length}/4000 characters · encrypted with AES-256-GCM before it is stored`}
            />
          </div>
        </Modal>
      ) : null}
    </>
  );
}
