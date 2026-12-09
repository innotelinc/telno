import { useEffect, useRef, useState } from 'react';
import { api, clockTime, duration, relativeTime } from '../api.js';
import { Badge, Button, Card, Empty, Icon, Loading, PageHeader, Stat, statusTone } from '../ui.jsx';

export default function Calls({ embedded = false }) {
  const [items, setItems] = useState([]);
  const [stats, setStats] = useState(null);
  const [direction, setDirection] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [retention, setRetention] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const debounce = useRef();
  const filters = `limit=60${direction ? `&direction=${direction}` : ''}${query ? `&q=${encodeURIComponent(query)}` : ''}`;

  useEffect(() => {
    const load = async () => {
      try {
        const [calls, statsData] = await Promise.all([
          api.get(`/calls?limit=60${direction ? `&direction=${direction}` : ''}${query ? `&q=${encodeURIComponent(query)}` : ''}`),
          api.get('/calls/stats'),
        ]);
        setItems(calls.items);
        setHasMore(!!calls.hasMore);
        setStats(statsData);
        setRetention(calls.retention || null);
      } catch {
        /* surfaced by the empty state */
      } finally {
        setLoading(false);
      }
    };
    clearTimeout(debounce.current);
    debounce.current = setTimeout(load, query ? 280 : 0);
    const timer = setInterval(load, 15000);
    return () => {
      clearTimeout(debounce.current);
      clearInterval(timer);
    };
  }, [direction, query]);

  const loadOlder = async () => {
    setLoadingMore(true);
    try {
      const calls = await api.get(`/calls?${filters}&offset=${items.length}`);
      setItems((list) => {
        const seen = new Set(list.map((call) => call.id));
        return [...list, ...calls.items.filter((call) => !seen.has(call.id))];
      });
      setHasMore(!!calls.hasMore);
    } catch {
      /* the button stays available to try again */
    } finally {
      setLoadingMore(false);
    }
  };

  const last24 = stats?.last24h || { total: 0, answered: 0, missed: 0, avgTalk: 0 };
  const rate = last24.total ? Math.round((last24.answered / last24.total) * 100) : 0;

  return (
    <>
      {embedded ? null : <PageHeader title="Call history" subtitle="Ingested from the switch over AMI; idempotent on call id" />}

      {retention ? (
        <div className="inline-notice" style={{ marginBottom: 14, alignItems: 'flex-start' }}>
          <Icon name="shield" size={16} />
          <div>
            <strong style={{ fontSize: '0.8125rem' }}>Call history is retained evidence.</strong>
            <p className="tiny dim" style={{ margin: '2px 0 0' }}>
              Customers, users and staff cannot delete a call or its recording. Only{' '}
              {retention.primaryAdmin}’s admin identities can authorize a recording replacement.
              {retention.canRemove
                ? ' Your account is on that list; a replacement is written to the audit trail.'
                : ` The primary admin is ${retention.primaryEmail}.`}
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid stats">
        <Stat label="Last 24h" value={last24.total} foot="All directions" />
        <Stat label="Answered" value={last24.answered} foot={`${rate}% answer rate`} />
        <Stat label="Missed" value={last24.missed} foot="No answer, busy or failed" tone={last24.missed ? 'var(--warning)' : undefined} />
        <Stat label="Avg talk" value={duration(last24.avgTalk)} foot="Answered calls only" />
      </div>

      <Card bodyClass="tight">
        <div className="row wrap" style={{ padding: 12, gap: 8 }}>
          <div className="search">
            <Icon name="search" size={14} />
            <input
              className="input"
              placeholder="Filter by number or extension…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Filter calls"
            />
          </div>
          <select
            className="select"
            style={{ width: 160 }}
            value={direction}
            onChange={(event) => setDirection(event.target.value)}
            aria-label="Filter by direction"
          >
            <option value="">All directions</option>
            <option value="inbound">Inbound</option>
            <option value="outbound">Outbound</option>
            <option value="internal">Internal</option>
          </select>
          {stats?.active > 0 ? <Badge tone="success" dot="live">{stats.active} live</Badge> : null}
        </div>

        {loading ? (
          <div style={{ padding: 16 }}>
            <Loading rows={5} />
          </div>
        ) : items.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Direction</th>
                  <th>From</th>
                  <th>To</th>
                  <th>Ext</th>
                  <th>Trunk</th>
                  <th>Started</th>
                  <th className="align-right">Talk</th>
                  <th>Recording</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {items.map((call) => (
                  <tr key={call.id}>
                    <td>
                      <span className="row" style={{ gap: 5 }}>
                        <Icon
                          name={call.direction === 'inbound' ? 'arrowDown' : call.direction === 'outbound' ? 'arrowUp' : 'branch'}
                          size={13}
                        />
                        <span className="tiny muted">{call.direction}</span>
                      </span>
                    </td>
                    <td className="num tiny nowrap">{call.from || '—'}</td>
                    <td className="num tiny nowrap">{call.to || '—'}</td>
                    <td className="tiny mono">{call.extension || '—'}</td>
                    <td className="tiny dim">{call.trunk || '—'}</td>
                    <td className="tiny dim nowrap" title={call.startedAt}>
                      {clockTime(call.startedAt)} · {relativeTime(call.startedAt)}
                    </td>
                    <td className="align-right tiny mono">{duration(call.billsec || call.duration)}</td>
                    <td>
                      {call.recording ? (
                        <audio
                          controls
                          preload="none"
                          src={call.audioUrl}
                          style={{ width: 190, height: 30 }}
                          aria-label={`Recording of the call with ${call.from || call.to}`}
                          title="Call recordings are retained evidence."
                        />
                      ) : (
                        <span className="tiny dim">—</span>
                      )}
                    </td>
                    <td>
                      <Badge tone={statusTone(call.disposition)}>{call.disposition}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon="calls" title="No calls recorded">
            The platform writes a row per leg from AMI events. Place a test call, or run the seed for demo data.
          </Empty>
        )}
        {hasMore ? (
          <div className="row" style={{ justifyContent: 'center', padding: 12 }}>
            <Button size="sm" variant="ghost" loading={loadingMore} onClick={loadOlder}>
              Load older calls
            </Button>
          </div>
        ) : null}
      </Card>
    </>
  );
}
