import { useEffect, useState } from 'react';
import { api, prettyNumber, relativeTime } from '../api.js';
import { Badge, Button, Card, Empty, Loading, PageHeader, Tabs, useToast } from '../ui.jsx';

const TABS = [
  { value: 'all', label: 'All' },
  { value: 'message', label: 'Messages' },
  { value: 'callback', label: 'Callbacks' },
  { value: 'appointment', label: 'Appointments' },
  { value: 'transfer', label: 'Transfers' },
];

const KIND = {
  message: { label: 'Message', tone: 'info' },
  callback: { label: 'Callback', tone: 'warning' },
  appointment: { label: 'Appointment', tone: 'success' },
  transfer: { label: 'Transfer', tone: 'neutral' },
};

const BOOKED = new Set(['callback', 'appointment']);

const dateTime = (value) =>
  new Date(value).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

/**
 * What the voice agent filed on a call.
 *
 * The caller's own words are the useful part, so each request is a card rather
 * than a row in a table: a name, a number to ring back, the message, and the
 * time they asked for. `notify` says whether the team was actually told, which
 * is the difference between a request somebody will see and one sitting only
 * in this list.
 */
export default function AgentRequests() {
  const toast = useToast();
  const [tab, setTab] = useState('all');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      // Handoffs are events rather than requests — nobody has to answer one, a
      // person is already on the phone — so they come from their own endpoint
      // and are folded into the same list.
      const [requests, transfers] = await Promise.all([
        api.get('/agent/requests?limit=200'),
        api.get('/agent/transfers?limit=100'),
      ]);
      const handoffs = (transfers.items || []).map((item) => ({
        ...item,
        kind: 'transfer',
        reference: item.callId ? `XFR-${item.callId.slice(-6).toUpperCase()}` : '',
        message: item.reason,
        preferredAt: null,
        status: '',
        notify: '',
      }));
      const items = [...handoffs, ...(requests.items || [])].sort((a, b) =>
        String(b.createdAt).localeCompare(String(a.createdAt))
      );
      setData({
        items,
        counts: { ...(requests.counts || {}), transfer: handoffs.length },
      });
    } catch (err) {
      toast.error('Could not load agent requests', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const clearAll = async () => {
    if (
      !window.confirm(
        'Clear all agent requests? Messages, callbacks, appointments and handoffs are removed from this page for good.'
      )
    ) {
      return;
    }
    setClearing(true);
    try {
      const result = await api.del('/agent/requests');
      toast.success('Agent requests cleared', `${result.deleted || 0} removed.`);
      await load();
    } catch (err) {
      toast.error('Could not clear agent requests', err.message);
    } finally {
      setClearing(false);
    }
  };

  const counts = data?.counts || {};
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const items = (data?.items || []).filter((item) => tab === 'all' || item.kind === tab);

  return (
    <>
      <PageHeader
        title="Agent requests"
        subtitle="Messages, callbacks, appointments and handoffs the voice agent left"
        actions={
          <>
            {total > 0 ? (
              <Button variant="ghost" icon="trash" loading={clearing} onClick={clearAll}>
                Clear all
              </Button>
            ) : null}
            <Button variant="ghost" icon="refresh" onClick={load}>
              Refresh
            </Button>
          </>
        }
      />

      <div className="row wrap">
        <Tabs
          tabs={TABS.map((entry) => ({
            ...entry,
            count: entry.value === 'all' ? total : counts[entry.value] || 0,
          }))}
          value={tab}
          onChange={setTab}
        />
      </div>

      {loading ? (
        <Loading rows={4} />
      ) : items.length ? (
        <div className="stack">
          {items.map((item) => {
            const kind = KIND[item.kind] || { label: item.kind, tone: 'neutral' };
            // A handoff carries the caller's number and the reason, never a name
            // of its own, so the number is the title. Repeating it underneath
            // read as a duplicate line.
            const named = Boolean(item.name && item.phone);
            const hasMeta = Boolean(named || item.email || item.company);
            return (
              <Card key={item.id} bodyClass="tight">
                <div className="result">
                  <div className="avatar">{(item.name || '?').slice(0, 2).toUpperCase()}</div>
                  <div className="result-main">
                    <div className="row wrap" style={{ gap: 8 }}>
                      <span className="result-name truncate">{item.name || item.phoneDisplay}</span>
                      <Badge tone={kind.tone}>{kind.label}</Badge>
                      <span className="mono tiny dim">{item.reference}</span>
                    </div>
                    <div className="result-meta">
                      {named ? (
                        <a className="mono" href={`tel:${item.phone}`}>
                          {item.phoneDisplay || prettyNumber(item.phone)}
                        </a>
                      ) : null}
                      {item.email ? <span>· {item.email}</span> : null}
                      {item.company ? <span>· {item.company}</span> : null}
                      <span>
                        {hasMeta ? '· ' : ''}
                        {relativeTime(item.createdAt)}
                      </span>
                    </div>
                    {item.preferredAt ? (
                      <p className="tiny" style={{ marginTop: 4 }}>
                        Preferred time: <strong>{dateTime(item.preferredAt)}</strong>
                      </p>
                    ) : BOOKED.has(item.kind) ? (
                      <p className="tiny dim" style={{ marginTop: 4 }}>
                        Preferred time: as soon as possible
                      </p>
                    ) : null}
                    {item.message ? (
                      <p className="tiny dim" style={{ marginTop: 4 }}>
                        “{item.message}”
                      </p>
                    ) : null}
                    {item.kind === 'transfer' ? (
                      <p className="tiny dim" style={{ marginTop: 4 }}>
                        Handed to a person on the team
                      </p>
                    ) : (
                      <p className="tiny dim" style={{ marginTop: 4 }}>
                        {item.notify === 'oasis'
                          ? 'Emailed through Oasis'
                          : item.notify
                            ? `Emailed through ${item.notify}`
                            : 'Not emailed'}
                      </p>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      ) : (
        <Empty
          icon="inbox"
          title={tab === 'all' ? 'No agent requests yet' : `No ${tab}s yet`}
          action={
            <Button variant="ghost" icon="refresh" onClick={load}>
              Refresh
            </Button>
          }
        >
          When the voice agent takes a message, books a callback, schedules an appointment or hands
          a call to a person, it appears here.
        </Empty>
      )}
    </>
  );
}
