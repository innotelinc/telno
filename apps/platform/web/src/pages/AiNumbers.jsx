import { useEffect, useState } from 'react';
import { api, relativeTime } from '../api.js';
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

const BLANK = { numberId: '', name: '', greeting: '' };

const monthLabel = (month) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });

const snippet = (mcp, key) =>
  JSON.stringify(
    {
      mcpServers: {
        'telno-ai-numbers': {
          command: mcp.command,
          args: mcp.args,
          env: {
            TELNO_BASE_URL: mcp.baseUrl,
            TELNO_AGENT_KEY: key || '<the agent key from this page>',
          },
        },
      },
    },
    null,
    2
  );

/**
 * AI Numbers: the DIDs that belong to an AI agent.
 *
 * The product is a join — a number plus the persona that answers it — and this
 * screen is where that join is made and where the agent is told how to reach its
 * own texts. The number, the script and the recording policy stay on the Voice
 * agents page; this page is about the line as a subscription and about the MCP
 * client that turns a persona into something that can read and send SMS.
 */
export default function AiNumbers() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState(BLANK);
  const [key, setKey] = useState('');
  // A key is only valid for the number it was issued for, so the page remembers
  // which number the visible key belongs to rather than showing it everywhere.
  const [keyOwner, setKeyOwner] = useState('');
  const [keyRow, setKeyRow] = useState('');
  const [keyError, setKeyError] = useState('');

  const load = async () => {
    try {
      setData(await api.get('/ai-numbers'));
    } catch (err) {
      toast.error('Could not load AI Numbers', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // A number's text count moves as texts arrive; the list is cheap to reread.
    const timer = setInterval(load, 60000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const items = data?.items || [];
  const available = data?.available || [];
  const texts = items.reduce((sum, row) => sum + row.texts, 0);
  const history = data?.history || [];
  const historyPeak = Math.max(1, ...history.map((row) => row.total));
  const selected = items.find((row) => row.id === keyRow) || items[0] || null;
  const config = data ? snippet(data.mcp, selected && keyOwner === selected.agent.id ? key : '') : '';

  const copy = async (text, label) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Copied', label);
    } catch {
      toast.error('Could not copy', 'Select the text and copy it by hand.');
    }
  };

  const issueKey = async () => {
    if (!selected) return;
    setBusy(`key:${selected.agent.id}`);
    setKeyError('');
    try {
      const result = await api.post(`/ai-numbers/${selected.agent.id}/key`);
      setData((current) => ({ ...current, items: result.items }));
      setKey(result.key);
      setKeyOwner(selected.agent.id);
      toast.success('Key issued', `Copy it now — it is shown once and ends ${result.hint}.`);
    } catch (err) {
      setKeyError(err.message);
    } finally {
      setBusy('');
    }
  };

  const assign = async () => {
    setBusy('assign');
    try {
      const result = await api.post('/ai-numbers', form);
      setData((current) => ({ ...current, items: result.items, available: result.available }));
      // The new number's key comes back exactly once, with the assignment.
      if (result.key) {
        setKey(result.key);
        setKeyOwner(result.item.agent.id);
        setKeyRow(result.item.id);
      }
      setOpen(false);
      setForm(BLANK);
      // The new line starts at zero for this month; reread so the chart agrees.
      load();
      toast.success(
        `${result.item.display} is an AI Number`,
        `${result.item.agent.name} answers it. Open a text and it is on the line.`
      );
    } catch (err) {
      toast.error('Could not assign the number', err.message);
    } finally {
      setBusy('');
    }
  };

  const release = async (row) => {
    if (
      !window.confirm(
        `Release ${row.display}? ${row.agent.name} is paused and its script is kept; the number stops answering with an agent.`
      )
    ) {
      return;
    }
    setBusy(row.agent.id);
    try {
      const result = await api.del(`/ai-numbers/${row.agent.id}`);
      setData((current) => ({ ...current, items: result.items, available: result.available }));
      load();
      toast.success('Released', `${row.display} can be assigned again.`);
    } catch (err) {
      toast.error('Could not release the number', err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <PageHeader
        title="AI Numbers"
        subtitle="Numbers assigned to an AI agent — $39/month, with texting, voicemail and MCP tools"
        actions={
          <>
            <Button variant="ghost" icon="refresh" onClick={load}>
              Refresh
            </Button>
            <Button
              variant="primary"
              icon="plus"
              onClick={() => {
                setForm({ ...BLANK, numberId: available[0]?.id || '' });
                setOpen(true);
              }}
              disabled={!available.length}
            >
              Assign a number
            </Button>
          </>
        }
      />

      {data?.banners?.length ? (
        <div className="stack" style={{ gap: 8 }}>
          {data.banners.map((banner) => (
            <div
              key={banner.numberId}
              role="status"
              className="tiny"
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                border: `1px solid ${banner.level === 'used' ? 'var(--danger)' : 'var(--warning)'}`,
                color: banner.level === 'used' ? 'var(--danger)' : 'var(--warning)',
                background: 'var(--surface-2, rgba(127,127,127,0.06))',
              }}
            >
              <strong>{banner.number}</strong> ·{' '}
              {banner.level === 'used' ? 'Allowance used: ' : 'Running low: '}
              {banner.message}
            </div>
          ))}
        </div>
      ) : null}

      <div className="grid stats">
        <Stat label="AI Numbers" value={items.length} foot="DIDs an agent answers" />
        <Stat
          label="Texts this month"
          value={data?.usage?.total ?? texts}
          foot={
            data?.plan?.includedMessages
              ? `of ${data.plan.includedMessages.toLocaleString()} included`
              : 'Across every AI Number'
          }
        />
        <Stat
          label="Active agents"
          value={items.filter((row) => row.agent.status === 'active').length}
          foot={items.some((row) => row.agent.status !== 'active') ? 'Some are paused' : 'All answering'}
        />
        <Stat
          label="Number keys"
          value={items.filter((row) => row.keyHint).length}
          foot={`of ${items.length} issued`}
        />
      </div>

      {history.length ? (
        <Card
          title="Texts by month"
          subtitle="The allowance resets on the 1st; this is what the lines have carried"
          actions={
            <Badge tone="accent">
              {history.reduce((sum, row) => sum + row.total, 0).toLocaleString()} texts
            </Badge>
          }
        >
          <div className="bars" role="img" aria-label="AI Number texts for the last six months">
            {history.map((row) => (
              <div
                key={row.month}
                className="bar"
                data-empty={row.total === 0 ? 'true' : 'false'}
                data-label={`${monthLabel(row.month)}: ${row.total} texts`}
                style={{ height: `${Math.max(4, (row.total / historyPeak) * 100)}%` }}
              />
            ))}
          </div>
          <div className="legend" style={{ marginTop: 10, justifyContent: 'space-between' }}>
            <span>{monthLabel(history[0].month)}</span>
            <span className="dim">sent and received, failed sends excluded</span>
            <span>{monthLabel(history[history.length - 1].month)}</span>
          </div>
        </Card>
      ) : null}

      <Card
        title="The line"
        subtitle="A number, the persona that answers it, and the texts it has taken"
        bodyClass="tight"
      >
        {loading ? (
          <div style={{ padding: 16 }}>
            <Loading rows={4} />
          </div>
        ) : items.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Agent</th>
                  <th>Texts (mo)</th>
                  <th>Last text</th>
                  <th>Warned</th>
                  <th className="align-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.map((row) => (
                  <tr key={row.id}>
                    <td className="tiny num nowrap">
                      <strong>{row.display}</strong>
                      {row.region ? <span className="dim"> · {row.region}</span> : null}
                    </td>
                    <td>
                      <div className="row" style={{ gap: 8 }}>
                        <Badge tone={row.agent.status === 'active' ? 'success' : 'neutral'}>{row.agent.status}</Badge>
                        <span className="tiny">{row.agent.name}</span>
                      </div>
                    </td>
                    <td className="tiny num">
                      {row.usage?.total ?? row.texts}
                      {row.usage?.allowance ? (
                        <span className="dim"> / {row.usage.allowance.toLocaleString()}</span>
                      ) : null}
                    </td>
                    <td className="tiny dim nowrap">{row.lastTextAt ? relativeTime(row.lastTextAt) : '—'}</td>
                    <td
                      className="tiny dim nowrap"
                      title={
                        row.alerts?.length
                          ? row.alerts
                              .map((alert) => `${alert.threshold}% ${alert.status} · ${relativeTime(alert.at)}`)
                              .join('\n')
                          : 'No text allowance warning sent yet'
                      }
                    >
                      {row.alerts?.length ? `${row.alerts[0].threshold}% · ${relativeTime(row.alerts[0].at)}` : '—'}
                    </td>
                    <td className="align-right">
                      <a className="btn ghost sm" href="/messages">
                        <Icon name="message" size={14} /> Texts
                      </a>{' '}
                      <a className="btn ghost sm" href="/voice">
                        <Icon name="wave" size={14} /> Script
                      </a>{' '}
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="x"
                        title={`Release ${row.display}`}
                        aria-label={`Release ${row.display}`}
                        loading={busy === row.agent.id}
                        onClick={() => release(row)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            icon="numbers"
            title="No AI Numbers yet"
            action={
              <Button variant="primary" icon="plus" onClick={() => setOpen(true)} disabled={!available.length}>
                Assign a number
              </Button>
            }
          >
            An AI Number is a spare DID plus an active voice agent. Assign one and the agent can text, take
            voicemail and read its own inbox through MCP.
          </Empty>
        )}
      </Card>

      <Card
        title="Connect the agent"
        subtitle="The MCP server that gives the AI agent its number, its texts and its delete"
        actions={
          <Button size="sm" icon="copy" disabled={!data} onClick={() => copy(config, 'Client configuration copied')}>
            Copy config
          </Button>
        }
      >
        <p className="tiny dim" style={{ marginTop: 0 }}>
          Register this with an MCP client (Claude Desktop, Cursor, or the runtime that runs your agent). Each AI
          Number has a key of its own: it opens that number&apos;s texts and nothing else, so a customer&apos;s agent
          never holds the install key that protects every agent tool. A key is shown once — issuing another revokes
          the previous one.
        </p>
        <div className="row wrap" style={{ gap: 8, alignItems: 'flex-end' }}>
          <Select
            label="Number"
            value={selected?.id || ''}
            onChange={(event) => setKeyRow(event.target.value)}
            hint="The configuration below carries this number's key."
          >
            {items.map((row) => (
              <option key={row.id} value={row.id}>
                {row.display}
                {row.agent?.name ? ` · ${row.agent.name}` : ''}
              </option>
            ))}
          </Select>
          <Button
            size="sm"
            variant="ghost"
            icon="key"
            disabled={!selected}
            loading={busy === `key:${selected?.agent.id}`}
            onClick={issueKey}
          >
            {selected?.keyHint ? 'Rotate key' : 'Issue key'}
          </Button>
          {selected?.keyHint ? (
            <Badge tone="neutral">current key ends {selected.keyHint}</Badge>
          ) : (
            <Badge tone="warning">no key yet</Badge>
          )}
          {key && keyOwner === selected?.agent.id ? <Badge tone="warning">key revealed</Badge> : null}
        </div>
        <p className="tiny dim" style={{ margin: '8px 0 0' }}>
          <code className="tiny mono">{data?.mcp ? `${data.mcp.command} ${data.mcp.args.join(' ')}` : '—'}</code>
        </p>
        {keyError ? (
          <p className="tiny" style={{ color: 'var(--danger)', margin: '8px 0 0' }}>
            {keyError}
          </p>
        ) : null}
        <pre
          className="mono tiny"
          style={{
            margin: '10px 0 0',
            padding: 12,
            borderRadius: 8,
            background: 'var(--surface-2, rgba(127,127,127,0.08))',
            overflowX: 'auto',
            whiteSpace: 'pre',
          }}
        >
          {config || 'Loading…'}
        </pre>
        <p className="tiny dim" style={{ marginBottom: 0 }}>
          Tools it exposes: <span className="mono">list_ai_numbers</span>, <span className="mono">read_ai_texts</span>,{' '}
          <span className="mono">send_ai_text</span>, <span className="mono">delete_ai_text</span>. Sends honour STOP
          opt-outs; a delete removes the text here and at the carrier.
        </p>
      </Card>

      <Card
        title="On the desk phone"
        subtitle="The Texts key on a provisioned Yealink — same inbox, with a working Delete"
        actions={
          <Button
            size="sm"
            icon="copy"
            disabled={!data?.phone?.url}
            onClick={() => copy(data.phone.url, 'Phone Texts URL copied')}
          >
            Copy URL
          </Button>
        }
      >
        {data?.phone?.configured ? (
          <>
            <p className="tiny dim" style={{ marginTop: 0 }}>
              Provisioned as the handset&apos;s Browser key at its next check-in. The token in the URL is the
              credential: rotating <span className="mono">SMS_PHONE_TOKEN</span> (or{' '}
              <span className="mono">SMS_INBOUND_TOKEN</span>) revokes it.
            </p>
            <code className="tiny mono" style={{ wordBreak: 'break-all' }}>
              {data.phone.url}
            </code>
          </>
        ) : (
          <p className="tiny dim" style={{ margin: 0 }}>
            No phone token yet. Set <span className="mono">SMS_INBOUND_TOKEN</span> and the Texts page is derived from
            it, or set <span className="mono">SMS_PHONE_TOKEN</span> to choose one.
          </p>
        )}
      </Card>

      {open ? (
        <Modal
          title="Assign a number"
          subtitle="A spare DID becomes an AI Number, answered by a new active agent"
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                icon="plus"
                loading={busy === 'assign'}
                disabled={!form.numberId}
                onClick={assign}
              >
                Make it an AI Number
              </Button>
            </>
          }
        >
          <div className="stack">
            <Select
              label="Number"
              value={form.numberId}
              onChange={(event) => setForm({ ...form, numberId: event.target.value })}
              hint="Every number that is not already answered by an agent or an interview agent."
            >
              {available.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.display}
                  {row.region ? ` · ${row.region}` : ''}
                </option>
              ))}
            </Select>
            <Input
              label="Agent name"
              value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
              placeholder="Reception — AI"
              hint="What the agent is called in the console and in its MCP tools."
            />
            <Textarea
              label="Greeting"
              rows={3}
              maxLength={600}
              value={form.greeting}
              onChange={(event) => setForm({ ...form, greeting: event.target.value })}
              placeholder="Thanks for calling. This is the AI assistant — how can I help?"
              hint="The first line it says. The script and recording policy are on the Voice agents page."
            />
            <p className="tiny dim" style={{ margin: 0 }}>
              The agent starts active and answers the number. To use a persona you already wrote instead, attach the
              number from <a href="/voice">Voice agents</a>.
            </p>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
