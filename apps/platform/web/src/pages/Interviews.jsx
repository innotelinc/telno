import { useEffect, useMemo, useState } from 'react';
import { api, prettyNumber, relativeTime } from '../api.js';
import { navigate } from '../router.jsx';
import InterviewReplay from '../InterviewReplay.jsx';
import VoiceSection from '../VoiceSection.jsx';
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
  Textarea,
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
  const [showArchived, setShowArchived] = useState(false);
  const [selected, setSelected] = useState(null);
  const [checked, setChecked] = useState([]);
  const [emailOpen, setEmailOpen] = useState(false);
  const [emailTo, setEmailTo] = useState('');
  const [emailNote, setEmailNote] = useState('');
  const [emailing, setEmailing] = useState(false);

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
      if (!showArchived && item.archived && !showDeleted) return false;
      if (track && item.track !== track) return false;
      if (verdict && item.verdict !== verdict) return false;
      if (!needle) return true;
      return `${item.prospect} ${item.phone} ${item.summary} ${item.trackLabel} ${item.callerLocation} ${item.callerCity} ${item.confirmedStateName}`
        .toLowerCase()
        .includes(needle);
    });
  }, [items, query, track, verdict, showDeleted, showArchived]);

  const toggleChecked = (id) =>
    setChecked((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));

  const deleteChecked = async () => {
    if (!checked.length) return;
    if (
      !window.confirm(
        `Permanently delete ${checked.length} interview report${checked.length === 1 ? '' : 's'}? ` +
          'This removes the report and cannot be undone.'
      )
    ) {
      return;
    }
    setBusy('bulk');
    try {
      const result = await api.post('/interviews/bulk-delete', { ids: checked });
      setChecked([]);
      setSelected(null);
      await load();
      toast.success(`${result.deleted} report${result.deleted === 1 ? '' : 's'} deleted permanently`);
    } catch (err) {
      toast.error('Could not delete the selected reports', err.message);
    } finally {
      setBusy('');
    }
  };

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

  /**
   * Grade the newest runs now. The page was empty after a real call because
   * nothing graded until an external workflow posted; this is the button that
   * makes the platform do it itself, and it says why when it cannot.
   */
  const gradeNow = async () => {
    setBusy('grade');
    try {
      const data = await api.post('/interviews/grade', {});
      if (!data.ok) {
        const reason =
          data.error === 'ai_not_configured'
            ? 'No language model key is configured (Settings → Vault → LLM_API_KEY).'
            : data.error === 'dograh_not_configured'
              ? 'Dograh is not configured in Interview agents → Dograh setup.'
              : data.error || 'Grading is not available.';
        toast.error('Cannot grade yet', reason);
        return;
      }
      await load();
      toast.success(
        data.graded ? `${data.graded} report${data.graded === 1 ? '' : 's'} graded` : 'Nothing new to grade',
        data.graded
          ? `Read ${data.graded} transcript${data.graded === 1 ? '' : 's'} from the switch.`
          : data.refused
            ? `${data.refused} call${data.refused === 1 ? '' : 's'} ended at the recording notice — no interview to grade.`
            : data.skipped
              ? `${data.skipped} run(s) had no transcript to grade yet.`
              : 'Every run already has a report.'
      );
      if (data.errors?.length) toast.error('Some runs could not be graded', data.errors.slice(0, 2).join(' · '));
    } catch (err) {
      toast.error('Could not grade the interviews', err.message);
    } finally {
      setBusy('');
    }
  };

  /** The same PDF the Print button opens, sent through the platform's mail. */
  const emailReport = async (report) => {
    const to = emailTo.trim();
    if (!to) {
      toast.error('Add a recipient', 'Enter the address the report should go to.');
      return;
    }
    setEmailing(true);
    try {
      const result = await api.post(`/interviews/${report.id}/email`, { to, note: emailNote });
      if (!result.sent) {
        toast.error(
          'The report was not emailed',
          result.error === 'email_not_configured'
            ? 'Email delivery is not configured. Add a provider key in Settings → Email delivery.'
            : result.error || 'The mail provider refused the message.',
        );
        return;
      }
      toast.success('Report emailed', `${report.prospect || 'Interview report'} → ${result.to} via ${result.provider}.`);
      setEmailOpen(false);
      setEmailNote('');
    } catch (err) {
      toast.error('Could not email the report', err.message);
    } finally {
      setEmailing(false);
    }
  };

  const archive = async (report, archived) => {
    setBusy(`a${report.id}`);
    try {
      const data = await api.post(`/interviews/${report.id}/archive`, { archived });
      setItems((list) => list.map((item) => (item.id === report.id ? data.report : item)));
      setSelected(data.report);
      load();
      toast.success(archived ? 'Report archived' : 'Report restored');
    } catch (err) {
      toast.error('Could not archive the report', err.message);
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
          <>
            <Button variant="ghost" icon="mic" onClick={() => navigate('/interviews/agents')}>
              Interview agents
            </Button>
            <Button icon="refresh" onClick={load} loading={loading}>
              Refresh
            </Button>
            <Button
              variant="primary"
              icon="check"
              loading={busy === 'grade'}
              disabled={summary?.grading && !summary.grading.configured}
              onClick={gradeNow}
            >
              Grade now
            </Button>
          </>
        }
      />

      <VoiceSection active="/interviews" />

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
              <strong style={{ fontSize: '0.8125rem' }}>External ingest key is not set</strong>
              <p className="tiny dim" style={{ margin: '2px 0 0' }}>
                Reports are graded here from each call's transcript. If another system should be
                able to post one, set <code>INTERVIEW_INGEST_KEY</code> on the container and send it
                to <code>POST /api/public/interviews/reports</code> in{' '}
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
          variant={showArchived ? 'primary' : 'ghost'}
          icon={showArchived ? 'check' : 'inbox'}
          onClick={() => setShowArchived((value) => !value)}
        >
          {showArchived ? `Hiding nothing (${summary?.archived ?? 0} archived)` : `Show archived (${summary?.archived ?? 0})`}
        </Button>
        <Button
          variant={showDeleted ? 'primary' : 'ghost'}
          icon={showDeleted ? 'check' : 'inbox'}
          onClick={() => setShowDeleted((value) => !value)}
        >
          {showDeleted ? `Hiding nothing (${summary?.deleted ?? 0} deleted)` : `Show deleted (${summary?.deleted ?? 0})`}
        </Button>
      </div>

      {visible.length ? (
        <div className="row wrap" style={{ gap: 8, marginBottom: 10 }}>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setChecked(checked.length === visible.length ? [] : visible.map((report) => report.id))}
          >
            {checked.length === visible.length ? 'Clear selection' : 'Select all'}
          </Button>
          <span className="tiny dim">{checked.length} selected</span>
          <div className="spacer" />
          <Button
            size="sm"
            variant="danger"
            icon="trash"
            disabled={!checked.length}
            loading={busy === 'bulk'}
            onClick={deleteChecked}
          >
            Delete permanently
          </Button>
        </div>
      ) : null}

      {loading ? (
        <Card><Loading rows={4} /></Card>
      ) : visible.length ? (
        <>
          <p className="tiny dim" style={{ margin: '0 0 8px' }}>
            {visible.length} report{visible.length === 1 ? '' : 's'} · newest grading first
          </p>
          <div className="grid two">
            {visible.map((report) => (
              <Card
                key={report.id}
                subtitle={report.trackLabel}
                actions={
                  <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                    <Score score={report.score} />
                    <input
                      type="checkbox"
                      aria-label={`Select ${report.prospect || 'report'}`}
                      checked={checked.includes(report.id)}
                      onChange={() => toggleChecked(report.id)}
                    />
                  </div>
                }
              >
                <div className="stack" style={{ gap: 8, opacity: report.deleted ? 0.55 : 1 }}>
                  <div className="row wrap" style={{ gap: 8 }}>
                    <strong>{report.prospect || 'Unnamed prospect'}</strong>
                    <Verdict verdict={report.verdict} />
                    {report.recordingUrl ? <Badge tone="info">Recorded</Badge> : null}
                    {report.override ? <Badge tone="warning">Override</Badge> : null}
                    {report.deleted ? <Badge tone="neutral">Deleted</Badge> : null}
                    {report.archived && !report.deleted ? <Badge tone="neutral">Archived</Badge> : null}
                  </div>
                  <span className="tiny dim">
                    {report.phone ? prettyNumber(report.phone) : 'No caller ID'}
                    {report.runId ? ` · run ${report.runId}` : ''}
                    {report.callerCity && report.confirmedState
                      ? ` · ${report.callerCity}, ${report.confirmedState}`
                      : report.confirmedState
                        ? ` · ${report.confirmedStateName || report.confirmedState} (${report.confirmedState})`
                        : report.callerLocation
                          ? ` · ${report.callerCity || 'Location'} — state not confirmed`
                          : ''}
                  </span>
                  {report.summary ? (
                    <p
                      className="tiny muted"
                      style={{
                        margin: 0,
                        display: '-webkit-box',
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                      }}
                    >
                      {report.summary}
                    </p>
                  ) : null}
                  <div className="row wrap" style={{ gap: 8, justifyContent: 'space-between' }}>
                    <span className="tiny dim">{relativeTime(report.gradedAt)}</span>
                    <Button size="sm" variant="ghost" icon="chevron" onClick={() => setSelected(report)}>
                      Open report
                    </Button>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        </>
      ) : (
        <Card>
          <Empty icon="mic" title={items.length ? 'No match' : 'No interview reports yet'}>
            {items.length
              ? 'Clear the filters to see the other reports.'
              : summary?.grading && !summary.grading.configured
                ? 'Grading needs a language model key and a Dograh connection. Configure both, then press Grade now.'
                : 'Press Grade now to read the newest calls from the switch. A call that ended early is graded too, as long as there is a transcript.'}
          </Empty>
        </Card>
      )}

      {selected ? (
        <Modal
          title={selected.prospect || 'Unnamed prospect'}
          subtitle={`${selected.trackLabel} · ${relativeTime(selected.gradedAt)}${selected.phone ? ` · ${prettyNumber(selected.phone)}` : ''}`}
          onClose={() => {
            setSelected(null);
            setEmailOpen(false);
            setEmailNote('');
          }}
          wide
          fill
          footer={
            <>
              <Button variant="ghost" onClick={() => setSelected(null)}>Close</Button>
              <Button
                variant="secondary"
                icon="printer"
                onClick={() => window.open(`/api/interviews/${encodeURIComponent(selected.id)}/report.pdf`, '_blank', 'noopener')}
              >
                Print
              </Button>
              <Button variant="secondary" icon="mail" onClick={() => setEmailOpen((value) => !value)}>
                Email PDF
              </Button>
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
                <>
                  <Button
                    variant="ghost"
                    icon={selected.archived ? 'refresh' : 'inbox'}
                    loading={busy === `a${selected.id}`}
                    onClick={() => archive(selected, !selected.archived)}
                  >
                    {selected.archived ? 'Restore from archive' : 'Archive'}
                  </Button>
                  <Button
                    variant="danger"
                    icon="trash"
                    loading={busy === selected.id}
                    onClick={() => remove(selected)}
                  >
                    Delete
                  </Button>
                </>
              )}
            </>
          }
        >
          <div className="interview-report">
            <div className="ir-main">
            {emailOpen ? (
              <div className="panel" style={{ padding: 14 }}>
                <p className="tiny dim" style={{ margin: '0 0 8px', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                  Email the report PDF
                </p>
                <div className="stack" style={{ gap: 10 }}>
                  <Input
                    label="Send to"
                    type="email"
                    placeholder="hiring@example.com"
                    value={emailTo}
                    onChange={(event) => setEmailTo(event.target.value)}
                    autoComplete="email"
                  />
                  <Textarea
                    label="Message (optional)"
                    rows={3}
                    placeholder="Anything the reader should know before opening the report."
                    value={emailNote}
                    onChange={(event) => setEmailNote(event.target.value)}
                  />
                  <div className="row" style={{ gap: 8 }}>
                    <Button variant="primary" icon="mail" loading={emailing} onClick={() => emailReport(selected)}>
                      Send PDF
                    </Button>
                    <Button variant="ghost" onClick={() => setEmailOpen(false)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              </div>
            ) : null}

            <div className="row wrap" style={{ gap: 10, alignItems: 'center' }}>
              <Verdict verdict={selected.verdict} />
              <Score score={selected.score} />
              {selected.runId ? <span className="tiny mono dim">run {selected.runId}</span> : null}
            </div>

            {selected.callerState ? (
              <p className="tiny dim" style={{ margin: 0 }}>
                Area code suggests {selected.callerStateName} ·{' '}
                {selected.callerStateConsent === 'all' ? 'all-party consent' : 'one-party consent'}
                {selected.recording?.state && selected.recording.state !== selected.callerState
                  ? ' — the notice named a different state; confirm where the caller was.'
                  : ''}
              </p>
            ) : null}

            {selected.callerLocation ? (
              <p className="tiny dim" style={{ margin: 0 }}>
                Caller confirmed {selected.callerLocation}
                {selected.confirmedState
                  ? ` · ${selected.confirmedStateName || selected.confirmedState} (${
                      selected.confirmedStateConsent === 'all' ? 'all-party' : 'one-party'
                    } consent)`
                  : ' · no state named in their answer'}
                {selected.confirmedState && selected.recording?.state && selected.recording.state !== selected.confirmedState
                  ? ' — the notice named a different state; check what was played.'
                  : ''}
              </p>
            ) : null}

            {selected.summary ? <p className="muted" style={{ margin: 0 }}>{selected.summary}</p> : null}

            {selected.recordingUrl ? (
              <div className="ir-replay">
                <h3 className="tiny dim" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 6px' }}>
                  Replay
                </h3>
                <InterviewReplay key={selected.id} report={selected} />
                <p className="tiny dim" style={{ margin: '8px 0 0' }}>
                  {selected.recording?.consent === 'all'
                    ? `Recorded after the all-party notice${
                        selected.recording.stateName ? ` required in ${selected.recording.stateName}` : ''
                      }.`
                    : `Recorded with a notice the caller could object to${
                        selected.recording?.stateName ? ` (${selected.recording.stateName})` : ''
                      }.`}
                </p>
                {selected.override ? (
                  <p className="tiny" style={{ margin: '8px 0 0', color: 'var(--warning, #b54708)' }}>
                    Recorded under the {selected.override.scope === 'agent' ? 'agent’s' : 'platform-wide'} recording
                    override
                    {selected.override.actor ? ` set by ${selected.override.actor}` : ''}
                    {selected.override.at ? ` on ${new Date(selected.override.at).toLocaleString('en-US')}` : ''}.
                    The caller was told the call was still being recorded.
                  </p>
                ) : null}
                {selected.disclaimer ? (
                  <blockquote
                    className="tiny"
                    style={{
                      margin: '8px 0 0',
                      padding: '8px 10px',
                      borderLeft: '2px solid var(--border-strong, var(--border))',
                      background: 'var(--surface-2, rgba(0,0,0,0.04))',
                      borderRadius: 6,
                      color: 'var(--muted)',
                    }}
                  >
                    <span className="tiny dim" style={{ display: 'block', marginBottom: 2 }}>
                      Notice played
                    </span>
                    “{selected.disclaimer}”
                  </blockquote>
                ) : null}
              </div>
            ) : null}

            </div>
            <div className="ir-side">
            {selected.dimensions.length ? (
              <div>
                <h3 className="tiny dim" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 6px' }}>
                  Dimensions
                </h3>
                <div className="stack" style={{ gap: 6 }}>
                  {selected.dimensions.map((dim) => (
                    <div key={dim.name} className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
                      <span style={{ flex: 1, fontSize: '0.8125rem' }}>
                        <span style={{ textTransform: 'capitalize' }}>{dim.name.replace(/_/g, ' ')}</span>
                        {dim.evidence ? (
                          // The quote is the evidence, not a label: title-casing it
                          // rewrote what the candidate actually said.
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

            {selected.transcript && !selected.recordingUrl ? (
              <div>
                <h3 className="tiny dim" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 6px' }}>
                  Transcript
                </h3>
                <pre
                  className="tiny mono"
                  style={{
                    margin: 0,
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
          </div>
        </Modal>
      ) : null}
    </>
  );
}
