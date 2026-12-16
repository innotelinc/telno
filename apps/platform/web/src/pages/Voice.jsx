import { useEffect, useState } from 'react';
import { api, relativeTime } from '../api.js';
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
  Switch,
  Textarea,
  useToast,
} from '../ui.jsx';

// The other half of this page: the workflows a persona runs, with their call
// runs and model keys, are built in the Voice Agent GUI. Same account, same
// sign-on — two screens of one product, so the link is part of this page.
const VOICE_GUI = 'https://agent.telno.services/workflow';

const STATUS_LABEL = { active: 'Active', paused: 'Paused', draft: 'Draft' };
const STATUS_TONE = { active: 'success', paused: 'warning', draft: 'neutral' };

const BLANK = {
  name: '',
  voice: 'aria',
  language: 'en-US',
  model: 'telno-voice-1',
  greeting: '',
  prompt: '',
  number: '',
  status: 'draft',
  recordInbound: false,
  recordOutbound: false,
  answerUnanswered: false,
};

const recordingLabel = (agent) => {
  if (agent.recordInbound && agent.recordOutbound) return 'Recording both ways';
  if (agent.recordInbound) return 'Recording inbound';
  if (agent.recordOutbound) return 'Recording outbound';
  return 'Not recorded';
};

const SYNC_TONE = { synced: 'success', error: 'danger', missing: 'warning', not_synced: 'neutral' };
const SYNC_LABEL = { synced: 'Synced', error: 'Sync failed', missing: 'Workflow missing', not_synced: 'Not synced' };
const voiceName = (value, voices = []) => {
  if (String(value || '').startsWith('clone:')) {
    return voices.find((entry) => entry.value === value)?.label || `Cloned voice (${String(value).slice(6)})`;
  }
  return voices.find((entry) => entry.value === value)?.label || value || 'aria';
};

