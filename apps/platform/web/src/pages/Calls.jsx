import { Fragment, useEffect, useRef, useState } from 'react';
import { api, clockTime, duration, relativeTime } from '../api.js';
import { Badge, Button, Card, Empty, Icon, Loading, PageHeader, Stat, statusTone } from '../ui.jsx';

/**
 * The raw switch records behind a call, opened from its row.
 *
 * The row is the platform's reading; this is the evidence it was read from. It
 * is fetched only when the row is opened, so the list stays one request.
 */
function CallLegs({ detail, agent }) {
  if (!detail) return null;
  if (detail.loading) {
    return <div className="tiny dim" style={{ padding: '10px 14px' }}>Reading the switch journal…</div>;
  }
  if (detail.error) {
    return <div className="tiny" style={{ padding: '10px 14px', color: 'var(--danger)' }}>{detail.error}</div>;
  }
  if (!detail.journaled) {
    return (
      <div className="tiny dim" style={{ padding: '10px 14px' }}>
        No raw record covers this call. The journal starts when journaling was deployed, so an
        earlier row cannot be replayed.
      </div>
    );
  }
  return (
    <div style={{ padding: '10px 14px' }}>
      <div className="row wrap" style={{ gap: 8, marginBottom: 8 }}>
        <Icon name="calls" size={14} />
        <strong className="tiny">Raw switch records</strong>
        <span className="tiny dim">
          {detail.legs.length} {detail.legs.length === 1 ? 'leg' : 'legs'} in {detail.files.join(', ')}
        </span>
        {agent ? (
          <span className="tiny dim">
            · {agent.label} <strong>{agent.name}</strong>
            {agent.afterRing ? ' took the call after the line rang' : ' answered this number'}
          </span>
        ) : null}
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Start</th>
              <th>Leg</th>
              <th>Channel</th>
              <th>Context</th>
              <th>From</th>
              <th>To</th>
              <th className="align-right">Bill</th>
              <th>Result</th>
              <th>Cause</th>
            </tr>
          </thead>
          <tbody>
            {detail.legs.map((leg) => (
              <tr key={`${leg.file}-${leg.uniqueid}-${leg.startTime}-${leg.channel}`}>
                <td className="tiny dim nowrap">{leg.startTime || '—'}</td>
                <td className="tiny mono">{leg.uniqueid || '—'}</td>
                <td className="tiny mono nowrap">{leg.channel || '—'}</td>
                <td className="tiny dim">{leg.context || '—'}</td>
                <td className="num tiny nowrap">{leg.source || '—'}</td>
                <td className="num tiny nowrap">{leg.destination || '—'}</td>
                <td className="align-right tiny mono">{duration(leg.billsec || leg.duration)}</td>
                <td>
                  <Badge tone={statusTone(String(leg.disposition || '').toLowerCase())}>
                    {leg.disposition || 'unknown'}
                  </Badge>
                </td>
                <td className="tiny dim">{leg.cause || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {detail.replay ? (
        <p className="tiny dim" style={{ margin: '8px 0 0' }}>
          Read from the CDR records alone: <strong>{detail.replay.direction}</strong> from{' '}
          {detail.replay.from_number || 'an unknown caller'} to {detail.replay.to_number || 'an unknown number'} (
          {detail.replay.disposition}). The row may know more than the records — the switch's channel
          events carry the DID and whether a phone rang.
          {detail.ingressJournaled
            ? ''
            : ' This record predates ingress journaling, so its direction may read as internal.'}
        </p>
      ) : null}
    </div>
  );
}

export default function Calls({ embedded = false, recordedOnly = false }) {
  // The Recordings panel is the same call log narrowed to rows with audio:
  // one reader, one player, one retention rule.
  const [items, setItems] = useState([]);
  const [stats, setStats] = useState(null);
  const [direction, setDirection] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retention, setRetention] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [openId, setOpenId] = useState('');
  const [details, setDetails] = useState({});
  const debounce = useRef();
  const recordedParam = recordedOnly ? '&recorded=1' : '';
  const filters = `limit=60${direction ? `&direction=${direction}` : ''}${recordedOnly ? '&recorded=1' : ''}${query ? `&q=${encodeURIComponent(query)}` : ''}`;

  useEffect(() => {
    const load = async () => {
      try {
        const [calls, statsData] = await Promise.all([
          api.get(`/calls?limit=60${direction ? `&direction=${direction}` : ''}${recordedParam}${query ? `&q=${encodeURIComponent(query)}` : ''}`),
          api.get('/calls/stats'),
        ]);
        setItems(calls.items);
        setHasMore(!!calls.hasMore);
        setStats(statsData);
        setRetention(calls.retention || null);
        setError('');
      } catch (err) {
        setError(err.message || 'Could not load calls');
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
  }, [direction, query, recordedParam]);

  const loadOlder = async () => {
    setLoadingMore(true);
    try {
      const calls = await api.get(`/calls?${filters}&offset=${items.length}`);
      setItems((list) => {
        const seen = new Set(list.map((call) => call.id));
        return [...list, ...calls.items.filter((call) => !seen.has(call.id))];
      });
      setHasMore(!!calls.hasMore);
      setError('');
    } catch (err) {
      setError(err.message || 'Could not load calls');
    } finally {
      setLoadingMore(false);
    }
  };

  /**
   * Open one call's raw records, fetching them the first time only.
   *
   * A row can be opened while the list is polling, so the detail is kept by
   * call id rather than as one "current" selection.
   */
  const toggle = async (call) => {
    if (openId === call.id) {
      setOpenId('');
      return;
    }
    setOpenId(call.id);
    if (details[call.id]) return;
    setDetails((map) => ({ ...map, [call.id]: { loading: true } }));
    try {
      const result = await api.get(`/calls/${call.id}/legs`);
      setDetails((map) => ({ ...map, [call.id]: { ...result, loading: false } }));
    } catch (err) {
      setDetails((map) => ({ ...map, [call.id]: { loading: false, error: err.message } }));
    }
  };

  const last24 = stats?.last24h || { total: 0, answered: 0, missed: 0, avgTalk: 0 };
  const rate = last24.total ? Math.round((last24.answered / last24.total) * 100) : 0;

  return (
    <>
      {embedded ? null : recordedOnly ? (
        <PageHeader title="Recordings" subtitle="Calls with saved audio, newest first" />
      ) : (
        <PageHeader title="Call history" subtitle="Ingested from the switch over AMI; idempotent on call id" />
      )}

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
                  <Fragment key={call.id}>
                    <tr
                      className="clickable"
                      onClick={() => toggle(call)}
                      aria-expanded={openId === call.id}
                      title="Show the raw switch records for this call"
                    >
                      <td>
                        <span className="row" style={{ gap: 5 }}>
                          <Icon name={openId === call.id ? 'chevronDown' : 'chevron'} size={12} />
                          <Icon
                            name={call.direction === 'inbound' ? 'arrowDown' : call.direction === 'outbound' ? 'arrowUp' : 'branch'}
                            size={13}
                          />
                          <span className="tiny muted">{call.direction}</span>
                        </span>
                      </td>
                      <td className="num tiny nowrap">{call.from || '—'}</td>
                      <td className="num tiny nowrap">
                        {call.to || '—'}
                        {call.agent ? (
                          // Wrapped inside the column rather than widening it: the
                          // table already uses the width it has at 1440px.
                          <div
                            className="tiny dim"
                            style={{ whiteSpace: 'normal', maxWidth: 140 }}
                            title={`${call.agent.label} answers this number`}
                          >
                            {call.agent.label} · {call.agent.name}
                          </div>
                        ) : null}
                      </td>
                      <td className="tiny mono">{call.extension || '—'}</td>
                      <td className="tiny dim">{call.trunk || '—'}</td>
                      <td className="tiny dim nowrap" title={call.startedAt}>
                        {clockTime(call.startedAt)} · {relativeTime(call.startedAt)}
                      </td>
                      <td className="align-right tiny mono">{duration(call.billsec || call.duration)}</td>
                      <td onClick={(event) => event.stopPropagation()}>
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
                    {openId === call.id ? (
                      <tr>
                        <td colSpan={9} style={{ padding: 0, background: 'rgba(255, 255, 255, 0.02)' }}>
                          <CallLegs detail={details[call.id]} agent={call.agent} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty icon={recordedOnly ? 'mic' : 'calls'} title={error ? error : recordedOnly ? 'No recordings yet' : 'No calls recorded'}>
            {recordedOnly
              ? 'A call appears here with its audio when it was recorded. A line records only when its voice agent asks for recording; SCIF lines never record.'
              : 'The platform writes a row per leg from AMI events. Place a test call, or run the seed for demo data.'}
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
