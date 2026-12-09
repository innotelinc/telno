/**
 * Draft generators.
 *
 * These are deliberately templates rather than a hidden model call: a generated
 * agent is a normal row the operator can edit, and the same input always gives
 * the same starting point. The goal is to remove the blank form, not to pretend
 * the platform knows the business better than the person using it.
 */

const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const INTERVIEW_TYPES = {
  screening: {
    label: 'Screening interview',
    durationMin: 20,
    difficulty: 'junior',
    focus: ['Motivation for the role', 'Relevant experience', 'Communication', 'Availability and expectations'],
    brief: (role) =>
      `A short screening conversation for ${role}. Confirm the basics, hear the candidate's motivation and experience in their own words, and decide whether a deeper round is worth scheduling. Keep it conversational and do not test deep technical knowledge here.`,
    greeting: (role) =>
      `Hi, this is the interview assistant for the ${role} role. I'll ask a few short questions and take notes, and the hiring team will follow up. Is now still a good time?`,
  },
  behavioral: {
    label: 'Behavioral interview',
    durationMin: 35,
    difficulty: 'mid',
    focus: ['Ownership', 'Conflict and disagreement', 'Prioritisation', 'Learning from failure', 'Working with others'],
    brief: (role) =>
      `A structured behavioral interview for ${role}. Ask for specific past situations, the candidate's own actions and the result. Probe for what they would do differently; a polished general answer without a concrete example is not enough.`,
    greeting: (role) =>
      `Thanks for making time. This is the behavioral interview for the ${role} role. I'll ask about real situations from your past work, and there are no trick questions. Ready to begin?`,
  },
  technical: {
    label: 'Technical interview',
    durationMin: 45,
    difficulty: 'senior',
    focus: ['Hands-on problem solving', 'System design', 'Debugging approach', 'Trade-off reasoning', 'Communication of technical work'],
    brief: (role) =>
      `A technical interview for ${role}. Work through one practical problem and one design discussion. Ask the candidate to explain their reasoning, the trade-offs they see and how they would verify the result. Give hints rather than leaving them stuck.`,
    greeting: (role) =>
      `Hi, this is the technical interview for the ${role} role. We'll work through a practical problem and talk through design trade-offs. Think out loud as much as you can. Shall we start?`,
  },
  panel: {
    label: 'Panel interview',
    durationMin: 45,
    difficulty: 'mid',
    focus: ['Cross-team collaboration', 'Stakeholder communication', 'Role-specific depth', 'Culture add', 'Handling ambiguity'],
    brief: (role) =>
      `A panel-style interview for ${role}. Move through the perspectives a hiring panel would cover: collaboration, communication, role depth and how the candidate handles ambiguity. Keep each section distinct and leave room for follow-up questions.`,
    greeting: (role) =>
      `Welcome. This is the panel interview for the ${role} role. We'll cover collaboration, communication and role depth in a few sections. Please answer from your own experience. Ready?`,
  },
  executive: {
    label: 'Executive interview',
    durationMin: 40,
    difficulty: 'senior',
    focus: ['Leadership scope', 'Board and stakeholder management', 'Operating cadence', 'Hiring and retention', 'Judgement under pressure'],
    brief: (role) =>
      `An executive-level conversation for ${role}. Explore the scope they have led, how they set and run an operating cadence, how they build a leadership team and a specific decision they would make differently. Favour judgement and evidence over titles.`,
    greeting: (role) =>
      `Thank you for your time. This conversation is for the ${role} role and focuses on leadership scope and judgement. I'll ask about decisions you have actually made. Shall we begin?`,
  },
};

const VOICE_TYPES = {
  receptionist: {
    label: 'Receptionist',
    greeting: (business) => `Thank you for calling ${business}. How can I help you today?`,
    prompt: (business) =>
      `You are the receptionist for ${business}. Answer warmly and briefly, find out who is calling and why, and route the caller to the right person or department. If nobody is available, take a clear message with a name, number and the reason for the call, then confirm it back. Never invent an answer you do not have; offer a callback instead.`,
  },
  support: {
    label: 'Customer support',
    greeting: (business) => `Thanks for calling ${business} support. What can I help you with?`,
    prompt: (business) =>
      `You are a customer support agent for ${business}. Listen to the issue, restate it in one sentence to confirm you understood, and ask one diagnostic question at a time. Give the simplest fix first. If the issue needs a human or a refund, say so plainly and transfer or take a callback instead of guessing.`,
  },
  sales: {
    label: 'Sales',
    greeting: (business) => `Hi, thanks for calling ${business}. Are you calling about a new project or an existing one?`,
    prompt: (business) =>
      `You are an outbound and inbound sales agent for ${business}. Qualify gently: what the caller is trying to solve, the timeline and who decides. Describe only the services the business actually offers, never invent pricing, and offer a short call with a specialist when the fit is real. Respect a no immediately.`,
  },
  appointments: {
    label: 'Appointments',
    greeting: (business) => `Thanks for calling ${business}. I can help you book, move or cancel an appointment.`,
    prompt: (business) =>
      `You are the appointment assistant for ${business}. Collect the service needed, the preferred day and time, and a callback number. Read the details back before confirming. If the requested slot is unavailable, offer the nearest alternatives rather than promising a time you cannot see.`,
  },
  afterhours: {
    label: 'After hours',
    greeting: (business) => `You've reached ${business} after hours. I can take a message or arrange a callback.`,
    prompt: (business) =>
      `You are the after-hours answering agent for ${business}. Explain that the office is closed, take a concise message with name, number, urgency and the reason for the call, and say when the team will follow up. For anything that sounds like an emergency, give the emergency guidance the business has approved and do not attempt to handle it yourself.`,
  },
};

