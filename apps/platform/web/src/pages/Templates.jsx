import { useEffect, useState } from 'react';
import { api } from '../api.js';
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
import VoiceSection from '../VoiceSection.jsx';

/**
 * Pre-built voice agent templates.
 *
 * A template is a ready persona sold as a monthly add-on. Every edit here
 * updates the template content and the add-on plan behind it in one step, so
 * the price shown on My Telno, the subscribe page and this page is one row.
 */

const money = (cents, currency = 'USD') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format((Number(cents) || 0) / 100);

const CATEGORIES = [
  { value: 'reception', label: 'Reception' },
  { value: 'sales', label: 'Sales' },
  { value: 'support', label: 'Support' },
  { value: 'booking', label: 'Booking' },
  { value: 'after-hours', label: 'After hours' },
  { value: 'other', label: 'Other' },
];

const BLANK = {
  name: '',
  slug: '',
  category: 'reception',
  tagline: '',
  description: '',
  voice: 'aria',
  language: 'en-US',
  model: 'telno-voice-1',
  greeting: '',
  prompt: '',
  recordInbound: true,
  recordOutbound: false,
  answerUnanswered: false,
  priceDollars: '19.00',
  currency: 'USD',
  interval: 'month',
  active: true,
  featured: false,
  sortOrder: 100,
};

