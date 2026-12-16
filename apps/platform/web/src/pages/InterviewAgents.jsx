import { useEffect, useState } from 'react';
import { api, apiUrl, relativeTime } from '../api.js';
import VoiceSection from '../VoiceSection.jsx';
import {
  Badge,
  Button,
  Card,
  Empty,
  Input,
  Loading,
  Modal,
  PageHeader,
  Select,
  Stat,
  Textarea,
  useToast,
} from '../ui.jsx';

/**
 * Interview agents.
 *
 * An interview is only as good as its brief, so that is the first field and the
 * biggest one: what the role is, what the conversation should cover, and what
 * the candidate should walk away having practised. Dograh receives that text as
 * the agent's prompt — the platform does not paraphrase it.
 *
 * Saving is local. Pressing Sync writes the workflow to Dograh and attaches the
 * DID; pressing Test proves the three things a call needs without dialling
 * anybody. Activation refuses until both have happened, because an agent whose
 * number routes nowhere is worse than a draft.
 */

const DIFFICULTY = [
  { value: 'junior', label: 'Junior' },
  { value: 'mid', label: 'Mid-level' },
  { value: 'senior', label: 'Senior' },
];

const TRACKS = [
  { value: 'it', label: 'IT Help Desk' },
  { value: 'devops', label: 'DevOps' },
  { value: 'sql', label: 'SQL' },
  { value: 'full_stack_developer', label: 'Full Stack' },
  { value: 'general', label: 'General' },
];

const BLANK = {
  name: '',
  role: '',
  track: 'general',
  difficulty: 'mid',
  durationMin: 30,
  number: '',
  greeting: '',
  voice: 'aria',
  language: 'en-US',
  brief: '',
  focusAreas: '',
  status: 'draft',
  recordCalls: false,
  consentState: '',
  disclaimer: '',
  declineAction: 'end',
};

/**
 * A run that errored is not a short conversation: Dograh marks it completed and
 * keeps the reason, so the tone comes from the status it recorded rather than
 * from `completed` alone.
 */
const callTone = (call) => {
  const status = String(call.status || '').toLowerCase();
  if (call.error || status === 'error' || status === 'failed') return 'danger';
  if (status === 'completed' || status === 'success' || call.completed) return 'success';
  return 'warning';
};

const DOGRAH_TONE = { synced: 'success', error: 'danger', not_synced: 'neutral' };
const DOGRAH_LABEL = { synced: 'Synced', error: 'Sync failed', not_synced: 'Not synced' };
const STATUS_TONE = { active: 'success', paused: 'warning', draft: 'neutral' };

