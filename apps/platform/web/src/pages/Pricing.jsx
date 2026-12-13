import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Badge, Button, Card, Input, Loading, PageHeader, Stat, useToast } from '../ui.jsx';

const money = (cents, currency = 'USD') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 2 }).format(
    (Number(cents) || 0) / 100
  );

/**
 * The price book: every figure the platform charges, in one place.
 *
 * A customer should read two things — the invoice and what the plan includes —
 * not a carrier's wholesale rent. A number's monthly price is set here, billed
 * inside the invoice, and never printed on a customer page. Plans keep their own
 * editor; this page is the summary an operator checks before quoting a price.
 */
export default function Pricing() {
  const toast = useToast();
  const [plans, setPlans] = useState(null);
  const [numbers, setNumbers] = useState(null);
  // The AI Numbers text bundle: the portal sells it, so its size and price are
  // read from the same setting the buy button uses.
  const [ai, setAi] = useState(null);
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState('');

  const load = async () => {
    try {
      const [planData, numberData, aiData] = await Promise.all([
        api.get('/plans'),
        api.get('/numbers?limit=100'),
        api.get('/system/ai-numbers').catch(() => null),
      ]);
      setPlans(planData.plans || []);
      setNumbers(numberData.items || []);
      setAi(aiData);
      setDrafts({});
    } catch (err) {
      toast.error('Could not load the price book', err.message);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async (row) => {
    const raw = drafts[row.id] ?? (row.monthlyCostCents / 100).toFixed(2);
    const dollars = Number(raw);
    if (!Number.isFinite(dollars) || dollars < 0) {
      toast.error('Enter a monthly price', 'Dollars and cents, such as 2.50.');
      return;
    }
    const cents = Math.round(dollars * 100);
    setBusy(row.id);
    try {
      await api.patch(`/numbers/${row.id}`, { monthlyCostCents: cents });
      toast.success(
        'Price saved',
        `${row.display || row.e164} is ${money(cents, row.currency)} a month inside the invoice.`
      );
      load();
    } catch (err) {
      toast.error('Could not save the price', err.message);
    } finally {
      setBusy('');
    }
  };

  /** An add-on is a plan too, so its price is the plan row the customer buys. */
  const saveAddon = async (plan) => {
    const raw = drafts[`addon-${plan.id}`] ?? (plan.priceCents / 100).toFixed(2);
    const dollars = Number(raw);
    if (!Number.isFinite(dollars) || dollars < 0) {
      toast.error('Enter a monthly price', 'Dollars and cents, such as 2.50.');
      return;
    }
    const cents = Math.round(dollars * 100);
    setBusy(`addon-${plan.id}`);
    try {
      await api.patch(`/plans/${plan.id}`, { priceCents: cents });
      toast.success('Add-on price saved', `${plan.name} is ${money(cents, plan.currency)} a month on top of a plan.`);
      load();
    } catch (err) {
      toast.error('Could not save the price', err.message);
    } finally {
      setBusy('');
    }
  };

  /**
   * The text bundle is a product setting, not a plan row: changing it here
   * changes the offer the portal sells on the next load, with no deploy.
   */
  const saveBundle = async () => {
    const messages = Number(drafts['topup-messages'] ?? ai.topup.messages);
    const dollars = Number(drafts['topup-price'] ?? (ai.topup.priceCents / 100).toFixed(2));
    if (!Number.isFinite(messages) || !Number.isInteger(messages) || messages < 1) {
      toast.error('Enter a bundle size', 'Whole texts, such as 1000.');
      return;
    }
    if (!Number.isFinite(dollars) || dollars < 0) {
      toast.error('Enter a bundle price', 'Dollars and cents, such as 19.00.');
      return;
    }
    const priceCents = Math.round(dollars * 100);
    setBusy('topup');
    try {
      const data = await api.put('/system/ai-numbers', { bundle: { messages, priceCents } });
      setAi((current) => ({ ...current, ...data }));
      setDrafts({ ...drafts, 'topup-messages': '', 'topup-price': '' });
      toast.success(
        'Text bundle saved',
        `${messages.toLocaleString()} texts for ${money(priceCents)} a month, sold prorated from the portal.`
      );
    } catch (err) {
      toast.error('Could not save the bundle', err.message);
    } finally {
      setBusy('');
    }
  };

  const onSale = (plans || []).filter((plan) => plan.active && !plan.internal && plan.audience !== 'addon');
  const addons = (plans || []).filter((plan) => plan.active && plan.audience === 'addon');
  const priced = (numbers || []).filter((row) => row.monthlyCostCents > 0);

  return (
    <>
      <PageHeader
        title="Pricing"
        subtitle="The price book: what a customer pays, and where each figure is set"
        actions={
          <Button variant="ghost" icon="refresh" onClick={load}>
            Refresh
          </Button>
        }
      />

      <div className="grid stats">
        <Stat label="Plans on sale" value={onSale.length} foot={`${(plans || []).length} in the catalog`} />
        <Stat label="Add-ons" value={addons.length} foot="Sold on top of a plan" />
        <Stat label="Numbers priced" value={priced.length} foot={`of ${(numbers || []).length} in the registry`} />
      </div>

      <Card
        title="What the customer sees"
        subtitle="Two things only: the invoice, and what the plan includes"
      >
        <p className="tiny dim" style={{ marginTop: 0 }}>
          A number's monthly price is part of the invoice total, so it is set here and billed there — customer pages
          say the line is billed on the invoice rather than printing the carrier's rent. Plan prices and the features
          they carry are what the public site and the portal show.
        </p>
      </Card>

      <Card
        title="Plans"
        subtitle="The price and the features a customer is buying"
        actions={
          <a className="btn ghost sm" href="/plans">
            Edit in Plans
          </a>
        }
      >
        {!plans ? (
          <Loading rows={3} />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Plan</th>
                  <th className="align-right">Price</th>
                  <th>Audience</th>
                  <th>Features and services</th>
                </tr>
              </thead>
              <tbody>
                {onSale.map((plan) => (
                  <tr key={plan.id}>
                    <td className="tiny">
                      <strong>{plan.name}</strong>
                      {plan.featured ? (
                        <>
                          {' '}
                          <Badge tone="accent">Featured</Badge>
                        </>
                      ) : null}
                      <div className="tiny dim">{plan.tagline}</div>
                    </td>
                    <td className="align-right mono tiny nowrap">
                      {money(plan.priceCents, plan.currency)}/{plan.interval}
                    </td>
                    <td className="tiny dim">{plan.audience === 'residential' ? 'Home' : 'Business'}</td>
                    <td className="tiny">
                      {plan.features.length ? plan.features.map((feature) => feature.label).join(' · ') : '—'}
                      {plan.includedMessages ? (
                        <div className="tiny dim">{plan.includedMessages.toLocaleString()} texts a month</div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card
        title="Add-ons"
        subtitle="Capability a plan does not include, sold monthly on top of it"
      >
        {!plans ? (
          <Loading rows={3} />
        ) : addons.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Add-on</th>
                  <th>What it adds</th>
                  <th>Price per month</th>
                  <th className="align-right">Save</th>
                </tr>
              </thead>
              <tbody>
                {addons.map((plan) => (
                  <tr key={plan.id}>
                    <td className="tiny">
                      <strong>{plan.name}</strong>
                      <div className="tiny dim">{plan.tagline}</div>
                    </td>
                    <td className="tiny">
                      {plan.features.map((feature) => feature.label).join(' · ') || '—'}
                    </td>
                    <td>
                      <Input
                        value={drafts[`addon-${plan.id}`] ?? (plan.priceCents / 100).toFixed(2)}
                        onChange={(event) =>
                          setDrafts({ ...drafts, [`addon-${plan.id}`]: event.target.value })
                        }
                        inputMode="decimal"
                        className="mono"
                        aria-label={`Monthly price for ${plan.name}`}
                      />
                    </td>
                    <td className="align-right">
                      <Button
                        size="sm"
                        loading={busy === `addon-${plan.id}`}
                        onClick={() => saveAddon(plan)}
                      >
                        Save
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="tiny dim" style={{ padding: 16, margin: 0 }}>
            No add-ons in the catalog. Mark a feature as sold as an add-on on Plans and its price is set here.
          </p>
        )}
      </Card>

      <Card
        title="AI Number text bundles"
        subtitle="Extra texts for the rest of the month, on top of the plan's allowance"
      >
        {!ai?.topup ? (
          <Loading rows={2} />
        ) : (
          <div className="stack" style={{ gap: 12 }}>
            <div className="row wrap" style={{ gap: 26, alignItems: 'flex-end' }}>
              <div>
                <div className="tiny dim">Texts in the bundle</div>
                <Input
                  value={drafts['topup-messages'] ?? String(ai.topup.messages)}
                  onChange={(event) => setDrafts({ ...drafts, 'topup-messages': event.target.value })}
                  inputMode="numeric"
                  className="mono"
                  aria-label="Texts in the AI Number bundle"
                />
              </div>
              <div>
                <div className="tiny dim">List price per month</div>
                <Input
                  value={drafts['topup-price'] ?? (ai.topup.priceCents / 100).toFixed(2)}
                  onChange={(event) => setDrafts({ ...drafts, 'topup-price': event.target.value })}
                  inputMode="decimal"
                  className="mono"
                  aria-label="Monthly price of the AI Number bundle"
                />
              </div>
              <Button size="sm" loading={busy === 'topup'} onClick={saveBundle}>
                Save bundle
              </Button>
            </div>
            <div className="row wrap" style={{ gap: 26 }}>
              <div>
                <div className="tiny dim">Today, prorated</div>
                <div style={{ fontWeight: 600 }}>{money(ai.topup.prorated.priceCents, ai.topup.currency)}</div>
                <div className="tiny dim">
                  {ai.topup.prorated.daysLeft} of {ai.topup.prorated.daysTotal} days left in {ai.topup.prorated.period}
                </div>
              </div>
            </div>
            <p className="tiny dim" style={{ margin: 0, maxWidth: '68ch' }}>
              A customer buys this from the portal for one line. The charge is the remaining days' share of the
              monthly price, written as its own line on that month's invoice — or on the next month's when the bill is
              already paid. The allowance resets on the 1st and the bundle is never billed again on its own.
            </p>
          </div>
        )}
      </Card>

      <Card
        title="Number rent"
        subtitle="Set the monthly price of a line; it is billed inside the customer's invoice"
        bodyClass="tight"
      >
        {!numbers ? (
          <div style={{ padding: 16 }}>
            <Loading rows={3} />
          </div>
        ) : numbers.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Line</th>
                  <th>Price per month</th>
                  <th className="align-right">Save</th>
                </tr>
              </thead>
              <tbody>
                {numbers.map((row) => (
                  <tr key={row.id}>
                    <td className="tiny mono nowrap">
                      {row.display || row.e164}
                      <div className="tiny dim">
                        {row.provider || 'added by hand'}
                        {row.accountId ? ' · held by a customer' : ' · unassigned'}
                      </div>
                    </td>
                    <td className="tiny dim">
                      {row.lineType || 'unknown'}
                      <div>{row.carrier || '—'}</div>
                    </td>
                    <td>
                      <Input
                        value={drafts[row.id] ?? (row.monthlyCostCents / 100).toFixed(2)}
                        onChange={(event) => setDrafts({ ...drafts, [row.id]: event.target.value })}
                        inputMode="decimal"
                        className="mono"
                        aria-label={`Monthly price for ${row.display || row.e164}`}
                      />
                    </td>
                    <td className="align-right">
                      <Button size="sm" loading={busy === row.id} onClick={() => save(row)}>
                        Save
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="tiny dim" style={{ padding: 16, margin: 0 }}>
            No numbers in the registry yet. Add one on Numbers and its price is set here.
          </p>
        )}
      </Card>
    </>
  );
}