export default function Templates() {
  const toast = useToast();
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState([]);
  const [catalog, setCatalog] = useState({ voices: [], languages: [] });
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(BLANK);
  const [busy, setBusy] = useState('');

  const load = async () => {
    try {
      const data = await api.get('/templates');
      setItems(data.items || []);
    } catch (err) {
      toast.error('Could not load templates', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    api
      .get('/presets')
      .then((data) => setCatalog({ voices: data.voices || [], languages: data.languages || [] }))
      .catch(() => {
        /* the editor still works with its default voice list */
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openEditor = (template) => {
    setEditing(template || 'new');
    setForm(
      template
        ? {
            name: template.name,
            slug: template.slug,
            category: template.category || 'other',
            tagline: template.tagline || '',
            description: template.description || '',
            voice: template.voice || 'aria',
            language: template.language || 'en-US',
            model: template.model || 'telno-voice-1',
            greeting: template.greeting || '',
            prompt: template.prompt || '',
            recordInbound: !!template.recordInbound,
            recordOutbound: !!template.recordOutbound,
            answerUnanswered: !!template.answerUnanswered,
            priceDollars: ((Number(template.priceCents) || 0) / 100).toFixed(2),
            currency: template.currency || 'USD',
            interval: template.interval || 'month',
            active: !!template.active,
            featured: !!template.featured,
            sortOrder: template.sortOrder ?? 100,
          }
        : BLANK
    );
  };

  const save = async () => {
    const dollars = Number(form.priceDollars);
    if (!Number.isFinite(dollars) || dollars < 0) {
      toast.error('Enter a monthly price', 'Dollars and cents, such as 19.00.');
      return;
    }
    setBusy('save');
    try {
      const payload = {
        name: form.name,
        slug: editing === 'new' ? form.slug || undefined : undefined,
        category: form.category,
        tagline: form.tagline,
        description: form.description,
        voice: form.voice,
        language: form.language,
        model: form.model,
        greeting: form.greeting,
        prompt: form.prompt,
        recordInbound: form.recordInbound,
        recordOutbound: form.recordOutbound,
        answerUnanswered: form.answerUnanswered,
        priceCents: Math.round(dollars * 100),
        currency: form.currency,
        interval: form.interval,
        active: form.active,
        featured: form.featured,
        sortOrder: Number(form.sortOrder) || 0,
      };
      const result =
        editing === 'new' ? await api.post('/templates', payload) : await api.patch(`/templates/${editing.id}`, payload);
      setItems(result.items || []);
      setEditing(null);
      toast.success(
        editing === 'new' ? 'Template created' : 'Template saved',
        result.template?.magnate?.ok
          ? 'Its add-on plan is live and mirrored to the subscriber system.'
          : 'Its add-on plan is live on My Telno and the subscribe page now.'
      );
    } catch (err) {
      toast.error('Could not save the template', err.message);
    } finally {
      setBusy('');
    }
  };

  const setActive = async (template, active) => {
    setBusy(template.id);
    try {
      const result = await api.patch(`/templates/${template.id}`, { active });
      setItems(result.items || []);
      toast.success(active ? `${template.name} is on sale again` : `${template.name} retired`, active
        ? `Customers can buy it for ${money(template.priceCents, template.currency)}/${template.interval}.`
        : 'Existing buyers keep it; new sales stop.');
    } catch (err) {
      toast.error('Could not change the template', err.message);
    } finally {
      setBusy('');
    }
  };

  const restoreDefaults = async () => {
    setBusy('seed');
    try {
      const data = await api.post('/templates/seed', {});
      setItems(data.items || []);
      toast.success('Starter templates checked', 'Missing starter templates were added; existing edits are kept.');
    } catch (err) {
      toast.error('Could not restore the starter templates', err.message);
    } finally {
      setBusy('');
    }
  };

  const voices = catalog.voices || [];
  const voiceOptions = voices.some((voice) => voice.value === form.voice)
    ? voices
    : [{ value: form.voice, label: form.voice || 'aria' }, ...voices];
  const languages = catalog.languages || [];
  const languageOptions = languages.some((item) => item.value === form.language)
    ? languages
    : [{ value: form.language, label: form.language || 'en-US' }, ...languages];

  const active = items.filter((item) => item.onSale);
  const subscribers = items.reduce((total, item) => total + (item.subscribers || 0), 0);
  const monthly = items.reduce((total, item) => total + (item.subscribers || 0) * (item.priceCents || 0), 0);

  return (
    <>
      <PageHeader
        title="Templates"
        subtitle="Pre-built voice agent templates customers buy as monthly add-ons"
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <Button variant="ghost" icon="refresh" onClick={load}>
              Refresh
            </Button>
            <Button variant="ghost" icon="sparkle" loading={busy === 'seed'} onClick={restoreDefaults}>
              Restore defaults
            </Button>
            <Button variant="primary" icon="plus" onClick={() => openEditor(null)}>
              New template
            </Button>
          </div>
        }
      />

      <VoiceSection active="/templates" />

      <div className="grid stats">
        <Stat label="Templates" value={items.length} foot={`${active.length} on sale`} />
        <Stat label="Add-on subscribers" value={subscribers} foot="Live template add-ons" />
        <Stat label="Monthly add-on value" value={money(monthly)} foot="Across live subscribers" />
        <Stat label="Featured" value={items.filter((item) => item.featured).length} foot="Shown first in My Telno" />
      </div>

      <Card
        title="Voice agent templates"
        subtitle="Each template owns one add-on plan and one feature; buying it unlocks the template in My Telno"
      >
        {loading ? (
          <Loading rows={4} />
        ) : items.length ? (
          <div className="stack" style={{ gap: 10 }}>
            {items.map((template) => (
              <div
                key={template.id}
                className="row wrap"
                style={{
                  gap: 12,
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  padding: '12px 14px',
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                }}
              >
                <div className="stack" style={{ gap: 4, maxWidth: 720 }}>
                  <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                    <strong>{template.name}</strong>
                    <Badge tone="neutral">{template.category}</Badge>
                    {template.featured ? <Badge tone="accent">Featured</Badge> : null}
                    <Badge tone={template.onSale ? 'success' : 'neutral'}>
                      {template.onSale ? 'On sale' : template.active ? 'Plan inactive' : 'Retired'}
                    </Badge>
                  </div>
                  <span className="tiny dim">{template.tagline || template.description}</span>
                  <span className="tiny dim">
                    slug <span className="mono">{template.slug}</span> · plan{' '}
                    <span className="mono">{template.planSlug}</span> · voice {template.voice} ·{' '}
                    {template.language} · {template.subscribers || 0} subscriber
                    {template.subscribers === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="row wrap" style={{ gap: 10, alignItems: 'center' }}>
                  <span className="mono">
                    {money(template.priceCents, template.currency)}/{template.interval}
                  </span>
                  <Button size="sm" onClick={() => openEditor(template)}>
                    Edit
                  </Button>
                  {template.active ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busy === template.id}
                      onClick={() => setActive(template, false)}
                    >
                      Retire
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busy === template.id}
                      onClick={() => setActive(template, true)}
                    >
                      Put on sale
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <Empty icon="sparkle" title="No templates yet">
            Create a template, or restore the starter templates (receptionist, sales, support, booking and after
            hours).
          </Empty>
        )}
      </Card>

      {editing ? (
        <Modal
          wide
          title={editing === 'new' ? 'New voice agent template' : `Edit ${editing.name}`}
          subtitle="The content customers get, and the monthly add-on price they pay"
          onClose={() => setEditing(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
              <Button variant="primary" loading={busy === 'save'} disabled={!form.name.trim()} onClick={save}>
                {editing === 'new' ? 'Create template' : 'Save template'}
              </Button>
            </>
          }
        >
          <div className="stack" style={{ gap: 14 }}>
            <div className="grid two">
              <Input
                label="Name"
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="Receptionist"
              />
              <Input
                label="Slug"
                value={form.slug}
                disabled={editing !== 'new'}
                onChange={(event) =>
                  setForm({
                    ...form,
                    slug: event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'),
                  })
                }
                placeholder="auto from name"
                hint={editing === 'new' ? 'Used for the linked plan and feature keys.' : 'The slug cannot change after creation.'}
              />
            </div>
            <div className="grid two">
              <Select
                label="Category"
                value={form.category}
                onChange={(event) => setForm({ ...form, category: event.target.value })}
              >
                {CATEGORIES.map((category) => (
                  <option key={category.value} value={category.value}>
                    {category.label}
                  </option>
                ))}
              </Select>
              <Input
                label="Tagline"
                value={form.tagline}
                maxLength={200}
                onChange={(event) => setForm({ ...form, tagline: event.target.value })}
                placeholder="One line shown on the template card"
              />
            </div>
            <Textarea
              label="Description"
              rows={3}
              maxLength={1000}
              value={form.description}
              onChange={(event) => setForm({ ...form, description: event.target.value })}
            />
            <div className="grid three">
              <Select
                label="Voice"
                value={form.voice}
                onChange={(event) => setForm({ ...form, voice: event.target.value })}
              >
                {voiceOptions.map((voice) => (
                  <option key={voice.value} value={voice.value}>
                    {voice.label}
                  </option>
                ))}
              </Select>
              <Select
                label="Language"
                value={form.language}
                onChange={(event) => setForm({ ...form, language: event.target.value })}
              >
                {languageOptions.map((language) => (
                  <option key={language.value} value={language.value}>
                    {language.label}
                  </option>
                ))}
              </Select>
              <Input
                label="Model"
                value={form.model}
                onChange={(event) => setForm({ ...form, model: event.target.value })}
              />
            </div>
            <Textarea
              label="Greeting"
              rows={2}
              maxLength={600}
              value={form.greeting}
              onChange={(event) => setForm({ ...form, greeting: event.target.value })}
              hint="The first thing the agent says when it answers."
            />
            <Textarea
              label="Script / prompt"
              rows={6}
              maxLength={4000}
              value={form.prompt}
              onChange={(event) => setForm({ ...form, prompt: event.target.value })}
            />
            <div className="row wrap" style={{ gap: 18 }}>
              <Switch
                checked={form.recordInbound}
                label="Record inbound calls"
                onChange={(checked) => setForm({ ...form, recordInbound: checked })}
              />
              <Switch
                checked={form.recordOutbound}
                label="Record outbound calls"
                onChange={(checked) => setForm({ ...form, recordOutbound: checked })}
              />
              <Switch
                checked={form.answerUnanswered}
                label="Cover unanswered calls"
                onChange={(checked) => setForm({ ...form, answerUnanswered: checked })}
              />
            </div>
            <div className="grid three">
              <Input
                label="Add-on price (USD per month)"
                type="number"
                min="0"
                step="0.01"
                value={form.priceDollars}
                onChange={(event) => setForm({ ...form, priceDollars: event.target.value })}
                hint="Charged monthly on top of the customer's plan."
              />
              <Select
                label="Currency"
                value={form.currency}
                onChange={(event) => setForm({ ...form, currency: event.target.value })}
              >
                <option value="USD">USD</option>
                <option value="CAD">CAD</option>
                <option value="GBP">GBP</option>
                <option value="EUR">EUR</option>
              </Select>
              <Input
                label="Sort order"
                type="number"
                value={form.sortOrder}
                onChange={(event) => setForm({ ...form, sortOrder: event.target.value })}
                hint="Lower numbers appear first."
              />
            </div>
            <div className="row wrap" style={{ gap: 18 }}>
              <Switch
                checked={form.featured}
                label="Featured template"
                onChange={(checked) => setForm({ ...form, featured: checked })}
              />
              <Switch
                checked={form.active}
                label="On sale"
                onChange={(checked) => setForm({ ...form, active: checked })}
              />
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