export default function InterviewAgents() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(BLANK);
  const [setup, setSetup] = useState({
    url: '',
    apiKey: '',
    stasisApp: '',
    telephonyConfigId: '',
    ariSecret: '',
  });
  const [probe, setProbe] = useState(null);
  const [testResult, setTestResult] = useState(null);
  const [callsView, setCallsView] = useState(null);
  // Bulk selection is by id, not by row object, so a reload cannot leave a
  // stale card selected.
  const [selected, setSelected] = useState([]);
  const [genOpen, setGenOpen] = useState(false);
  const [genBusy, setGenBusy] = useState(false);
  const [genForm, setGenForm] = useState({ type: 'screening', role: '', seniority: 'mid', company: '' });

  const load = async ({ withProbe = false } = {}) => {
    try {
      const result = await api.get('/interviews/agents');
      setData(result);
      setSetup({
        url: result.setup.url || '',
        apiKey: '',
        stasisApp: result.setup.stasisApp || '',
        telephonyConfigId: result.setup.telephonyConfigId ? String(result.setup.telephonyConfigId) : '',
        ariSecret: '',
      });
      if (withProbe) {
        const health = await api.get('/interviews/dograh?probe=1');
        setProbe(health.probe);
      }
    } catch (err) {
      toast.error('Could not load interview agents', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openEditor = (agent) => {
    setEditing(agent || 'new');
    setForm(
      agent
        ? {
            name: agent.name,
            role: agent.role,
            track: agent.track,
            difficulty: agent.difficulty,
            durationMin: agent.durationMin,
            number: agent.numberId || '',
            greeting: agent.greeting,
            voice: agent.voice,
            language: agent.language,
            brief: agent.brief,
            focusAreas: (agent.focusAreas || []).join(', '),
            status: agent.status,
            recordCalls: !!agent.recording?.enabled,
            consentState: agent.recording?.state || '',
            disclaimer: agent.recording?.disclaimerIsCustom ? agent.recording.disclaimer : '',
            declineAction: agent.recording?.declineAction || 'end',
          }
        : { ...BLANK, number: data?.numbers?.[0]?.id || '' }
    );
  };

  const save = async () => {
    setBusy('save');
    try {
      const payload = {
        ...form,
        durationMin: Number(form.durationMin) || 30,
        number: form.number,
        focusAreas: form.focusAreas,
      };
      if (editing === 'new') {
        const result = await api.post('/interviews/agents', payload);
        toast.success('Interview agent created', `${result.agent.name} is a draft until it is synced and activated.`);
      } else {
        const result = await api.patch(`/interviews/agents/${editing.id}`, payload);
        toast.success('Interview agent saved', result.agent.name);
      }
      setEditing(null);
      setForm(BLANK);
      load();
    } catch (err) {
      toast.error('Could not save the agent', err.message);
    } finally {
      setBusy('');
    }
  };

  const saveSetup = async () => {
    setBusy('setup');
    try {
      const result = await api.put('/interviews/dograh', {
        url: setup.url,
        apiKey: setup.apiKey || undefined,
        ariSecret: setup.ariSecret || undefined,
        stasisApp: setup.stasisApp,
        telephonyConfigId: setup.telephonyConfigId ? Number(setup.telephonyConfigId) : 0,
      });
      setProbe(result.probe);
      setSetup((current) => ({ ...current, apiKey: '', ariSecret: '' }));
      toast.success(
        result.probe?.ok ? 'Dograh connected' : 'Setup saved',
        result.probe?.ok ? `${result.probe.latencyMs} ms` : result.probe?.error || 'Save accepted; the connection was not proved'
      );
      load();
    } catch (err) {
      toast.error('Could not save the Dograh setup', err.message);
    } finally {
      setBusy('');
    }
  };

  const testDograh = async () => {
    setBusy('probe');
    try {
      const result = await api.post('/interviews/dograh/test', {});
      setProbe(result.probe);
      if (result.probe?.ok) toast.success('Dograh answered', `${result.probe.latencyMs} ms`);
      else toast.error('Dograh did not answer', result.probe?.error || 'No response');
    } catch (err) {
      toast.error('Could not test Dograh', err.message);
    } finally {
      setBusy('');
    }
  };

  const sync = async (agent) => {
    setBusy(`sync:${agent.id}`);
    try {
      const result = await api.post(`/interviews/agents/${agent.id}/sync`, {});
      toast.success(
        'Synced to Dograh',
        `Workflow ${result.sync.workflowId}${result.sync.stasisApp ? ` → Stasis(${result.sync.stasisApp})` : ''}`
      );
      load();
    } catch (err) {
      toast.error('Sync failed', err.message);
      load();
    } finally {
      setBusy('');
    }
  };

  const syncAllAgents = async () => {
    setBusy('sync-all');
    try {
      const result = await api.post('/interviews/agents/sync-all', {});
      await load();
      toast.success(
        result.synced?.length
          ? `Synced ${result.synced.length} interview agent${result.synced.length === 1 ? '' : 's'} to Dograh`
          : 'Interview agents checked',
        result.errors?.length
          ? `Not synced: ${result.errors.slice(0, 2).join(' · ')}`
          : result.skipped?.length
            ? `${result.skipped.length} agent(s) have no number yet`
            : 'Voices and workflows are in step.'
      );
    } catch (err) {
      toast.error('Could not sync the interview agents', err.message);
    } finally {
      setBusy('');
    }
  };

  const test = async (agent) => {
    setBusy(`test:${agent.id}`);
    try {
      const result = await api.post(`/interviews/agents/${agent.id}/test`, {});
      setTestResult({ name: agent.name, ...result });
    } catch (err) {
      toast.error('Could not test the agent', err.message);
    } finally {
      setBusy('');
    }
  };

  const callAgent = async (agent) => {
    setBusy(`call:${agent.id}`);
    try {
      const result = await api.post(`/interviews/agents/${agent.id}/call`, {});
      setTestResult({
        name: agent.name,
        kind: 'call',
        ...result,
      });
      if (result.answered) {
        toast.success(
          'Dograh answered the test call',
          `Workflow run ${result.run?.id} after ${result.waitedMs} ms`
        );
      } else {
        toast.error('Test call did not connect', result.error || 'See the check list');
      }
    } catch (err) {
      toast.error('Test call failed', err.message);
    } finally {
      setBusy('');
    }
  };

  const openCalls = async (agent) => {
    setCallsView({ agent, loading: true, calls: [], error: '' });
    try {
      const result = await api.get(`/interviews/agents/${agent.id}/calls`);
      setCallsView({ agent, loading: false, calls: result.calls || [], error: '' });
    } catch (err) {
      setCallsView({ agent, loading: false, calls: [], error: err.message });
    }
  };

  const setStatus = async (agent, status) => {
    setBusy(`status:${agent.id}`);
    try {
      const result = await api.patch(`/interviews/agents/${agent.id}`, { status });
      toast.success(
        `${agent.name} is ${status}`,
        status === 'active' ? `Calls to ${agent.endpoint || 'its number'} now reach the interviewer.` : 'Its number stops reaching Dograh.'
      );
      load();
      return result;
    } catch (err) {
      toast.error('Could not change the status', err.message);
    } finally {
      setBusy('');
    }
  };

  const toggleSelected = (id) =>
    setSelected((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));

  const removeSelected = async () => {
    if (!selected.length) return;
    if (
      !window.confirm(
        `Permanently delete ${selected.length} interview agent${selected.length === 1 ? '' : 's'}? ` +
          'This removes the platform row, releases its number and archives its Dograh workflow.'
      )
    ) {
      return;
    }
    setBusy('bulk');
    try {
      const result = await api.post('/interviews/agents/bulk-delete', { ids: selected });
      setSelected([]);
      await load();
      toast.success(
        `${result.deleted} interview agent${result.deleted === 1 ? '' : 's'} deleted`,
        result.workflowsArchived
          ? `${result.workflowsArchived} Dograh workflow(s) archived.`
          : 'Their platform rows are gone.'
      );
      if (result.workflowErrors?.length) {
        toast.error('Some workflows could not be archived', result.workflowErrors.slice(0, 2).join(' · '));
      }
    } catch (err) {
      toast.error('Could not delete the selected agents', err.message);
    } finally {
      setBusy('');
    }
  };

  const generate = async () => {
    setGenBusy(true);
    try {
      const data = await api.post('/interviews/agents/generate', genForm);
      setGenOpen(false);
      setGenForm({ type: 'screening', role: '', seniority: 'mid', company: '' });
      await load();
      toast.success('Draft generated', `${data.agent.name} is ready to review, attach a number and sync.`);
    } catch (err) {
      toast.error('Could not generate the agent', err.message);
    } finally {
      setGenBusy(false);
    }
  };

  const remove = async (agent) => {
    if (
      !window.confirm(
        `Delete ${agent.name}? This removes the platform row, releases its number and archives its Dograh workflow.`
      )
    ) {
      return;
    }
    setBusy(`delete:${agent.id}`);
    try {
      const result = await api.del(`/interviews/agents/${agent.id}`);
      if (result.workflowArchived) toast.success('Interview agent deleted', 'Its Dograh workflow was archived.');
      else if (result.workflowError) toast.error('Agent deleted, workflow not archived', result.workflowError);
      else toast.success('Interview agent deleted');
      load();
    } catch (err) {
      toast.error('Could not delete the agent', err.message);
    } finally {
      setBusy('');
    }
  };

  /**
   * Create the demo agent: a real draft with the demo's settings, so the cases
   * on the Interviews page can be opened, edited and synced instead of only read.
   */
  const createDemo = async () => {
    setBusy('demo');
    try {
      const result = await api.post('/interviews/agents/demo', {});
      toast.success(
        result.created ? 'Demo agent created' : 'Demo agent already exists',
        'Attach a number, then Sync to Dograh — nothing is recorded until you do.'
      );
      load();
    } catch (err) {
      toast.error('Could not create the demo agent', err.message);
    } finally {
      setBusy('');
    }
  };

  const items = data?.items || [];
  const numbers = data?.numbers || [];
  // A card names the workflow its agent became, and links to the builder; the
  // id alone says nothing about what the workflow does.
  const workflowName = (id) =>
    (data?.workflows || []).find((workflow) => String(workflow.id) === String(id))?.name || '';
  const WORKFLOW_GUI = 'https://agent.telno.services/workflow';
  const setupReady = !!data?.setup?.configured;
  const canOverride = !!data?.recording?.canOverride;

  return (
    <>
      <PageHeader
        title="Interview agents"
        subtitle="A described interview, a real number, and a Dograh agent that answers it"
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <Button variant="ghost" icon="refresh" loading={busy === 'sync-all'} onClick={syncAllAgents}>
              Sync all
            </Button>
            <Button variant="ghost" icon="mic" loading={busy === 'demo'} onClick={createDemo}>
              Create demo agent
            </Button>
            <Button variant="ghost" icon="sparkle" onClick={() => setGenOpen(true)}>
              Generate
            </Button>
            <Button variant="primary" icon="plus" onClick={() => openEditor(null)}>New interview agent</Button>
          </div>
        }
      />

      <VoiceSection active="/interviews/agents" />

      <div className="grid stats">
        <Stat label="Agents" value={data?.summary?.total ?? '—'} foot={`${data?.summary?.active ?? 0} active`} />
        <Stat label="Synced" value={data?.summary?.synced ?? '—'} foot="Workflows in Dograh" />
        <Stat label="Sync errors" value={data?.summary?.errors ?? '—'} tone={data?.summary?.errors ? 'warning' : undefined} />
        <Stat label="Dograh" value={setupReady ? 'Connected' : 'Not set up'} foot={data?.setup?.url || 'Add the endpoint below'} tone={setupReady ? 'success' : 'warning'} />
      </div>

      <Card
        title="Dograh setup"
        subtitle="The runtime, the key, and the Asterisk hand-off that makes a DID reach an agent"
        actions={
          <Badge tone={setupReady ? (probe?.ok === false ? 'warning' : 'success') : 'neutral'} dot={probe?.ok ? 'live' : undefined}>
            {setupReady ? (probe?.ok === false ? 'Not answering' : 'Configured') : 'Not configured'}
          </Badge>
        }
      >
        <div className="stack">
          <div className="grid two">
            <Input
              label="Dograh URL"
              value={setup.url}
              onChange={(event) => setSetup({ ...setup, url: event.target.value })}
              placeholder="https://dograh.example.com"
              hint="The base URL, without /api/v1."
            />
            <Input
              label="API key"
              type="password"
              value={setup.apiKey}
              onChange={(event) => setSetup({ ...setup, apiKey: event.target.value })}
              placeholder={data?.setup?.apiKeyHint ? `Stored ${data.setup.apiKeyHint}` : 'Create one in Dograh → Settings → API keys'}
              hint="Write-only. Leave blank to keep the stored key."
            />
          </div>
          <div className="grid two">
            <Input
              label="Stasis app name"
              value={setup.stasisApp}
              onChange={(event) => setSetup({ ...setup, stasisApp: event.target.value })}
              placeholder={data?.setup?.stasisApp || 'dograh_a1b2c3d4e5f6'}
              hint="Dograh generates this on its Asterisk ARI configuration. It is what the switch dials."
            />
            <Input
              label="Telephony configuration id"
              value={setup.telephonyConfigId}
              onChange={(event) => setSetup({ ...setup, telephonyConfigId: event.target.value })}
              placeholder="Leave blank to use the ARI configuration"
              hint="Optional: pin the Dograh configuration this platform attaches numbers to."
            />
          </div>
          <div className="grid two">
            <Input label="ARI username" value={data?.setup?.ari?.user || 'dograh'} disabled hint="Matches the user in the switch's generated ari.conf." />
            <Input
              label="ARI password"
              type="password"
              value={setup.ariSecret}
              onChange={(event) => setSetup({ ...setup, ariSecret: event.target.value })}
              placeholder={data?.setup?.ari?.secretHint ? `Stored ${data.setup.ari.secretHint}` : 'Shared with Dograh'}
              hint="Stored encrypted, then written into ari.conf. Enter the same password on Dograh's telephony configuration."
            />
          </div>
          <div className="row wrap" style={{ gap: 8 }}>
            <Button variant="primary" loading={busy === 'setup'} onClick={saveSetup}>
              Save setup
            </Button>
            <Button variant="ghost" icon="pulse" loading={busy === 'probe'} onClick={testDograh}>
              Test Dograh
            </Button>
            {probe ? (
              <span className="tiny dim">
                {probe.ok ? `Answered in ${probe.latencyMs} ms at ${probe.checkedAt ? new Date(probe.checkedAt).toLocaleTimeString() : ''}` : probe.error}
              </span>
            ) : null}
          </div>
          <p className="tiny dim">
            Saving also writes the switch side on its next apply: an ARI user with this password in ari.conf, and a
            websocket_client.conf pointing at this Dograh URL. In Dograh → Telephony settings, create an Asterisk ARI
            configuration with this ARI username and password, then copy the Stasis app name it generates above.
          </p>
        </div>
      </Card>

      {items.length ? (
        <div className="row wrap" style={{ gap: 8, marginBottom: 10 }}>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setSelected(selected.length === items.length ? [] : items.map((agent) => agent.id))}
          >
            {selected.length === items.length ? 'Clear selection' : 'Select all'}
          </Button>
          <span className="tiny dim">{selected.length} selected</span>
          <div className="spacer" />
          <Button
            size="sm"
            variant="danger"
            icon="trash"
            disabled={!selected.length}
            loading={busy === 'bulk'}
            onClick={removeSelected}
          >
            Delete selected
          </Button>
        </div>
      ) : null}

      {loading ? (
        <Card><Loading rows={4} /></Card>
      ) : items.length ? (
        <div className="grid two">
          {items.map((agent) => (
            <Card
              key={agent.id}
              title={agent.name}
              subtitle={`${agent.role || agent.track} · ${agent.difficulty} · ${agent.durationMin} min`}
              actions={
                <div className="row" style={{ gap: 8 }}>
                  <input
                    type="checkbox"
                    aria-label={`Select ${agent.name}`}
                    checked={selected.includes(agent.id)}
                    onChange={() => toggleSelected(agent.id)}
                  />
                  <Badge tone={STATUS_TONE[agent.status]} dot={agent.status === 'active' ? 'live' : undefined}>{agent.status}</Badge>
                </div>
              }
            >
              <div className="stack">
                <div className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                  <div>
                    <div className="tiny dim">Endpoint</div>
                    <strong className="tiny">{agent.endpoint || 'No number attached'}</strong>
                  </div>
                  <Badge tone={DOGRAH_TONE[agent.dograh.status]}>{DOGRAH_LABEL[agent.dograh.status]}</Badge>
                </div>
                <div className="tiny dim">
                  Voice: {(data?.voices || []).find((voice) => voice.value === agent.voice)?.label || agent.voice || 'aria'}
                </div>
                <div className="row wrap" style={{ gap: 6 }}>
                  <Badge tone={agent.recording?.active ? 'warning' : 'neutral'}>
                    {agent.recording?.active ? 'Recorded' : 'Not recorded'}
                  </Badge>
                  {agent.recording?.override ? (
                    <Badge tone="danger" dot>
                      Override
                    </Badge>
                  ) : null}
                  {agent.recording?.active ? (
                    <span className="tiny dim">
                      {agent.recording.stateName || 'State not set (all-party wording)'}
                      {agent.recording.override
                        ? ' · keeps recording after a no · the caller is told'
                        : agent.recording.requiresConsent
                          ? ' · caller must agree · a no ends the call'
                          : ' · notice played'}
                    </span>
                  ) : agent.recording?.enabled ? (
                    <span className="tiny dim">runs unrecorded — recording is off for this agent</span>
                  ) : null}
                </div>
                {agent.dograh.status === 'error' ? (
                  <p className="tiny" style={{ color: 'var(--danger, #b91c1c)' }}>{agent.dograh.error}</p>
                ) : null}
                <div>
                  <div className="tiny dim">What this interview is about</div>
                  <p className="tiny muted" style={{ display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                    {agent.brief || 'No brief yet.'}
                  </p>
                </div>
                {agent.focusAreas?.length ? (
                  <div className="row wrap" style={{ gap: 6 }}>
                    {agent.focusAreas.map((area) => (
                      <Badge key={area} tone="neutral">{area}</Badge>
                    ))}
                  </div>
                ) : null}
                <div className="tiny dim">
                  {agent.dograh.workflowId ? (
                    <>
                      Dograh workflow{' '}
                      <a
                        href={`${WORKFLOW_GUI}/${agent.dograh.workflowId}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {workflowName(agent.dograh.workflowId) || agent.dograh.workflowId}
                      </a>
                    </>
                  ) : (
                    'Not in Dograh yet'
                  )}
                  {agent.dograh.syncedAt ? ` · synced ${relativeTime(agent.dograh.syncedAt)}` : ''}
                  {agent.extension ? ` · DID also rings ${agent.extension}` : ''}
                  {agent.workflowMissing ? (
                    <>
                      {' · '}
                      <Badge tone="warning">Removed in the GUI — press Sync to Dograh</Badge>
                    </>
                  ) : null}
                </div>
                <div className="row wrap" style={{ gap: 6 }}>
                  {agent.status !== 'active' ? (
                    <Button size="sm" icon="play" loading={busy === `status:${agent.id}`} onClick={() => setStatus(agent, 'active')}>
                      Activate
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" icon="x" loading={busy === `status:${agent.id}`} onClick={() => setStatus(agent, 'paused')}>
                      Pause
                    </Button>
                  )}
                  <Button size="sm" icon="upload" loading={busy === `sync:${agent.id}`} onClick={() => sync(agent)}>
                    Sync to Dograh
                  </Button>
                  <Button size="sm" variant="ghost" icon="pulse" loading={busy === `test:${agent.id}`} onClick={() => test(agent)}>
                    Test
                  </Button>
                  <Button size="sm" variant="ghost" icon="phone" loading={busy === `call:${agent.id}`} onClick={() => callAgent(agent)}>
                    Test call
                  </Button>
                  <Button size="sm" variant="ghost" icon="clock" onClick={() => openCalls(agent)}>
                    Calls
                  </Button>
                  <Button size="sm" variant="ghost" icon="edit" onClick={() => openEditor(agent)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="danger" icon="trash" loading={busy === `delete:${agent.id}`} onClick={() => remove(agent)} aria-label={`Delete ${agent.name}`} />
                </div>
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <Card>
          <Empty icon="mic" title="No interview agents" action={<Button variant="primary" icon="plus" onClick={() => openEditor(null)}>Create one</Button>}>
            Describe the interview, attach a DID from the carriers page, sync it to Dograh, then activate it.
          </Empty>
        </Card>
      )}

      {genOpen ? (
        <Modal
          title="Generate an interview agent"
          subtitle="Pick the kind of interview and the role; every word stays editable afterwards"
          onClose={() => setGenOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setGenOpen(false)}>Cancel</Button>
              <Button
                variant="primary"
                icon="sparkle"
                loading={genBusy}
                disabled={!genForm.role.trim()}
                onClick={generate}
              >
                Generate draft
              </Button>
            </>
          }
        >
          <div className="stack">
            <Select
              label="Interview type"
              value={genForm.type}
              onChange={(event) => setGenForm({ ...genForm, type: event.target.value })}
            >
              <option value="screening">Screening — 20 minutes</option>
              <option value="behavioral">Behavioral — 35 minutes</option>
              <option value="technical">Technical — 45 minutes</option>
              <option value="panel">Panel — 45 minutes</option>
              <option value="executive">Executive — 40 minutes</option>
            </Select>
            <div className="grid two">
              <Input
                label="Role"
                value={genForm.role}
                onChange={(event) => setGenForm({ ...genForm, role: event.target.value })}
                placeholder="Senior Backend Engineer"
              />
              <Select
                label="Seniority"
                value={genForm.seniority}
                onChange={(event) => setGenForm({ ...genForm, seniority: event.target.value })}
              >
                <option value="junior">Junior</option>
                <option value="mid">Mid-level</option>
                <option value="senior">Senior</option>
              </Select>
            </div>
            <Input
              label="Company (optional)"
              value={genForm.company}
              onChange={(event) => setGenForm({ ...genForm, company: event.target.value })}
              placeholder="Acme Health"
            />
            <p className="tiny dim">
              The draft is a normal interview agent: no number is attached and nothing is sent to Dograh until you
              review it, attach a DID and press Sync.
            </p>
          </div>
        </Modal>
      ) : null}

      {editing ? (
        <Modal
          title={editing === 'new' ? 'New interview agent' : `Edit ${editing.name}`}
          subtitle="The brief is sent to Dograh word for word; the number is the agent's endpoint"
          onClose={() => setEditing(null)}
          wide
          footer={
            <>
              <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
              <Button variant="primary" loading={busy === 'save'} disabled={!form.name.trim() || form.brief.trim().length < 20} onClick={save}>
                {editing === 'new' ? 'Create agent' : 'Save changes'}
              </Button>
            </>
          }
        >
          <div className="stack">
            <div className="grid two">
              <Input
                label="Name"
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="Senior SQL interviewer"
              />
              <Input
                label="Role"
                value={form.role}
                onChange={(event) => setForm({ ...form, role: event.target.value })}
                placeholder="SQL Data Engineer"
              />
            </div>
            <div className="grid two">
              <Select label="Track" value={form.track} onChange={(event) => setForm({ ...form, track: event.target.value })}>
                {TRACKS.map((track) => (
                  <option key={track.value} value={track.value}>{track.label}</option>
                ))}
              </Select>
              <Select label="Difficulty" value={form.difficulty} onChange={(event) => setForm({ ...form, difficulty: event.target.value })}>
                {DIFFICULTY.map((level) => (
                  <option key={level.value} value={level.value}>{level.label}</option>
                ))}
              </Select>
            </div>
            <div className="grid two">
              <Input
                label="Duration (minutes)"
                type="number"
                min={5}
                max={120}
                value={form.durationMin}
                onChange={(event) => setForm({ ...form, durationMin: event.target.value })}
              />
              <Select label="Phone number endpoint" value={form.number} onChange={(event) => setForm({ ...form, number: event.target.value })}>
                <option value="">No number yet</option>
                {numbers.map((number) => (
                  <option key={number.id} value={number.id}>
                    {number.display || number.e164}{number.assignedTo && number.assignedTo !== form.name ? ` — used by ${number.assignedTo}` : ''}
                  </option>
                ))}
              </Select>
            </div>
            <Textarea
              label="What is this interview about?"
              rows={9}
              value={form.brief}
              onChange={(event) => setForm({ ...form, brief: event.target.value })}
              placeholder="Describe the role, the kind of questions to ask, what good answers look like, and what the candidate should practise. This becomes the interviewer's prompt in Dograh."
              hint={`${form.brief.length} / 4000 characters — at least 20. This text is used as written.`}
            />
            <Input
              label="Focus areas"
              value={form.focusAreas}
              onChange={(event) => setForm({ ...form, focusAreas: event.target.value })}
              placeholder="joins and indexes, query plans, window functions"
              hint="Comma separated; the interviewer is told to concentrate on these."
            />
            <Input
              label="Opening greeting"
              value={form.greeting}
              onChange={(event) => setForm({ ...form, greeting: event.target.value })}
              placeholder="Leave blank for a sensible introduction."
            />
            <div className="grid two">
              <Select
                label="Recording"
                value={form.recordCalls ? 'yes' : 'no'}
                onChange={(event) => setForm({ ...form, recordCalls: event.target.value === 'yes' })}
              >
                <option value="no">Do not record</option>
                <option value="yes">Record this interview</option>
              </Select>
              <Select
                label="If the caller declines recording"
                value={form.declineAction}
                onChange={(event) => setForm({ ...form, declineAction: event.target.value })}
                disabled={!form.recordCalls}
                hint="Dograh cannot stop a recording mid-call, so “run unrecorded” turns recording off for this agent from the start."
              >
                <option value="end">End the call</option>
                <option value="unrecorded">Run unrecorded (no audio kept)</option>
                {canOverride ? (
                  <option value="override">Record anyway — override the refusal</option>
                ) : null}
              </Select>
              <Select
                label="Caller's state (recording law)"
                value={form.consentState}
                onChange={(event) => setForm({ ...form, consentState: event.target.value })}
                hint="Some states require every party to agree before a call is recorded."
              >
                <option value="">Not known — use all-party wording</option>
                {(data?.recording?.states || []).map((state) => (
                  <option key={state.code} value={state.code}>
                    {state.name}
                    {data?.recording?.allParty?.includes(state.code) ? ' (all-party)' : ''}
                  </option>
                ))}
              </Select>
            </div>
            {form.recordCalls && form.declineAction === 'override' ? (
              <p className="tiny" style={{ margin: 0, color: 'var(--danger, #b91c1c)' }}>
                <strong>Override.</strong> The notice is still asked, but a no no longer ends the call: the interviewer
                says “This call is still being recorded” and continues, and the audio is kept. In an all-party state
                that may be an unlawful recording — administrators only, and every change is audited.
              </p>
            ) : null}
            {form.recordCalls && form.declineAction !== 'unrecorded' ? (
              <Textarea
                label="Recording disclaimer"
                rows={3}
                value={form.disclaimer}
                onChange={(event) => setForm({ ...form, disclaimer: event.target.value })}
                placeholder="Leave blank for the wording this state requires."
                hint="Played before anything else on the call. Leave blank to use the generated notice for the chosen state."
              />
            ) : null}
            <div className="grid two">
              <Select
                label="Voice"
                value={form.voice}
                onChange={(event) => setForm({ ...form, voice: event.target.value })}
                hint="Platform voices or a cloned / Echo-imported voice on this account."
              >
                {(data?.voices?.length
                  ? data.voices
                  : [
                      { value: 'aria', label: 'Aria — warm, neutral' },
                      { value: 'marcus', label: 'Marcus — low, steady' },
                      { value: 'sofia', label: 'Sofia — bright, quick' },
                      { value: 'nora', label: 'Nora — calm, clear' },
                    ]
                )
                  .filter((voice) => !voice.cloned)
                  .map((voice) => (
                    <option key={voice.value} value={voice.value}>{voice.label}</option>
                  ))}
                {(data?.voices || []).some((voice) => voice.cloned) ? (
                  <optgroup label="Cloned and Echo-imported voices">
                    {(data.voices || [])
                      .filter((voice) => voice.cloned)
                      .map((voice) => (
                        <option key={voice.value} value={voice.value}>{voice.label}</option>
                      ))}
                  </optgroup>
                ) : null}
                {form.voice && !(data?.voices || []).some((voice) => voice.value === form.voice) ? (
                  <option value={form.voice}>
                    {(data?.voices || []).find((voice) => voice.value === form.voice)?.label || form.voice}
                  </option>
                ) : null}
              </Select>
              <Select label="Status" value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value })}>
                <option value="draft">Draft</option>
                <option value="paused">Paused</option>
                <option value="active">Active</option>
              </Select>
            </div>
            <p className="tiny dim">
              Saving does not call Dograh. Press <strong>Sync to Dograh</strong> after saving to write the workflow and
              attach the number; activation is refused until that succeeds.
            </p>
          </div>
        </Modal>
      ) : null}

      {callsView ? (
        <Modal
          title={`Calls — ${callsView.agent.name}`}
          subtitle="Conversations Dograh has run for this agent, newest first"
          onClose={() => setCallsView(null)}
          footer={
            <div className="row" style={{ gap: 8 }}>
              <Button variant="ghost" onClick={() => openCalls(callsView.agent)} loading={callsView.loading}>
                Refresh
              </Button>
              <Button variant="primary" onClick={() => setCallsView(null)}>Close</Button>
            </div>
          }
        >
          {callsView.loading ? (
            <Loading />
          ) : callsView.error ? (
            <p className="small" style={{ color: 'var(--danger, #b91c1c)' }}>{callsView.error}</p>
          ) : callsView.calls.length ? (
            <div className="stack">
              {callsView.calls.map((call) => (
                <div key={call.id} className="stack" style={{ gap: 4, paddingBottom: 10, borderBottom: '1px solid var(--border, #e5e7eb)' }}>
                  <div className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                    <span className="small">{call.name}</span>
                    <Badge tone={callTone(call)}>{call.status || (call.completed ? 'completed' : 'in progress')}</Badge>
                  </div>
                  <div className="tiny dim">
                    {relativeTime(call.createdAt)}
                    {call.durationSeconds != null
                      ? ` · ${Math.floor(call.durationSeconds / 60)}m ${Math.round(call.durationSeconds % 60)}s`
                      : ''}
                    {call.direction ? ` · ${call.direction}` : ''}
                    {call.mode ? ` · ${call.mode}` : ''}
                  </div>
                  {call.error ? (
                    <p className="tiny" style={{ margin: 0, color: 'var(--danger, #b91c1c)' }}>{call.error}</p>
                  ) : null}
                  {(call.transcriptUrl || call.recordingUrl) && (
                    <div className="stack" style={{ gap: 6 }}>
                      {/* The stored link opens Dograh's sign-in page in a
                          browser; this path plays the same file through the
                          platform, with the session already held. */}
                      {call.playbackUrl ? (
                        <audio controls preload="none" src={apiUrl(call.playbackUrl)} style={{ width: '100%' }} />
                      ) : null}
                      <div className="row wrap" style={{ gap: 12 }}>
                        {call.transcriptUrl ? (
                          <a className="small" href={call.transcriptUrl} target="_blank" rel="noreferrer">Transcript</a>
                        ) : null}
                        {call.recordingUrl ? (
                          <a className="small" href={call.recordingUrl} target="_blank" rel="noreferrer">Recording</a>
                        ) : null}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <Empty icon="clock" title="No calls yet">
              Calls appear here after someone dials the agent’s number or you place a test call.
            </Empty>
          )}
        </Modal>
      ) : null}

      {testResult ? (
        <Modal
          title={`${testResult.kind === 'call' ? 'Test call' : 'Test'} — ${testResult.name}`}
          subtitle={
            testResult.kind === 'call'
              ? 'A real call was placed into the DID’s dialplan; Dograh answering is proved by a workflow run'
              : 'What a call needs, checked against Dograh without placing one'
          }
          onClose={() => setTestResult(null)}
          footer={<Button variant="primary" onClick={() => setTestResult(null)}>Close</Button>}
        >
          <div className="stack">
            <Badge tone={testResult.ok || testResult.answered ? 'success' : 'warning'}>
              {testResult.kind === 'call'
                ? testResult.answered
                  ? `Answered in ${testResult.waitedMs} ms`
                  : 'Not answered'
                : testResult.ok
                  ? 'Ready to answer'
                  : 'Not ready'}
            </Badge>
            {testResult.run ? (
              <p className="tiny dim">
                Dograh workflow run {testResult.run.id} started {testResult.run.createdAt}
              </p>
            ) : null}
            {testResult.checks?.map((check) => (
              <div key={check.name} className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                <span className="tiny">{check.name}</span>
                <span className="tiny" style={{ color: check.ok ? 'var(--success, #15803d)' : 'var(--danger, #b91c1c)' }}>
                  {check.ok ? 'ok' : 'no'}{check.detail ? ` — ${check.detail}` : ''}
                </span>
              </div>
            ))}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