export default function Voice() {
  const toast = useToast();
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState(BLANK);
  // Presets and choices, so a new agent is not five blank fields: a persona, a
  // voice and a language are all picked from real lists.
  const [catalog, setCatalog] = useState({ agents: [], voices: [], languages: [] });
  const [genOpen, setGenOpen] = useState(false);
  const [genBusy, setGenBusy] = useState(false);
  const [genForm, setGenForm] = useState({ type: 'receptionist', business: '', tone: '' });
  // The GUI's half of the page, read live: the workflows a persona becomes.
  const [gui, setGui] = useState({ configured: true, items: [], error: '' });
  const [guiBusy, setGuiBusy] = useState(false);
  // The actions a live agent may call in the GUI. They are read from the GUI so
  // this page never claims a tool the runtime does not have.
  const [tools, setTools] = useState({ configured: true, items: [], error: '' });

  const load = async () => {
    try {
      const data = await api.get('/voice/agents');
      setItems(data.items);
      setSummary(data.summary);
    } catch (err) {
      toast.error('Could not load voice agents', err.message);
    } finally {
      setLoading(false);
    }
  };

  const loadGui = async () => {
    setGuiBusy(true);
    try {
      const [workflows, catalogTools] = await Promise.all([
        api.get('/voice/workflows'),
        api.get('/voice/tools').catch((err) => ({ configured: true, items: [], error: err.message })),
      ]);
      setGui(workflows);
      setTools(catalogTools);
    } catch (err) {
      setGui({ configured: true, items: [], error: err.message });
    } finally {
      setGuiBusy(false);
    }
  };

  /** Send one persona to the GUI: the script becomes a runnable workflow. */
  const push = async (agent) => {
    setBusy(agent.id);
    try {
      const data = await api.post(`/voice/agents/${agent.id}/push`, {});
      setItems((list) => list.map((item) => (item.id === agent.id ? data.agent : item)));
      await loadGui();
      toast.success(
        `${agent.name} is in the Voice Agent GUI`,
        [
          `Workflow ${data.workflow.workflowId}`,
          data.workflow.toolCount ? `${data.workflow.toolCount} tools attached` : 'no tools attached',
          data.workflow.attachNote ? `number not attached: ${data.workflow.attachNote}` : '',
        ]
          .filter(Boolean)
          .join(' · ')
      );
    } catch (err) {
      toast.error('Could not send the agent to the GUI', err.message);
    } finally {
      setBusy('');
    }
  };

  useEffect(() => {
    load();
    loadGui();
    api
      .get('/presets')
      .then((data) => setCatalog({ agents: data.agents || [], voices: data.voices || [], languages: data.languages || [] }))
      .catch(() => {
        /* the editor still works without presets */
      });
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** A preset is a working persona: greeting, script and voice, all editable. */
  const applyPreset = (id) => {
    const preset = (catalog.agents || []).find((entry) => entry.id === id);
    if (!preset) return;
    setForm((current) => ({
      ...current,
      name: preset.name,
      voice: preset.voice,
      language: preset.language,
      greeting: preset.greeting,
      prompt: preset.prompt,
      recordInbound: !!preset.recordInbound,
    }));
  };

  const generate = async () => {
    setGenBusy(true);
    try {
      const data = await api.post('/voice/agents/generate', genForm);
      setGenOpen(false);
      setGenForm({ type: 'receptionist', business: '', tone: '' });
      await load();
      await loadGui();
      toast.success(
        'Draft generated',
        data.workflow
          ? `${data.agent.name} is in the Voice Agent GUI as workflow ${data.workflow.workflowId}, with ${data.workflow.toolCount} tools. Attach a number and activate it.`
          : `${data.agent.name} is ready to edit, attach a number and activate.${data.workflowError ? ` Not sent to the GUI: ${data.workflowError}` : ''}`
      );
    } catch (err) {
      toast.error('Could not generate the agent', err.message);
    } finally {
      setGenBusy(false);
    }
  };

  const openEditor = (agent) => {
    setEditing(agent || 'new');
    setForm(
      agent
        ? {
            name: agent.name,
            voice: agent.voice,
            language: agent.language,
            model: agent.model,
            greeting: agent.greeting,
            prompt: agent.prompt,
            number: agent.number,
            status: agent.status,
            recordInbound: agent.recordInbound,
            recordOutbound: agent.recordOutbound,
            answerUnanswered: agent.answerUnanswered,
          }
        : BLANK
    );
  };

  const setStatus = async (agent, status) => {
    setBusy(agent.id);
    try {
      const data = await api.patch(`/voice/agents/${agent.id}`, { status });
      setItems((list) => list.map((item) => (item.id === agent.id ? data.agent : item)));
      load();
      toast.success(`${agent.name} is ${STATUS_LABEL[status].toLowerCase()}`);
    } catch (err) {
      toast.error('Could not update the agent', err.message);
    } finally {
      setBusy('');
    }
  };

  const remove = async (agent) => {
    if (
      !window.confirm(
        `Delete ${agent.name}? Calls already handled by it are not affected. ` +
          'Its workflow is archived in the Voice Agent GUI, so it stops running there too.'
      )
    ) {
      return;
    }
    setBusy(agent.id);
    try {
      const result = await api.del(`/voice/agents/${agent.id}`);
      setItems((list) => list.filter((item) => item.id !== agent.id));
      await loadGui();
      if (result.workflowArchived) toast.success('Agent deleted', 'Its workflow was archived in the GUI.');
      else if (result.workflowError) toast.error('Agent deleted, workflow not archived', result.workflowError);
      else toast.success('Agent deleted');
    } catch (err) {
      toast.error('Could not delete the agent', err.message);
    } finally {
      setBusy('');
    }
  };

  /** Push every voice agent and interview agent, so voices and scripts match Dograh. */
  const syncAll = async () => {
    setGuiBusy(true);
    try {
      const [voiceResult, interviewResult] = await Promise.allSettled([
        api.post('/voice/agents/sync-all', {}),
        api.post('/interviews/agents/sync-all', {}),
      ]);
      const voice = voiceResult.status === 'fulfilled' ? voiceResult.value : null;
      const interviews = interviewResult.status === 'fulfilled' ? interviewResult.value : null;
      const errors = [
        ...(voice?.errors || []),
        ...(interviews?.errors || []),
        ...(voiceResult.status === 'rejected' ? [`Voice agents: ${voiceResult.reason?.message || 'sync failed'}`] : []),
        ...(interviewResult.status === 'rejected' ? [`Interview agents: ${interviewResult.reason?.message || 'sync failed'}`] : []),
      ];
      const count = (voice?.pushed?.length || 0) + (interviews?.synced?.length || 0);
      await load();
      await loadGui();
      toast.success(
        count ? `Synced ${count} agent${count === 1 ? '' : 's'} to Dograh` : 'Agents checked',
        errors.length
          ? `Not synced: ${errors.slice(0, 2).join(' · ')}`
          : interviews?.skipped?.length
            ? `${interviews.skipped.length} interview agent(s) have no number yet`
            : 'Workflows, voices and recording policies are in step.'
      );
    } catch (err) {
      toast.error('Could not sync the agents', err.message);
    } finally {
      setGuiBusy(false);
    }
  };

  /** Retire a workflow that no page owns: archived in the GUI, gone from here. */
  const retireWorkflow = async (workflow) => {
    if (
      !window.confirm(
        `Delete ${workflow.name || `workflow ${workflow.id}`}? It is archived in the Voice Agent GUI, so it stops ` +
          'running and leaves this list. No agent or campaign uses it.'
      )
    ) {
      return;
    }
    setGuiBusy(true);
    try {
      await api.del(`/voice/workflows/${workflow.id}`);
      await loadGui();
      toast.success('Workflow archived', 'It is gone from the GUI list too.');
    } catch (err) {
      toast.error('Could not archive the workflow', err.message);
    } finally {
      setGuiBusy(false);
    }
  };

  const save = async () => {
    setBusy('save');
    try {
      if (editing === 'new') {
        const data = await api.post('/voice/agents', form);
        setItems((list) => [...list, data.agent]);
        toast.success('Voice agent created', `${data.agent.name} starts as a draft.`);
      } else {
        const data = await api.patch(`/voice/agents/${editing.id}`, form);
        setItems((list) => list.map((item) => (item.id === editing.id ? data.agent : item)));
        toast.success('Agent updated', `${data.agent.name} saved.`);
      }
      setEditing(null);
      setForm(BLANK);
      await load();
      await loadGui();
    } catch (err) {
      toast.error('Could not save the agent', err.message);
    } finally {
      setBusy('');
    }
  };

  const guiUnassigned = gui.items.filter((workflow) => !workflow.owner);

  const toggleRecording = (agent, key) =>
    api
      .patch(`/voice/agents/${agent.id}`, { [key]: !agent[key] })
      .then((data) => {
        setItems((list) => list.map((item) => (item.id === agent.id ? data.agent : item)));
        toast.success(
          `${agent.name}: ${recordingLabel(data.agent).toLowerCase()}`,
          'The switch is applied to the next call.'
        );
      })
      .catch((err) => toast.error('Could not change recording', err.message));

  return (
    <>
      <PageHeader
        title="Voice agents"
        subtitle="Voice agents, interview agents and Dograh workflows in one place — edit a persona, pick a cloned or platform voice, and keep every workflow in sync"
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <Button variant="ghost" icon="external" onClick={() => window.open(VOICE_GUI, '_blank', 'noopener')}>
              Voice Agent GUI
            </Button>
            <Button variant="ghost" icon="refresh" loading={guiBusy} onClick={syncAll}>
              Sync all
            </Button>
            <Button variant="ghost" icon="sparkle" onClick={() => setGenOpen(true)}>Generate</Button>
            <Button variant="primary" icon="plus" onClick={() => openEditor(null)}>New agent</Button>
          </div>
        }
      />

      <VoiceSection active="/voice" />

      <div className="grid stats">
        <Stat label="Voice agents" value={`${summary?.active ?? '—'} / ${summary?.total ?? '—'}`} foot="Active / total" />
        <Stat
          label="Synced to Dograh"
          value={`${summary?.synced ?? '—'} / ${summary?.total ?? '—'}`}
          foot={`${summary?.interviews?.synced ?? 0} of ${summary?.interviews?.total ?? 0} interview agents`}
        />
        <Stat label="Calls handled" value={summary?.callsHandled ?? '—'} foot="Lifetime" />
        <Stat
          label="Cloned voices"
          value={summary?.clonedVoices ?? '—'}
          foot="Echo imports and clones"
        />
      </div>

      <Card
        title="Dograh workflows and sync"
        subtitle={`${gui.items.length} workflow${gui.items.length === 1 ? '' : 's'} · ${summary?.synced ?? 0} of ${summary?.total ?? 0} voice agents synced · ${summary?.interviews?.synced ?? 0} of ${summary?.interviews?.total ?? 0} interview agents synced`}
        actions={
          <div className="row wrap" style={{ gap: 6 }}>
            {tools.items.length ? (
              <Button size="sm" variant="ghost" icon="external" onClick={() => window.open(`${VOICE_GUI.replace('/workflow', '/tools')}`, '_blank', 'noopener')}>
                Tools ({tools.items.length})
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" icon="refresh" loading={guiBusy} onClick={loadGui}>
              Refresh
            </Button>
            <Button size="sm" variant="primary" icon="refresh" loading={guiBusy} onClick={syncAll}>
              Sync all
            </Button>
          </div>
        }
      >
        <div className="row wrap" style={{ gap: 8, marginBottom: 10 }}>
          <Badge tone={gui.configured === false ? 'neutral' : gui.error ? 'danger' : 'success'}>
            {gui.configured === false ? 'Dograh not connected' : gui.error ? 'Dograh read failed' : 'Dograh connected'}
          </Badge>
          {summary?.errors ? <Badge tone="danger">{summary.errors} voice sync error(s)</Badge> : null}
          {summary?.interviews?.errors ? <Badge tone="danger">{summary.interviews.errors} interview sync error(s)</Badge> : null}
          {summary?.missing ? <Badge tone="warning">{summary.missing} voice agent(s) not synced</Badge> : null}
          {guiUnassigned.length ? <Badge tone="warning">{guiUnassigned.length} unowned workflow(s)</Badge> : null}
        </div>
        {gui.error ? (
          <p className="tiny" style={{ color: 'var(--danger)', margin: '0 0 8px' }}>
            Could not read Dograh workflows: {gui.error}
          </p>
        ) : null}
        {gui.configured === false ? (
          <p className="tiny dim" style={{ margin: 0 }}>
            Dograh is not connected yet. Add its URL and API key in <a href="/interviews/agents">Interview agents</a> → Dograh setup.
          </p>
        ) : gui.items.length ? (
          <div className="stack" style={{ gap: 8 }}>
            {gui.items.map((workflow) => {
              const owner = workflow.owner;
              const ownerLabel =
                owner?.kind === 'voice'
                  ? 'Voice agent'
                  : owner?.kind === 'interview'
                    ? 'Interview agent'
                    : owner?.kind === 'campaign'
                      ? 'Campaign'
                      : 'No owner';
              return (
                <div
                  key={workflow.id}
                  className="panel row wrap"
                  style={{ padding: '10px 12px', gap: 8, justifyContent: 'space-between', alignItems: 'center' }}
                >
                  <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                    <a href={`${VOICE_GUI}/${workflow.id}`} target="_blank" rel="noreferrer" style={{ fontWeight: 600 }}>
                      {workflow.name || `Workflow ${workflow.id}`}
                    </a>
                    <Badge tone={workflow.status === 'active' ? 'success' : 'neutral'}>{workflow.status || 'draft'}</Badge>
                    <Badge tone={owner ? 'info' : 'warning'}>
                      {owner ? `${ownerLabel}: ${owner.name}` : ownerLabel}
                    </Badge>
                    {workflow.runs ? <Badge tone="neutral">{workflow.runs.toLocaleString()} runs</Badge> : null}
                  </div>
                  {!owner ? (
                    <Button size="sm" variant="danger" icon="trash" loading={guiBusy} onClick={() => retireWorkflow(workflow)}>
                      Delete
                    </Button>
                  ) : null}
                </div>
              );
            })}
            {!guiUnassigned.length ? (
              <p className="tiny dim" style={{ margin: 0 }}>
                Every workflow belongs to a voice agent, interview agent or campaign — there are no loose workflows.
              </p>
            ) : null}
          </div>
        ) : (
          <p className="tiny dim" style={{ margin: 0 }}>
            No workflows yet. Create an agent or press Sync all to publish one.
          </p>
        )}
        <div className="row wrap" style={{ gap: 10, marginTop: 12 }}>
          <a href="/interviews/agents">Interview agents</a>
          <span className="tiny dim">·</span>
          <a href="/extensions">Voices and voicemail greetings</a>
          <span className="tiny dim">·</span>
          <a href={VOICE_GUI} target="_blank" rel="noreferrer">Open the Voice Agent GUI</a>
        </div>
      </Card>

      {loading ? (
        <Card><Loading rows={4} /></Card>
      ) : items.length ? (
        <div className="grid two">
          {items.map((agent) => (
            <Card
              key={agent.id}
              title={agent.name}
              subtitle={`${voiceName(agent.voice, catalog.voices)} · ${agent.language} · ${agent.model}`}
              actions={
                <div className="row wrap" style={{ gap: 6 }}>
                  <Badge tone={SYNC_TONE[agent.dograhStatus] || 'neutral'}>{SYNC_LABEL[agent.dograhStatus] || 'Not synced'}</Badge>
                  <Badge tone={STATUS_TONE[agent.status]} dot={agent.status === 'active' ? 'live' : undefined}>{STATUS_LABEL[agent.status]}</Badge>
                </div>
              }
            >
              <div className="stack">
                <p className="tiny muted">{agent.greeting || <span className="dim">No greeting yet.</span>}</p>
                <p className="tiny dim" style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                  {agent.prompt || 'No script set — the agent will improvise.'}
                </p>
                <div className="row wrap" style={{ gap: 10 }}>
                  <span className="tiny dim">{agent.callsHandled.toLocaleString()} calls</span>
                  <span className="tiny dim">·</span>
                  <span className="tiny dim">{agent.avgHandlingSec ? `${agent.avgHandlingSec}s avg` : 'no data'}</span>
                  <span className="tiny dim">·</span>
                  <span className="tiny dim">{agent.number || 'no number'}</span>
                </div>
                <div className="tiny dim">
                  {agent.dograhWorkflowId ? (
                    agent.workflowMissing ? (
                      <Badge tone="warning">Workflow removed in Dograh — press Re-sync to GUI</Badge>
                    ) : (
                      <>
                        Dograh workflow{' '}
                        <a
                          href={`${VOICE_GUI}/${agent.dograhWorkflowId}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {agent.workflowName || agent.dograhWorkflowId}
                        </a>
                        {agent.syncedAt ? ` · synced ${relativeTime(agent.syncedAt)}` : ''}
                      </>
                    )
                  ) : (
                    'Not in Dograh yet'
                  )}
                </div>
                {agent.dograhStatus === 'error' && agent.dograhError ? (
                  <p className="tiny" style={{ color: 'var(--danger)', margin: 0 }}>{agent.dograhError}</p>
                ) : null}
                <div className="row wrap" style={{ gap: 10 }}>
                  {agent.number ? (
                    <Badge tone={agent.answering ? 'success' : agent.answerUnanswered ? 'info' : 'neutral'}>
                      {agent.answering
                        ? 'Answers calls'
                        : agent.answerUnanswered
                          ? 'Covers missed calls'
                          : 'Line rings first'}
                    </Badge>
                  ) : null}
                  <Badge tone={agent.recordInbound || agent.recordOutbound ? 'warning' : 'neutral'}>
                    {recordingLabel(agent)}
                  </Badge>
                  <Switch
                    checked={agent.recordInbound}
                    onChange={() => toggleRecording(agent, 'recordInbound')}
                    label="In"
                  />
                  <Switch
                    checked={agent.recordOutbound}
                    onChange={() => toggleRecording(agent, 'recordOutbound')}
                    label="Out"
                  />
                </div>
                <div className="row wrap" style={{ gap: 6, marginTop: 2 }}>
                  {agent.status !== 'active' ? (
                    <Button size="sm" icon="play" loading={busy === agent.id} onClick={() => setStatus(agent, 'active')}>
                      Activate
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" icon="x" loading={busy === agent.id} onClick={() => setStatus(agent, 'paused')}>
                      Pause
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" icon="edit" onClick={() => openEditor(agent)}>
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="sparkle"
                    loading={busy === agent.id}
                    onClick={() => push(agent)}
                  >
                    {agent.dograhWorkflowId ? 'Re-sync to GUI' : 'Send to GUI'}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    icon="trash"
                    loading={busy === agent.id}
                    onClick={() => remove(agent)}
                    aria-label={`Delete ${agent.name}`}
                  />
                  <span className="tiny dim right">{relativeTime(agent.updatedAt)}</span>
                </div>
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <Card>
          <Empty icon="wave" title="No voice agents" action={<Button variant="primary" icon="plus" onClick={() => openEditor(null)}>Create one</Button>}>
            An agent binds a number to a script. Create one, attach a DID, then activate it.
          </Empty>
        </Card>
      )}

      {genOpen ? (
        <Modal
          title="Generate a voice agent"
          subtitle="Pick the job and the business; the draft stays editable"
          onClose={() => setGenOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setGenOpen(false)}>Cancel</Button>
              <Button variant="primary" icon="sparkle" loading={genBusy} onClick={generate}>
                Generate draft
              </Button>
            </>
          }
        >
          <div className="stack">
            <Select
              label="What should the agent do?"
              value={genForm.type}
              onChange={(event) => setGenForm({ ...genForm, type: event.target.value })}
            >
              <option value="receptionist">Answer and route calls</option>
              <option value="support">Customer support</option>
              <option value="sales">Sales and qualification</option>
              <option value="appointments">Book appointments</option>
              <option value="afterhours">After-hours message taking</option>
            </Select>
            <div className="grid two">
              <Input
                label="Business name"
                value={genForm.business}
                onChange={(event) => setGenForm({ ...genForm, business: event.target.value })}
                placeholder="Acme Dental"
              />
              <Input
                label="Tone (optional)"
                value={genForm.tone}
                onChange={(event) => setGenForm({ ...genForm, tone: event.target.value })}
                placeholder="warm and concise"
              />
            </div>
            <p className="tiny dim">
              The agent is created as a draft with a greeting and script. Attach a number and activate it when the
              wording is right.
            </p>
          </div>
        </Modal>
      ) : null}

      {editing ? (
        <Modal
          title={editing === 'new' ? 'New voice agent' : `Edit ${editing.name}`}
          subtitle="Changes apply to the next call; recordings follow the two switches"
          onClose={() => setEditing(null)}
          wide
          footer={
            <>
              <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
              <Button variant="primary" loading={busy === 'save'} disabled={!form.name.trim()} onClick={save}>
                {editing === 'new' ? 'Create agent' : 'Save changes'}
              </Button>
            </>
          }
        >
          <div className="stack">
            <Select label="Start from a preset" value="" onChange={(event) => applyPreset(event.target.value)}>
              <option value="">Choose a persona…</option>
              {(catalog.agents || []).map((preset) => (
                <option key={preset.id} value={preset.id}>{preset.name}</option>
              ))}
            </Select>
            <div className="grid two">
              <Input label="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Reception — English" />
              <Select label="Status" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                <option value="draft">Draft</option>
                <option value="active">Active</option>
                <option value="paused">Paused</option>
              </Select>
            </div>
            <div className="grid two">
              <Select
                label="Voice"
                value={form.voice}
                onChange={(e) => setForm({ ...form, voice: e.target.value })}
                hint="Platform voices or a cloned / Echo-imported voice on this account."
              >
                {(catalog.voices?.length ? catalog.voices : [
                  { value: 'aria', label: 'aria' },
                  { value: 'marcus', label: 'marcus' },
                  { value: 'sofia', label: 'sofia' },
                  { value: 'nora', label: 'nora' },
                ])
                  .filter((voice) => !voice.cloned)
                  .map((voice) => (
                    <option key={voice.value} value={voice.value}>{voice.label}</option>
                  ))}
                {(catalog.voices || []).some((voice) => voice.cloned) ? (
                  <optgroup label="Cloned and Echo-imported voices">
                    {(catalog.voices || [])
                      .filter((voice) => voice.cloned)
                      .map((voice) => (
                        <option key={voice.value} value={voice.value}>{voice.label}</option>
                      ))}
                  </optgroup>
                ) : null}
                {form.voice && !(catalog.voices || []).some((voice) => voice.value === form.voice) ? (
                  <option value={form.voice}>{voiceName(form.voice, catalog.voices)}</option>
                ) : null}
              </Select>
              <Select label="Language" value={form.language} onChange={(e) => setForm({ ...form, language: e.target.value })}>
                {(catalog.languages?.length ? catalog.languages : [{ value: 'en-US', label: 'English (United States)' }]).map((language) => (
                  <option key={language.value} value={language.value}>{language.label}</option>
                ))}
              </Select>
            </div>
            <div className="grid two">
              <Input label="Model" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="telno-voice-1" />
              <Input
                label="Attach number"
                hint="Any format — resolves to an E.164 registry row."
                value={form.number}
                onChange={(e) => setForm({ ...form, number: e.target.value })}
                placeholder="+1 415 555 0123"
              />
            </div>
            <Input label="Greeting" value={form.greeting} onChange={(e) => setForm({ ...form, greeting: e.target.value })} />
            <Textarea
              label="Script"
              rows={7}
              value={form.prompt}
              onChange={(e) => setForm({ ...form, prompt: e.target.value })}
              placeholder="How the agent should behave, what it must not say, where to transfer."
              hint={`${form.prompt.length} / 2000 characters`}
            />
            <div className="stack" style={{ gap: 6 }}>
              <Switch
                checked={form.recordInbound}
                onChange={(value) => setForm({ ...form, recordInbound: value })}
                label="Record inbound calls"
              />
              <Switch
                checked={form.recordOutbound}
                onChange={(value) => setForm({ ...form, recordOutbound: value })}
                label="Record outbound calls"
              />
              <Switch
                checked={form.answerUnanswered}
                onChange={(value) => setForm({ ...form, answerUnanswered: value })}
                label="Answer calls the line misses"
              />
              <p className="tiny dim">
                The desk and the browser still ring first when this agent is attached to a number a line
                answers. A call nobody picks up goes to this agent instead of voicemail. On a number with
                no line, the agent answers immediately and this changes nothing.
              </p>
              <p className="tiny dim">
                Both off means never. Recording is announced in the greeting where the law requires it — the
                audio is stored on the data volume and played from the call log.
              </p>
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
