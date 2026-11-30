import { useEffect, useState } from 'react';
import { api, type AdapterPanels } from '../lib/api';
import { Badge, CopyButton, Icon } from '../lib/ui';

/**
 * One panel per model the console can provision: HT802, DP750, T54W.
 *
 * A panel is not a device list — it is the sheet a technician works from. For each
 * unit it names the extensions that unit answers and the exact values to type into
 * it, because that is the step that actually goes wrong: the wrong port, the same
 * extension on both ports, a MAC that matches nothing. The records themselves are
 * the generic Adapters module, which is where units are added and edited.
 */
export default function AdaptersPage({ navigate }: { navigate: (hash: string) => void }) {
  const [data, setData] = useState<AdapterPanels | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .adapters()
      .then((panels) => {
        if (alive) setData(panels);
      })
      .catch((err) => {
        if (alive) setError((err as Error).message);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (error) {
    return (
      <div className="alert bad">
        <Icon name="AlertTriangle" size={15} /> {error}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="muted" style={{ padding: 24 }}>
        <span className="spinner" /> Reading adapters…
      </div>
    );
  }

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="card">
        <div className="card-head">
          <div className="grow">
            <h3>Adapters</h3>
            <p>
              {data.units === 0
                ? 'No units recorded yet.'
                : `${data.units} unit${data.units === 1 ? '' : 's'} over three models.`}{' '}
              {data.sipHostMissing ? (
                'No address a device can reach is configured yet, so nothing below can be dialled in.'
              ) : (
                <>
                  Devices register to <span className="mono">{data.sipHost}:{data.sipPort}</span>; that is the address a
                  unit on the network must be able to reach.
                </>
              )}
            </p>
          </div>
          <button className="btn" onClick={() => navigate('#/e/adapters')}>
            <Icon name="Table2" size={15} /> Adapter records
          </button>
        </div>
        {data.sipHostMissing && (
          <div className="card-body">
            <div className="alert bad">
              <Icon name="AlertTriangle" size={15} />{' '}
              <span>
                A unit cannot register to <span className="mono">{data.sipHost}</span> — that is this machine itself.
                Set <strong>{data.sipAddressSetting}</strong> to the address a phone or ATA can actually reach, and the
                copy blocks and provisioning files below become usable. Until then the SIP server is shown as NOT SET and
                no provisioning file is served, because a unit given a loopback address registers nowhere and the fault
                looks like the switch.
              </span>
            </div>
          </div>
        )}

        {data.unrecognisedModels > 0 && (
          <div className="card-body">
            <div className="alert">
              <Icon name="AlertTriangle" size={15} /> {data.unrecognisedModels} record
              {data.unrecognisedModels === 1 ? ' uses' : 's use'} a model this console has no panel for, so they are
              not shown below. Set the model on those rows.
            </div>
          </div>
        )}
      </div>

      <div className="grid three">
        {data.models.map((model) => (
          <section className="card" key={model.id}>
            <div className="card-head">
              <div className="grow">
                <h3>
                  {model.vendor} {model.label}
                </h3>
                <p>
                  {model.kind} · {model.lines === 1 ? 'one line' : `${model.lines} lines`}
                </p>
              </div>
              <Badge tone={model.count ? 'ok' : ''}>
                {model.count} unit{model.count === 1 ? '' : 's'}
              </Badge>
            </div>
            <div className="card-body col" style={{ gap: 12 }}>
              <p className="tiny muted" style={{ margin: 0 }}>{model.blurb}</p>

              {model.units.length === 0 ? (
                <p className="tiny muted" style={{ margin: 0 }}>
                  Nothing of this model recorded yet. Add one and it gets a panel here.
                </p>
              ) : (
                model.units.map((unit) => (
                  <div key={unit.id} className="col" style={{ gap: 8, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
                    <div className="row" style={{ gap: 8, alignItems: 'baseline' }}>
                      <strong className="grow">{unit.name || `Unit ${unit.id}`}</strong>
                      {unit.enabled ? null : <Badge tone="warn">Disabled</Badge>}
                      {unit.configured === model.lines ? null : (
                        <Badge tone="warn">{unit.configured}/{model.lines} lines</Badge>
                      )}
                    </div>
                    <div className="tiny muted">
                      <span className="mono">{unit.displayMac || 'no MAC'}</span>
                      {unit.location ? ` · ${unit.location}` : ''}
                    </div>

                    {unit.slots.map((slot) => {
                      // Built once: the panel shows this text and the copy button copies it.
                      const block = slot.line
                        ? slot.line.fields.map((field) => `${field.key}: ${field.value}`).join('\n')
                        : '';
                      return (
                      <div key={slot.label} className="col" style={{ gap: 4 }}>
                        <div className="tiny">
                          <span className="muted">{slot.label}</span>{' '}
                          {slot.line ? (
                            <>
                              <span className="mono">{slot.line.extension}</span>
                              {slot.line.name ? <span className="muted"> — {slot.line.name}</span> : null}
                              {slot.line.enabled ? null : <Badge tone="warn">extension disabled</Badge>}
                            </>
                          ) : (
                            <span className="muted">no extension</span>
                          )}
                        </div>
                        {slot.line ? (
                          <>
                            <pre className="mono tiny" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                              {block}
                            </pre>
                            {slot.line.serverMissing ? (
                              <span className="tiny" style={{ color: 'var(--warn)' }}>
                                SIP server not set — see the warning above.
                              </span>
                            ) : null}
                            <div className="row" style={{ gap: 6 }}>
                              <CopyButton text={block} label="Copy settings" />
                              {slot.line.secret ? null : (
                                <span className="tiny muted">password hidden for read-only sessions</span>
                              )}
                            </div>
                          </>
                        ) : null}
                      </div>
                      );
                    })}

                    {unit.file ? (
                      <div className="col" style={{ gap: 4 }}>
                        <div className="tiny">
                          <span className="muted">Provisioning file</span>{' '}
                          <span className="mono">{unit.file.name}</span>
                        </div>
                        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                          <a className="btn" href={unit.file.downloadUrl} download={unit.file.name}>
                            <Icon name="Download" size={15} /> Download
                          </a>
                          {unit.file.deviceUrl ? (
                            <CopyButton
                              text={`${window.location.origin}${unit.file.deviceUrl}`}
                              label="Copy device URL"
                            />
                          ) : (
                            <span className="tiny muted">
                              Set a provisioning token (Advanced Settings → Asterisk) so the unit can fetch this itself.
                            </span>
                          )}
                        </div>
                      </div>
                    ) : null}

                    {unit.warnings.map((warning) => (
                      <div key={warning} className="tiny" style={{ color: 'var(--warn)' }}>
                        <Icon name="AlertTriangle" size={12} /> {warning}
                      </div>
                    ))}
                  </div>
                ))
              )}

              <details>
                <summary className="tiny muted" style={{ cursor: 'pointer' }}>Installing one of these</summary>
                <ol className="tiny muted" style={{ margin: '6px 0 0 16px', padding: 0 }}>
                  {model.setup.map((step) => (
                    <li key={step} style={{ marginBottom: 4 }}>{step}</li>
                  ))}
                </ol>
              </details>

              <button className="btn" onClick={() => navigate('#/e/adapters')}>
                <Icon name="Plus" size={15} /> Add a {model.label}
              </button>
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
