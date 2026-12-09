import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Badge, Button, Card, Input, PageHeader, useToast } from '../ui.jsx';

/**
 * The switch console: Asterisk's CLI, signed in, audited.
 *
 * Answering "is the switch up" is Health's job. This page answers the next
 * question — which channel is stuck, why a registration dropped, what the
 * dialplan actually holds — with the command that knows, run against the live
 * switch. The output pane is a log, not a terminal: each answer stays with the
 * command that produced it so a scroll back reads as a session.
 */

const QUICK = [
  { label: 'Version', command: 'core show version' },
  { label: 'Uptime', command: 'core show uptime' },
  { label: 'Channels', command: 'core show channels' },
  { label: 'Endpoints', command: 'pjsip show endpoints' },
  { label: 'Registrations', command: 'pjsip show registrations' },
  { label: 'Dialplan', command: 'dialplan show' },
];

export default function System() {
  const toast = useToast();
  const [status, setStatus] = useState(null);
  const [command, setCommand] = useState('core show version');
  const [entries, setEntries] = useState([]);
  const [busy, setBusy] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [resetting, setResetting] = useState(false);
  const [lastReset, setLastReset] = useState(null);
  const logRef = useRef(null);

  const load = async () => {
    try {
      setStatus(await api.get('/system/asterisk'));
    } catch (err) {
      toast.error('Could not read the switch', err.message);
    }
  };

  useEffect(() => {
    load();
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [entries]);

  const run = async (text = command) => {
    const cmd = String(text || '').trim();
    if (!cmd || busy) return;
    setBusy(true);
    setCommand(cmd);
    const at = new Date().toLocaleTimeString();
    try {
      const result = await api.post('/system/asterisk/command', { command: cmd });
      setEntries((prev) => [...prev, { at, ...result }]);
    } catch (err) {
      setEntries((prev) => [...prev, { at, command: cmd, ok: false, error: err.message }]);
      toast.error(`"${cmd}" failed`, err.message);
    } finally {
      setBusy(false);
    }
  };

  const connected = status?.connected === true;

  /**
   * Wipe the platform. The API refuses anything but the exact word, and so does
   * this button: a reset is not a dropdown item, it is a decision typed out.
   */
  const reset = async () => {
    if (confirmText.trim().toUpperCase() !== 'RESET') {
      toast.error('Type RESET to confirm', 'Nothing has been deleted.');
      return;
    }
    if (!window.confirm('Delete every account, line, call, bill and file on this install? A backup is taken first.')) {
      return;
    }
    setResetting(true);
    try {
      const result = await api.post('/system/reset', { confirm: 'RESET' });
      setLastReset(result);
      setConfirmText('');
      toast.success(
        'Platform reset',
        `${result.tables} table(s) and ${result.files} file(s) cleared. ${
          result.backup?.name ? `Backup ${result.backup.name} kept.` : 'No backup could be written.'
        }`
      );
    } catch (err) {
      toast.error('Reset failed', err.message);
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
      <PageHeader
        title="System console"
        subtitle="Asterisk's own CLI on the live switch, over the same AMI link the platform uses"
        actions={
          <div className="row">
            <Button size="sm" icon="refresh" onClick={load}>Reconnect</Button>
          </div>
        }
      />

      <Card title="Switch" actions={<Badge tone={connected ? 'success' : status ? 'danger' : 'neutral'}>{connected ? 'connected' : status ? 'offline' : 'reading'}</Badge>}>
        <div className="kv"><span>Transport</span><strong className="mono">{status?.transport || 'AMI'}</strong></div>
        <div className="kv"><span>Host</span><strong className="mono">{status?.host ? `${status.host}:${status.port}` : '—'}</strong></div>
        <div className="kv"><span>Version</span><strong className="mono">{status?.version || '—'}</strong></div>
        <div className="kv">
          <span>Started</span>
          <strong className="mono">{status?.core?.startupDate ? `${status.core.startupDate} ${status.core.startupTime}` : '—'}</strong>
        </div>
        <div className="kv">
          <span>Calls</span>
          <strong className="mono">{status?.core ? `${status.core.currentCalls || 0} now / ${status.core.maxCalls || '—'} peak` : '—'}</strong>
        </div>
        {status && !connected ? (
          <p className="tiny dim" style={{ marginTop: 8 }}>
            {status.simulate ? 'This install is simulated: there is no switch to command.' : `Nothing is listening on the AMI link (${status.error || 'not connected'}).`}
          </p>
        ) : null}
      </Card>

      <Card
        title="Command"
        subtitle="Asterisk CLI. Shell escapes (! and shell) are refused — this console speaks to the switch, not the host."
        actions={
          <div className="row wrap">
            {QUICK.map((item) => (
              <Button key={item.command} size="sm" variant="ghost" disabled={busy || !connected} onClick={() => run(item.command)}>
                {item.label}
              </Button>
            ))}
          </div>
        }
      >
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            run();
          }}
        >
          <Input
            className="mono"
            aria-label="Asterisk command"
            placeholder="core show channels"
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            style={{ flex: 1 }}
          />
          <Button type="submit" variant="primary" icon="terminal" loading={busy} disabled={!connected}>
            Run
          </Button>
        </form>

        <div
          ref={logRef}
          data-testid="console-log"
          className="mono"
          style={{
            marginTop: 12,
            maxHeight: 460,
            overflow: 'auto',
            background: 'var(--bg-elev)',
            border: '1px solid var(--border)',
            borderRadius: 8,
            padding: 12,
            fontSize: 12.5,
            lineHeight: 1.55,
            whiteSpace: 'pre-wrap',
          }}
        >
          {entries.length === 0 ? (
            <span className="dim">No commands yet. Run one above; the answer and the command stay together.</span>
          ) : (
            entries.map((entry, index) => (
              <div key={index} style={{ marginBottom: 12 }}>
                <div className="dim">
                  <span style={{ color: 'var(--accent)' }}>{entry.at}</span> {entry.command}
                  {entry.ok ? <span className="dim"> · {entry.ms} ms · {entry.response}</span> : null}
                </div>
                <div style={{ color: entry.ok ? 'var(--text)' : 'var(--danger)' }}>
                  {entry.ok ? entry.output || '(no output)' : entry.error}
                </div>
              </div>
            ))
          )}
        </div>
      </Card>

      <Card
        title="System reset"
        subtitle="Remove every account, line, call, message, bill and file — the schema, vault and your own owner login stay"
      >
        <div className="inline-notice bad" style={{ marginBottom: 12 }}>
          <Badge tone="danger">destructive</Badge>
          <div className="notice-text">
            <strong>This cannot be undone from the console.</strong>
            <span>
              A backup is written to the data volume before anything is deleted, so a reset can still be reversed from
              Settings → Backups. The Authentik identities themselves are not touched.
            </span>
          </div>
        </div>
        <div className="row wrap" style={{ gap: 10, alignItems: 'flex-end' }}>
          <div style={{ flex: 1, minWidth: 220 }}>
            <Input
              label="Type RESET to confirm"
              value={confirmText}
              onChange={(event) => setConfirmText(event.target.value)}
              placeholder="RESET"
            />
          </div>
          <Button
            variant="danger"
            icon="trash"
            loading={resetting}
            disabled={confirmText.trim().toUpperCase() !== 'RESET'}
            onClick={reset}
          >
            Reset everything
          </Button>
        </div>
        {lastReset ? (
          <div className="tiny dim" style={{ marginTop: 12 }}>
            Last reset cleared {lastReset.tables} table(s) and {lastReset.files} file(s)
            {lastReset.removed?.invoices !== undefined ? `, including ${lastReset.removed.invoices} invoice(s)` : ''}.
            {lastReset.backup?.name ? ` Backup ${lastReset.backup.name} was kept.` : ' No backup was written.'}
            {lastReset.switch?.reloaded ? ' The switch was reloaded with no lines.' : ''}
          </div>
        ) : null}
      </Card>
    </>
  );
}
