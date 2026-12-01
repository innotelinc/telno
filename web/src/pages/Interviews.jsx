import { useEffect, useMemo, useState } from 'react';
import { api, prettyNumber, relativeTime } from '../api.js';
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
  useToast,
} from '../ui.jsx';

const VERDICT = {
  strong_hire: { label: 'Strong hire', tone: 'success' },
  hire: { label: 'Hire', tone: 'info' },
  maybe: { label: 'Maybe', tone: 'warning' },
  no_hire: { label: 'No hire', tone: 'danger' },
  unknown: { label: 'Ungraded', tone: 'neutral' },
};

const scoreTone = (score) => {
  if (!Number.isFinite(score)) return undefined;
  if (score >= 85) return 'var(--success)';
  if (score >= 70) return 'var(--warning)';
  return 'var(--danger)';
};

const Verdict = ({ verdict }) => {
  const meta = VERDICT[verdict] || VERDICT.unknown;
  return <Badge tone={meta.tone} dot={verdict !== 'unknown'}>{meta.label}</Badge>;
};

const Score = ({ score }) => (
  <span className="mono" style={{ fontWeight: 600, color: scoreTone(score) }}>
    {Number.isFinite(score) ? `${score}/100` : '—'}
  </span>
);

export default function Interviews() {
  const toast = useToast();
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState(null);
  const [ingestConfigured, setIngestConfigured] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [query, setQuery] = useState('');
  const [track, setTrack] = useState('');
  const [verdict, setVerdict] = useState('');
  const [showDeleted, setShowDeleted] = useState(false);
  const [selected, setSelected] = useState(null);

  const load = async () => {
    try {
      const data = await api.get('/interviews');
      setItems(data.items);
      setSummary(data.summary);
      setIngestConfigured(data.ingestConfigured);
    } catch (err) {
      toast.error('Could not load interview reports', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tracks = useMemo(
    () => [...new Set(items.filter((item) => !item.deleted).map((item) => item.track))].sort(),
    [items]
  );

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items.filter((item) => {
      if (!showDeleted && item.deleted) return false;
      if (track && item.track !== track) return false;
      if (verdict && item.verdict !== verdict) return false;
      if (!needle) return true;
      return `${item.prospect} ${item.phone} ${item.summary} ${item.trackLabel}`.toLowerCase().includes(needle);
    });
  }, [items, query, track, verdict, showDeleted]);

  const remove = async (report) => {
    setBusy(report.id);
    try {
      await api.del(`/interviews/${report.id}`);
      setItems((list) => list.map((item) => (item.id === report.id ? { ...item, deleted: true } : item)));
      setSelected(null);
      load();
      toast.success('Report deleted', 'Kept for review — restore it from “Show deleted”.');
    } catch (err) {
      toast.error('Could not delete the report', err.message);
    } finally {
      setBusy('');
    }
  };

  const restore = async (report) => {
    setBusy(report.id);
    try {
      const data = await api.post(`/interviews/${report.id}/restore`, {});
      setItems((list) => list.map((item) => (item.id === report.id ? data.report : item)));
      setSelected(data.report);
      load();
      toast.success('Report restored');
    } catch (err) {
      toast.error('Could not restore the report', err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <PageHeader
        title="Interviews"
        subtitle="Graded mock interviews — score, verdict, evidence and transcript in one record"
        actions={
          <Button icon="refresh" onClick={load} loading={loading}>
            Refresh
          </Button>
        }
      />

      <div className="grid stats">
        <Stat label="Reports" value={summary?.total ?? '—'} foot="Graded calls, current" />
        <Stat
          label="Hire-ready"
          value={summary?.hireReady ?? '—'}
          foot="Hire or strong hire"
          tone={summary?.hireReady ? 'var(--success)' : undefined}
        />
        <Stat label="Median score" value={summary?.median ?? '—'} foot="Out of 100" />
        <Stat
          label="Last graded"
          value={summary?.lastGradedAt ? relativeTime(summary.lastGradedAt) : '—'}
          foot={`${summary?.tracks ?? 0} track${summary?.tracks === 1 ? '' : 's'}`}
        />
      </div>

      {!ingestConfigured ? (
        <Card>
          <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
            <Icon name="alert" size={16} style={{ marginTop: 2, color: 'var(--warning)' }} />
            <div>
              <strong style={{ fontSize: '0.8125rem' }}>Ingest key is not set</strong>
              <p className="tiny dim" style={{ margin: '2px 0 0' }}>
                Set <code>INTERVIEW_INGEST_KEY</code> on the container and point the n8n Interview
                Grader at <code>POST /api/public/interviews/reports</code> with that key in{' '}
                <code>x-interview-key</code>. Until then reports can only be posted by a signed-in
                operator.
              </p>
            </div>
          </div>
        </Card>
      ) : null}

      <div className="row wrap" style={{ gap: 10 }}>
        <div style={{ position: 'relative', flex: '1 1 240px', minWidth: 200 }}>
          <Icon
            name="search"
            size={14}
            style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', opacity: 0.5 }}
          />
          <input
            className="input"
            style={{ paddingLeft: 32 }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search prospect, number or summary"
            aria-label="Search interview reports"
          />
        </div>
        <Select label="" aria-label="Track" value={track} onChange={(e) => setTrack(e.target.value)} style={{ minWidth: 160 }}>
          <option value="">All tracks</option>
          {tracks.map((value) => (
            <option key={value} value={value}>
              {items.find((item) => item.track === value)?.trackLabel || value}
            </option>
          ))}
        </Select>
        <Select label="" aria-label="Verdict" value={verdict} onChange={(e) => setVerdict(e.target.value)} style={{ minWidth: 150 }}>
          <option value="">Every verdict</option>
          {Object.entries(VERDICT).map(([value, meta]) => (
            <option key={value} value={value}>{meta.label}</option>
          ))}
        </Select>
        <Button
          variant={showDeleted ? 'primary' : 'ghost'}
          icon={showDeleted ? 'check' : 'inbox'}
          onClick={() => setShowDeleted((value) => !value)}
        >
          {showDeleted ? `Hiding nothing (${summary?.deleted ?? 0} deleted)` : `Show deleted (${summary?.deleted ?? 0})`}
        </Button>
      </div>

      {loading ? (
        <Card><Loading rows={4} /></Card>
      ) : visible.length ? (
        <Card title={`${visible.length} report${visible.length === 1 ? '' : 's'}`} subtitle="Newest grading first">
          <div className="stack">
            {visible.map((report) => (
              <div
                key={report.id}
                className="panel"
                style={{ padding: 14, opacity: report.deleted ? 0.55 : 1, cursor: 'pointer' }}
                onClick={() => setSelected(report)}
              >
                <div className="row wrap" style={{ gap: 10, justifyContent: 'space-between' }}>
                  <div className="stack" style={{ gap: 3, minWidth: 0 }}>
                    <div className="row wrap" style={{ gap: 8 }}>
                      <strong>{report.prospect || 'Unnamed prospect'}</strong>
                      <Verdict verdict={report.verdict} />
                      {report.deleted ? <Badge tone="neutral">Deleted</Badge> : null}
                    </div>
                    <span className="tiny dim">
                      {report.trackLabel}
                      {report.phone ? ` · ${prettyNumber(report.phone)}` : ''}
                      {report.runId ? ` · run ${report.runId}` : ''}
                    </span>
                  </div>
                  <div className="row" style={{ gap: 12 }}>
                    <Score score={report.score} />
                    <span className="tiny dim">{relativeTime(report.gradedAt)}</span>
                    <Button size="sm" variant="ghost" icon="chevron">Open</Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Card>
      ) : (
        <Card>
          <Empty icon="mic" title={items.length ? 'No match' : 'No interview reports yet'}>
            {items.length
              ? 'Clear the filters to see the other reports.'
              : 'The Interview Grader posts one report per graded call. Point it at POST /api/public/interviews/reports and the first call appears here.'}
          </Empty>
        </Card>
      )}

      {selected ? (
        <Modal
          title={selected.prospect || 'Unnamed prospect'}
          subtitle={`${selected.trackLabel} · ${relativeTime(selected.gradedAt)}${selected.phone ? ` · ${prettyNumber(selected.phone)}` : ''}`}
          onClose={() => setSelected(null)}
          wide
          footer={
            <>
              <Button variant="ghost" onClick={() => setSelected(null)}>Close</Button>
              {selected.deleted ? (
                <Button
                  variant="primary"
                  icon="refresh"
                  loading={busy === selected.id}
                  onClick={() => restore(selected)}
                >
                  Restore
                </Button>
              ) : (
                <Button
                  variant="danger"
                  icon="trash"
                  loading={busy === selected.id}
                  onClick={() => remove(selected)}
                >
                  Delete
                </Button>
              )}
            </>
          }
        >
          <div className="stack" style={{ gap: 16 }}>
            <div className="row wrap" style={{ gap: 10, alignItems: 'center' }}>
              <Verdict verdict={selected.verdict} />
              <Score score={selected.score} />
              {selected.runId ? <span className="tiny mono dim">run {selected.runId}</span> : null}
            </div>

            {selected.summary ? <p className="muted" style={{ margin: 0 }}>{selected.summary}</p> : null}

            {selected.dimensions.length ? (
              <div>
                <h3 className="tiny dim" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 6px' }}>
                  Dimensions
                </h3>
                <div className="stack" style={{ gap: 6 }}>
                  {selected.dimensions.map((dim) => (
                    <div key={dim.name} className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
                      <span style={{ flex: 1, fontSize: '0.8125rem', textTransform: 'capitalize' }}>
                        {dim.name.replace(/_/g, ' ')}
                        {dim.evidence ? (
                          <span className="tiny dim" style={{ display: 'block' }}>“{dim.evidence}”</span>
                        ) : null}
                      </span>
                      <span className="mono tiny" style={{ minWidth: 28, textAlign: 'right' }}>
                        {dim.score ?? '—'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="grid two">
              <div>
                <h3 className="tiny dim" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 6px' }}>
                  Strengths
                </h3>
                {selected.strengths.length ? (
                  <ul className="tiny" style={{ margin: 0, paddingLeft: 18 }}>
                    {selected.strengths.map((line, index) => <li key={index}>{line}</li>)}
                  </ul>
                ) : (
                  <p className="tiny dim" style={{ margin: 0 }}>None recorded.</p>
                )}
              </div>
              <div>
                <h3 className="tiny dim" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 6px' }}>
                  Improvements
                </h3>
                {selected.improvements.length ? (
                  <ul className="tiny" style={{ margin: 0, paddingLeft: 18 }}>
                    {selected.improvements.map((line, index) => <li key={index}>{line}</li>)}
                  </ul>
                ) : (
                  <p className="tiny dim" style={{ margin: 0 }}>None recorded.</p>
                )}
              </div>
            </div>

            {selected.transcript ? (
              <div>
                <h3 className="tiny dim" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 6px' }}>
                  Transcript
                </h3>
                <pre
                  className="tiny mono"
                  style={{
                    margin: 0,
                    maxHeight: 320,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    background: 'var(--surface-2, rgba(0,0,0,0.04))',
                    padding: 12,
                    borderRadius: 8,
                  }}
                >
                  {selected.transcript}
                </pre>
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