const pick = (table, key) => table[String(key || '').toLowerCase()] || table.screening;

const roleName = (input) => clean(input.role || input.title || 'General', 80);

export function interviewDraft(input = {}) {
  const type = String(input.type || input.track || 'screening').toLowerCase();
  const template = pick(INTERVIEW_TYPES, type);
  const role = roleName(input);
  const company = clean(input.company, 80);
  const seniority = ['junior', 'mid', 'senior'].includes(String(input.seniority)) ? String(input.seniority) : null;
  const where = company ? ` at ${company}` : '';
  return {
    name: `${role} — ${template.label}`.slice(0, 80),
    role,
    track: type in INTERVIEW_TYPES ? type : 'screening',
    difficulty: seniority || template.difficulty,
    durationMin: Math.min(120, Math.max(5, Number(input.durationMin) || template.durationMin)),
    brief: `${template.brief(role)}${where ? ` The role is${where}.` : ''}`.slice(0, 4000),
    focusAreas: template.focus.slice(0, 8),
    greeting: template.greeting(role).slice(0, 500),
    voice: clean(input.voice, 40) || 'aria',
    language: clean(input.language, 16) || 'en-US',
    recordCalls: false,
    consentState: '',
    disclaimer: '',
    declineAction: 'end',
    status: 'draft',
  };
}

export function voiceDraft(input = {}) {
  const type = String(input.type || input.useCase || 'receptionist').toLowerCase();
  const template = VOICE_TYPES[type] || VOICE_TYPES.receptionist;
  const business = clean(input.business || input.company, 80) || 'the business';
  const tone = clean(input.tone, 60);
  const extra = tone ? ` Keep the tone ${tone}.` : '';
  return {
    name: `${business} — ${template.label}`.slice(0, 80),
    voice: clean(input.voice, 40) || 'aria',
    language: clean(input.language, 16) || 'en-US',
    model: 'telno-voice-1',
    greeting: template.greeting(business).slice(0, 400),
    prompt: `${template.prompt(business)}${extra}`.slice(0, 2000),
    status: 'draft',
    recordInbound: false,
    recordOutbound: false,
  };
}

const titleFromInstructions = (instructions) => {
  const first = String(instructions || '').split(/[.!?\n]/)[0].trim();
  const words = first.split(/\s+/).filter(Boolean).slice(0, 8).join(' ');
  return clean(words || 'Generated workflow', 80);
};

export function workflowDraft(input = {}) {
  const instructions = clean(input.instructions || input.prompt, 2000);
  const steps = [{ type: 'tag', label: 'Tag the call as generated', target: 'generated' }];
  if (/text|sms|message the caller/i.test(instructions)) {
    steps.push({ type: 'sms', label: 'Text the caller', target: 'caller' });
  }
  if (/email|notify the team/i.test(instructions)) {
    steps.push({ type: 'email', label: 'Email the team', target: '' });
  }
  if (/voicemail|missed|after.?hours|take a message/i.test(instructions)) {
    steps.push({ type: 'voicemail', label: 'Take a message', target: 'default' });
  }
  if (/transfer|sales|support|reception|human|person/i.test(instructions)) {
    steps.push({ type: 'transfer', label: 'Transfer to a person', target: 'reception' });
  }
  if (/webhook|notify a system|post to/i.test(instructions)) {
    steps.push({ type: 'webhook', label: 'Notify a webhook', target: '' });
  }
  if (/wait|delay|minutes/i.test(instructions)) {
    steps.push({ type: 'wait', label: 'Wait before the next step', target: '30' });
  }
  if (steps.length === 1) {
    steps.push({ type: 'voicemail', label: 'Take a message', target: 'default' });
  }
  const trigger = /outbound|call them|follow.?up/i.test(instructions)
    ? 'outbound'
    : /schedule|daily|weekly|every/i.test(instructions)
      ? 'schedule'
      : /webhook/i.test(instructions)
        ? 'webhook'
        : /manual/i.test(instructions)
          ? 'manual'
          : 'inbound';
  return {
    name: (clean(input.name, 80) || titleFromInstructions(instructions)).slice(0, 80),
    trigger,
    steps: steps.slice(0, 20),
    instructions,
  };
}
